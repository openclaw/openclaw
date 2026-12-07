import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchMcpAppView: vi.fn(),
  getMcpAppViewLease: vi.fn(),
  acquireSessionMcpRuntime: vi.fn(),
  releaseLease: vi.fn(),
  loadSessionEntry: vi.fn(),
  resolveAgentDir: vi.fn(),
  resolveAgentWorkspaceDir: vi.fn(),
  visitSessionMessagesAsync: vi.fn(),
}));

vi.mock("../agents/agent-bundle-mcp-manager-api.js", () => ({
  acquireSessionMcpRuntime: mocks.acquireSessionMcpRuntime,
}));
vi.mock("../agents/agent-bundle-mcp-manager-cleanup.js", () => ({
  releaseSessionMcpRuntime: async (lease: { releaseLease: () => void }) => lease.releaseLease(),
}));
vi.mock("../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-scope.js")>()),
  resolveAgentDir: mocks.resolveAgentDir,
  resolveAgentWorkspaceDir: mocks.resolveAgentWorkspaceDir,
}));
vi.mock("../agents/mcp-ui-resource.js", () => ({
  fetchMcpAppView: mocks.fetchMcpAppView,
  getMcpAppViewLease: mocks.getMcpAppViewLease,
}));
vi.mock("./session-transcript-readers.js", () => ({
  readSessionTranscriptSummaryAsync: async (
    _scope: unknown,
    query: import("./session-transcript-summary.js").SessionTranscriptSummaryQuery,
  ) => {
    if (query.kind !== "mcp-app") {
      throw new Error("Expected MCP transcript query");
    }
    const { selectMcpAppReconstructionData } = await import("./mcp-app-transcript.js");
    return {
      kind: "mcp-app",
      data: selectMcpAppReconstructionData((visit) => {
        mocks.visitSessionMessagesAsync(_scope, visit);
      }, query.lookup),
    };
  },
}));
// mock-isolation: transcript reconstruction tests control session identity without a live store.
vi.mock("./session-utils-store-worker.js", () => ({
  loadGatewaySessionEntryReadOnlyInWorker: mocks.loadSessionEntry,
}));

import { createNestedToolActivity } from "../sessions/nested-tool-activity.js";
import { mintMcpAppViewFromTranscript, restoreMcpAppView } from "./mcp-app-reconstruction.js";

const runtime = { mcpAppsEnabled: true };
const view = { id: "view-lease" };

beforeEach(() => {
  for (const mock of Object.values(mocks)) {
    mock.mockReset();
  }
  mocks.resolveAgentDir.mockReturnValue("/tmp/agent");
  mocks.resolveAgentWorkspaceDir.mockReturnValue("/tmp/workspace");
  mocks.loadSessionEntry.mockReturnValue({
    canonicalKey: "agent:main:main",
    entry: { sessionId: "session-1" },
    storePath: "/tmp/sessions.json",
  });
  mocks.acquireSessionMcpRuntime.mockResolvedValue({
    runtime,
    releaseLease: mocks.releaseLease,
  });
  mocks.fetchMcpAppView.mockImplementation(async (params: { viewId?: string }) => ({
    viewId: params.viewId ?? "mcp-app-fresh",
  }));
  mocks.getMcpAppViewLease.mockReturnValue(view);
});

async function restoreFromMessages(messages: unknown[], viewId: string) {
  mocks.visitSessionMessagesAsync.mockImplementation(
    (_scope: unknown, visit: (message: unknown) => void) => {
      for (const message of messages) {
        visit(message);
      }
    },
  );
  return await restoreMcpAppView({ cfg: {}, sessionKey: "agent:main:main", viewId });
}

function descriptor(viewId: string, toolCallId: string) {
  return {
    viewId,
    serverName: "demo",
    toolName: "show",
    uiResourceUri: "ui://demo/app",
    toolCallId,
  };
}

function toolResult(viewId: string, toolCallId: string, extraDescriptor: object = {}) {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "demo__show",
    content: [{ type: "text", text: "ok" }],
    details: {
      mcpServer: "demo",
      mcpTool: "show",
      structuredContent: { city: "Paris" },
      mcpAppPreview: { mcpApp: { ...descriptor(viewId, toolCallId), ...extraDescriptor } },
    },
  };
}

function dispatcherToolResult(params: {
  dispatcherName?: "dispatch_action" | "tool_call";
  outerToolCallId: string;
  nestedToolCallId: string;
  viewId: string;
  text?: string;
  structuredContent?: Record<string, unknown>;
  extraDescriptor?: object;
}) {
  return {
    role: "toolResult",
    toolCallId: params.outerToolCallId,
    toolName: params.dispatcherName ?? "dispatch_action",
    content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
    details: {
      tool: { id: "mcp:demo:demo__show", name: "demo__show", source: "mcp", sourceName: "demo" },
      result: {
        content: [{ type: "text", text: params.text ?? "ok" }],
        details: {
          mcpServer: "demo",
          mcpTool: "show",
          structuredContent: params.structuredContent ?? { city: "Paris" },
          mcpAppPreview: {
            mcpApp: {
              ...descriptor(params.viewId, params.nestedToolCallId),
              ...params.extraDescriptor,
            },
          },
        },
      },
    },
  };
}

function nestedAppActivity(params: {
  parentToolCallId?: string;
  nestedToolCallId: string;
  viewId: string;
  input: unknown;
  text?: string;
  structuredContent?: Record<string, unknown>;
  extraDescriptor?: object;
}) {
  return createNestedToolActivity({
    runId: "run-1",
    scopeId: "scope-1",
    afterEntryId: null,
    startOrder: 0,
    ...(params.parentToolCallId ? { parentToolCallId: params.parentToolCallId } : {}),
    toolCallId: params.nestedToolCallId,
    toolName: "demo__show",
    input: params.input,
    result: {
      content: [{ type: "text", text: params.text ?? "ok" }],
      details: {
        mcpServer: "demo",
        mcpTool: "show",
        structuredContent: params.structuredContent ?? { city: "Paris" },
        mcpAppPreview: {
          mcpApp: {
            ...descriptor(params.viewId, params.nestedToolCallId),
            ...params.extraDescriptor,
          },
        },
      },
    },
    isError: false,
    startedAt: 1_700_000_000_000,
    timestamp: 1_700_000_000_000,
  });
}

describe("MCP App transcript reconstruction", () => {
  it.each([{ sessionKey: "global", agentId: "work", expectedOwner: "work" }])(
    "mints a fresh board lease for $sessionKey owned by $expectedOwner",
    async ({ sessionKey, agentId, expectedOwner }) => {
      mocks.loadSessionEntry.mockReturnValue({
        canonicalKey: sessionKey,
        entry: { sessionId: "session-1" },
        storePath: "/tmp/openclaw-agent.sqlite",
      });
      mocks.visitSessionMessagesAsync.mockImplementation(
        (_scope: unknown, visit: (message: unknown) => void) => {
          for (const message of [
            {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "call-1",
                  name: "demo__show",
                  arguments: { city: "Paris" },
                },
              ],
            },
            toolResult("mcp-app-original", "call-1"),
          ]) {
            visit(message);
          }
        },
      );

      const authorizeAppInteraction = vi.fn(async () => true);
      await expect(
        mintMcpAppViewFromTranscript({
          cfg: {},
          sessionKey,
          agentId,
          descriptor: {
            serverName: "demo",
            toolName: "show",
            uiResourceUri: "ui://demo/app",
            toolCallId: "call-1",
          },
          allowedAppToolNames: new Set(["refresh"]),
          authorizeAppInteraction,
          readOnly: false,
        }),
      ).resolves.toEqual({ runtime, view });
      expect(mocks.fetchMcpAppView).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: expectedOwner,
          allowedAppToolNames: new Set(["refresh"]),
          authorizeAppInteraction,
          toolCallId: "call-1",
        }),
      );
      expect(mocks.loadSessionEntry).toHaveBeenCalledWith({
        cfg: {},
        key: sessionKey,
        agentId: expectedOwner,
      });
      expect(mocks.fetchMcpAppView.mock.calls.at(-1)?.[0]).not.toHaveProperty("viewId");
    },
  );

  it.each(["disabled", "no view", "aborted"])(
    "releases runtime admission when reconstruction is %s",
    async (outcome) => {
      if (outcome === "disabled") {
        mocks.acquireSessionMcpRuntime.mockResolvedValue({
          runtime: { mcpAppsEnabled: false },
          releaseLease: mocks.releaseLease,
        });
      } else if (outcome === "no view") {
        mocks.fetchMcpAppView.mockResolvedValue(undefined);
      } else {
        mocks.fetchMcpAppView.mockRejectedValue(new DOMException("aborted", "AbortError"));
      }
      const restored = restoreFromMessages(
        [
          {
            role: "assistant",
            content: [{ type: "toolCall", id: "call-1", name: "demo__show", args: {} }],
          },
          toolResult("mcp-app-abandoned", "call-1"),
        ],
        "mcp-app-abandoned",
      );
      if (outcome === "aborted") {
        await expect(restored).rejects.toMatchObject({ name: "AbortError" });
      } else {
        await expect(restored).resolves.toBeUndefined();
      }
      expect(mocks.releaseLease).toHaveBeenCalledOnce();
    },
  );

  it("rejects client-selected descriptors that do not match transcript ownership", async () => {
    await expect(
      restoreFromMessages(
        [
          {
            ...toolResult("mcp-app-ownership", "call-1"),
            toolCallId: "call-other",
          },
        ],
        "mcp-app-ownership",
      ),
    ).resolves.toBeUndefined();
    expect(mocks.fetchMcpAppView).not.toHaveBeenCalled();
  });

  it("binds reused call IDs to the nearest preceding matching tool", async () => {
    const restored = await restoreFromMessages(
      [
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "shared", name: "other__tool", args: { secret: 1 } }],
        },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "shared", name: "demo__show", args: { page: 2 } }],
        },
        toolResult("mcp-app-reused", "shared"),
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "shared", name: "demo__show", args: { page: 3 } }],
        },
      ],
      "mcp-app-reused",
    );

    expect(restored).toEqual({ runtime, view });
    expect(mocks.releaseLease).toHaveBeenCalledOnce();
    expect(mocks.fetchMcpAppView).toHaveBeenCalledWith({
      runtime,
      agentId: "main",
      serverName: "demo",
      toolName: "show",
      uiResourceUri: "ui://demo/app",
      toolCallId: "shared",
      toolInput: { page: 2 },
      toolResult: {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { city: "Paris" },
      },
      viewId: "mcp-app-reused",
      allowedAppToolNames: new Set(),
      readOnly: true,
    });
  });

  it("declines reconstruction when app-only result metadata was not persisted", async () => {
    await expect(
      restoreFromMessages(
        [
          {
            role: "assistant",
            content: [{ type: "toolCall", id: "call-1", name: "demo__show", args: {} }],
          },
          toolResult("mcp-app-meta", "call-1", { resultMetaState: "unavailable" }),
        ],
        "mcp-app-meta",
      ),
    ).resolves.toBeUndefined();
  });

  it("rejects a descriptor without its matching tool-call input", async () => {
    await expect(
      restoreFromMessages([toolResult("mcp-app-missing", "call-1")], "mcp-app-missing"),
    ).resolves.toBeUndefined();
  });

  it("streams the full active transcript instead of limiting reconstruction to its tail", async () => {
    const messages = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "demo__show", args: { page: 1 } }],
      },
      toolResult("mcp-app-stream", "call-1"),
      ...Array.from({ length: 2_500 }, (_, index) => ({
        role: "assistant",
        content: [{ type: "text", text: `later-${index}` }],
      })),
    ];

    await restoreFromMessages(messages, "mcp-app-stream");

    expect(mocks.fetchMcpAppView).toHaveBeenCalledWith(
      expect.objectContaining({ toolInput: { page: 1 } }),
    );
  });

  it.each(["dispatch_action", "tool_call"] as const)(
    "restores MCP App cards opened via Tool Search (%s) and mints board views from transcript",
    async (dispatcherName) => {
      const outerToolCallId = "call-ts-1";
      const nestedToolCallId = `tool_call:${outerToolCallId}:demo__show:1`;
      const messages = [
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: outerToolCallId,
              name: dispatcherName,
              arguments: { id: "mcp:demo:demo__show", args: { city: "Paris" } },
            },
          ],
        },
        nestedAppActivity({
          parentToolCallId: outerToolCallId,
          nestedToolCallId,
          viewId: "mcp-app-ts-1",
          input: { city: "Paris" },
        }),
        dispatcherToolResult({
          dispatcherName,
          outerToolCallId,
          nestedToolCallId,
          viewId: "mcp-app-ts-1",
        }),
      ];

      await expect(restoreFromMessages(messages, "mcp-app-ts-1")).resolves.toEqual({
        runtime,
        view,
      });
      expect(mocks.fetchMcpAppView).toHaveBeenCalledWith({
        runtime,
        agentId: "main",
        serverName: "demo",
        toolName: "show",
        uiResourceUri: "ui://demo/app",
        toolCallId: nestedToolCallId,
        toolInput: { city: "Paris" },
        toolResult: {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { city: "Paris" },
        },
        viewId: "mcp-app-ts-1",
        allowedAppToolNames: new Set(),
        readOnly: true,
      });

      mocks.fetchMcpAppView.mockClear();
      await expect(
        mintMcpAppViewFromTranscript({
          cfg: {},
          sessionKey: "agent:main:main",
          descriptor: {
            serverName: "demo",
            toolName: "show",
            uiResourceUri: "ui://demo/app",
            toolCallId: nestedToolCallId,
          },
          allowedAppToolNames: new Set(),
          readOnly: false,
        }),
      ).resolves.toEqual({ runtime, view });
      expect(mocks.fetchMcpAppView).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCallId: nestedToolCallId,
          toolInput: { city: "Paris" },
        }),
      );
    },
  );

  it("restores Tool Search MCP App cards when nested activity omits >32KB result and >8KB input", async () => {
    const outerToolCallId = "call-ts-large";
    const nestedToolCallId = `tool_call:${outerToolCallId}:demo__show:1`;
    const largeInput = { city: "Tokyo", name: "show", payload: "A".repeat(9_000) };
    const largeText = "B".repeat(36_000);
    const messages = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: outerToolCallId,
            name: "dispatch_action",
            arguments: {
              id: "mcp:demo:demo__show",
              toolId: "demo__show",
              ...largeInput,
            },
          },
        ],
      },
      nestedAppActivity({
        parentToolCallId: outerToolCallId,
        nestedToolCallId,
        viewId: "mcp-app-ts-large",
        input: largeInput,
        text: largeText,
        structuredContent: { city: "Tokyo", large: true },
      }),
      dispatcherToolResult({
        outerToolCallId,
        nestedToolCallId,
        viewId: "mcp-app-ts-large",
        text: largeText,
        structuredContent: { city: "Tokyo", large: true },
      }),
    ];

    await expect(restoreFromMessages(messages, "mcp-app-ts-large")).resolves.toEqual({
      runtime,
      view,
    });
    expect(mocks.fetchMcpAppView).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: nestedToolCallId,
        toolInput: largeInput,
        toolResult: {
          content: [{ type: "text", text: largeText }],
          structuredContent: { city: "Tokyo", large: true },
        },
        viewId: "mcp-app-ts-large",
      }),
    );
  });

  it("restores standalone nested MCP App activity without an outer dispatcher toolResult", async () => {
    const nestedToolCallId = "code_mode:call-1:demo__show:1";
    const messages = [
      nestedAppActivity({
        nestedToolCallId,
        viewId: "mcp-app-nested-only",
        input: { city: "Osaka" },
        structuredContent: { city: "Osaka" },
      }),
    ];

    await expect(restoreFromMessages(messages, "mcp-app-nested-only")).resolves.toEqual({
      runtime,
      view,
    });
    expect(mocks.fetchMcpAppView).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: nestedToolCallId,
        toolInput: { city: "Osaka" },
        toolResult: {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { city: "Osaka" },
        },
        viewId: "mcp-app-nested-only",
      }),
    );
  });

  it("rejects outer dispatcher descriptors whose toolCallId does not belong to the outer call", async () => {
    const messages = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-1",
            name: "dispatch_action",
            arguments: { id: "demo__show", args: { city: "Paris" } },
          },
        ],
      },
      dispatcherToolResult({
        outerToolCallId: "call-1",
        nestedToolCallId: "tool_call:call-10:demo__show:1",
        viewId: "mcp-app-prefix-spoof",
      }),
    ];

    await expect(restoreFromMessages(messages, "mcp-app-prefix-spoof")).resolves.toBeUndefined();
    expect(mocks.fetchMcpAppView).not.toHaveBeenCalled();
  });

  it("ignores hidden nested activities and rejects unavailable Tool Search metadata or missing input", async () => {
    const hidden = {
      ...nestedAppActivity({
        nestedToolCallId: "code_mode:call-hidden:demo__show:1",
        viewId: "mcp-app-hidden",
        input: { city: "Hidden" },
      }),
      display: false,
    };
    await expect(restoreFromMessages([hidden], "mcp-app-hidden")).resolves.toBeUndefined();

    const outerToolCallId = "call-ts-unavail";
    const nestedToolCallId = `tool_call:${outerToolCallId}:demo__show:1`;
    await expect(
      restoreFromMessages(
        [
          {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: outerToolCallId,
                name: "dispatch_action",
                arguments: { id: "mcp:demo:demo__show", args: { city: "Paris" } },
              },
            ],
          },
          dispatcherToolResult({
            outerToolCallId,
            nestedToolCallId,
            viewId: "mcp-app-ts-unavail",
            extraDescriptor: { resultMetaState: "unavailable" },
          }),
        ],
        "mcp-app-ts-unavail",
      ),
    ).resolves.toBeUndefined();

    await expect(
      restoreFromMessages(
        [
          dispatcherToolResult({
            outerToolCallId: "call-ts-no-input",
            nestedToolCallId: "tool_call:call-ts-no-input:demo__show:1",
            viewId: "mcp-app-ts-no-input",
          }),
        ],
        "mcp-app-ts-no-input",
      ),
    ).resolves.toBeUndefined();
    expect(mocks.fetchMcpAppView).not.toHaveBeenCalled();
  });
});
