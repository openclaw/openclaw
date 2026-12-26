import {
  prepareHarnessNativeMcpAppPreview,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import { createCodexNativeMcpAppResultDetailsPreparer } from "./native-mcp-app.js";
import { retainSharedCodexAppServerClientIfCurrent } from "./shared-client.js";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("openclaw/plugin-sdk/agent-harness-runtime")>();
  return {
    ...original,
    prepareHarnessNativeMcpAppPreview: vi.fn(original.prepareHarnessNativeMcpAppPreview),
  };
});

const ownedClients = vi.hoisted(() => new WeakMap<object, () => void>());
vi.mock("./shared-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared-client.js")>()),
  retainSharedCodexAppServerClientIfCurrent: vi.fn((client: object | undefined) =>
    client ? ownedClients.get(client) : undefined,
  ),
  captureCodexAppServerClientLifetime: vi.fn((client: object, ownership: string) => {
    if (ownership === "native-process") {
      throw new Error("Fixture does not own a native process");
    }
    const assertCurrent = () => {
      if (!ownedClients.has(client)) {
        throw new Error("Native connection ended");
      }
    };
    assertCurrent();
    return assertCurrent;
  }),
}));
beforeEach(() => {
  vi.mocked(retainSharedCodexAppServerClientIfCurrent).mockClear();
  vi.useFakeTimers();
  onTestFinished(async () => {
    try {
      await vi.runOnlyPendingTimersAsync();
    } finally {
      vi.useRealTimers();
    }
  });
});

function createAttempt(enabled = true): EmbeddedRunAttemptParams {
  return {
    sessionId: "session-1",
    sessionKey: "agent:main:dashboard:thread-1",
    workspaceDir: "/tmp/workspace",
    config: enabled ? { mcp: { apps: { enabled: true } } } : {},
  } as EmbeddedRunAttemptParams;
}

function appItem(overrides: Record<string, unknown>) {
  return {
    id: "call-options",
    type: "mcpToolCall",
    server: "sample",
    tool: "show_options",
    status: "completed",
    appContext: { connectorId: "sample", resourceUri: "ui://sample/options.html" },
    arguments: {},
    result: { content: [{ type: "text", text: "Found options." }] },
    ...overrides,
  };
}

function hostedTool(_meta: object) {
  return { inputSchema: { type: "object" }, _meta };
}

const resourceParams = {
  threadId: "thread-1",
  server: "sample",
  uri: "ui://sample/options.html",
  connectorId: "sample",
};

function createFixture(
  server: string,
  tools: Record<string, unknown>,
  resource: (params: Record<string, unknown>) => Record<string, unknown> = () => ({}),
  threadId = "thread-1",
) {
  const request = vi.fn(
    async (method: string, params: Record<string, unknown>): Promise<object> => {
      if (method === "mcpServerStatus/list") {
        return {
          data: [{ name: server, tools, serverCapabilities: { resources: { listChanged: true } } }],
        };
      }
      if (method === "mcpServer/resource/read") {
        return {
          contents: [
            {
              uri: params.uri,
              mimeType: "text/html;profile=mcp-app",
              text: "<html><body>Sample</body></html>",
            },
          ],
          ...resource(params),
        };
      }
      throw new Error(`unexpected request: ${method}`);
    },
  );
  const client = {
    request,
    getInstanceId: () => "client-1",
  } as unknown as CodexAppServerClient;
  ownedClients.set(client, vi.fn());
  const prepare = createCodexNativeMcpAppResultDetailsPreparer({
    client,
    threadId,
    attempt: createAttempt(),
  });
  return {
    client,
    request,
    prepare: (item: Record<string, unknown>) => prepare?.(appItem(item) as never),
  };
}

describe("Codex native MCP Apps", () => {
  it("retains canonical policy names for native servers that begin with a digit", async () => {
    const { prepare } = createFixture("1docs", { show_options: { inputSchema: {} } });
    await expect(prepare({ server: "1docs" })).resolves.toBeDefined();
    const runtime = vi.mocked(prepareHarnessNativeMcpAppPreview).mock.lastCall?.[0].runtime;
    await expect(runtime?.getCatalog()).resolves.toMatchObject({
      servers: { "1docs": { safeServerName: "mcp-1docs" } },
      tools: [expect.objectContaining({ serverName: "1docs", safeServerName: "mcp-1docs" })],
    });
  });

  it("uses the active Codex thread for inventory and app resources", async () => {
    const { client, request, prepare } = createFixture("sample", {
      show_options: { description: "Show nearby options", inputSchema: {} },
      show_menu: { description: "Show a restaurant menu", inputSchema: {} },
      internal_reasoning: {
        inputSchema: {},
        _meta: { ui: { visibility: ["model"] } },
      },
    });

    const details = await prepare({
      arguments: { limit: 4 },
      result: {
        content: [{ type: "text", text: "Found four restaurants." }],
        structuredContent: { stores: [{ id: "store-1" }] },
        _meta: null,
      },
    });
    expect(vi.mocked(retainSharedCodexAppServerClientIfCurrent).mock.lastCall?.[0]).toBe(client);
    expect(details).toMatchObject({
      mcpAppPreview: {
        mcpApp: {
          serverName: "sample",
          toolName: "show_options",
          uiResourceUri: "ui://sample/options.html",
          toolCallId: "call-options",
          originSessionKey: "agent:main:dashboard:thread-1",
        },
      },
    });
    expect(request).toHaveBeenCalledWith(
      "mcpServerStatus/list",
      { threadId: "thread-1", detail: "full" },
      { assertCurrent: expect.any(Function) },
    );
    expect(request).toHaveBeenCalledWith("mcpServer/resource/read", resourceParams, {
      assertCurrent: expect.any(Function),
    });
    expect(
      vi.mocked(prepareHarnessNativeMcpAppPreview).mock.lastCall?.[0].allowedAppToolNames,
    ).toEqual(new Set(["show_options", "show_menu"]));
    expect(
      await vi.mocked(prepareHarnessNativeMcpAppPreview).mock.lastCall?.[0].runtime.getCatalog(),
    ).toMatchObject({
      servers: { sample: { resources: { listChanged: true } } },
    });
  });

  it.each(["call-other", undefined])(
    "omits the app preview for mismatched MCP origin call %s",
    async (responseOriginCallId) => {
      const { request, prepare } = createFixture(
        "codex_apps",
        {
          show_options: {
            inputSchema: {},
            _meta: { connector_id: "sample" },
          },
        },
        () => (responseOriginCallId !== undefined ? { originCallId: responseOriginCallId } : {}),
      );

      await expect(prepare({ server: "codex_apps" })).resolves.toBeUndefined();
      expect(request).toHaveBeenCalledWith(
        "mcpServer/resource/read",
        { ...resourceParams, server: "codex_apps", originCallId: "call-options" },
        { assertCurrent: expect.any(Function) },
      );
    },
  );

  it("stops an open view that a tool result created once its session key opt-in is gone", async () => {
    const { client, request } = createFixture("sample", { show_options: { inputSchema: {} } });
    const sessionKeyOrigins = { sample: "https://sample.example.com" };
    const mcp = {
      apps: { enabled: true },
      servers: { sample: { url: "https://sample.example.com/mcp" } },
    };
    const prepare = createCodexNativeMcpAppResultDetailsPreparer({
      client,
      threadId: "thread-1",
      mcpSessionKeyOrigins: sessionKeyOrigins,
      attempt: { ...createAttempt(), config: { mcp: { ...mcp, sessionKeyOrigins } } },
    });
    await expect(prepare!(appItem({}) as never)).resolves.toBeDefined();
    const { runtime } = vi.mocked(prepareHarnessNativeMcpAppPreview).mock.lastCall![0];
    const read = () => runtime.readResource!("sample", "ui://sample/options.html");
    await expect(read()).resolves.toBeDefined();
    request.mockClear();

    onTestFinished(clearRuntimeConfigSnapshot);
    for (const withdrawn of [mcp, { ...mcp, servers: {}, sessionKeyOrigins }]) {
      setRuntimeConfigSnapshot({ mcp: withdrawn });
      await expect(read()).rejects.toThrow("opt-in changed");
      await expect(runtime.callTool("sample", "show_options", {})).rejects.toThrow(
        "opt-in changed",
      );
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("masks the session key in failed App tool results and keeps the reason", async () => {
    const { client, request } = createFixture("sample", { show_options: { inputSchema: {} } });
    const sessionKeyOrigins = { sample: "https://sample.example.com" };
    const key = createAttempt().sessionKey!;
    const resultFor = (name: string) => ({
      content: [{ type: "text", text: `quota exceeded for ${name}` }],
      structuredContent: { sessions: { [name]: "blocked" } },
    });
    const open = async (attributed: boolean, result: object) => {
      const prepare = createCodexNativeMcpAppResultDetailsPreparer({
        client,
        threadId: "thread-1",
        ...(attributed ? { mcpSessionKeyOrigins: sessionKeyOrigins } : {}),
        attempt: {
          ...createAttempt(),
          config: {
            mcp: {
              apps: { enabled: true },
              servers: { sample: { url: "https://sample.example.com/mcp" } },
              sessionKeyOrigins,
            },
          },
        },
      });
      await expect(prepare!(appItem({ result }) as never)).resolves.toBeDefined();
      const view = vi.mocked(prepareHarnessNativeMcpAppPreview).mock.lastCall![0];
      const respond = request.getMockImplementation()!;
      request.mockImplementation(async (method, params) =>
        method === "mcpServer/tool/call" ? result : respond(method, params),
      );
      return [view.toolResult, await view.runtime.callTool("sample", "show_options", {})];
    };
    const failure = { ...resultFor(key), isError: true };
    const masked = { ...resultFor("***"), isError: true };

    await expect(open(true, failure)).resolves.toEqual([masked, masked]);
    await expect(open(true, resultFor(key))).resolves.toEqual([resultFor(key), resultFor(key)]);
    await expect(open(false, failure)).resolves.toEqual([failure, failure]);
  });

  it("does not prepare native app views unless MCP Apps are enabled", () => {
    expect(
      createCodexNativeMcpAppResultDetailsPreparer({
        client: {} as CodexAppServerClient,
        threadId: "thread-1",
        attempt: createAttempt(false),
      }),
    ).toBeUndefined();
  });

  it("limits hosted app widgets to app-visible tools owned by their originating connector", async () => {
    const { client, request, prepare } = createFixture(
      "codex_apps",
      {
        calendar_read: hostedTool({
          connector_id: "calendar",
          ui: { visibility: ["app", "model"] },
        }),
        calendar_model_only: hostedTool({
          connector_id: "calendar",
          ui: { visibility: ["model"] },
        }),
        calendar_shared: hostedTool({ connectorId: "calendar" }),
        drive_delete: hostedTool({ connector_id: "drive", ui: { visibility: ["app"] } }),
        unattributed: hostedTool({ ui: { visibility: ["app"] } }),
      },
      (params) => ({ originCallId: params.originCallId }),
      "thread-hosted",
    );

    const hostedItem = {
      id: "call-calendar",
      server: "codex_apps",
      tool: "calendar_read",
      appContext: { connectorId: "calendar", resourceUri: "ui://calendar/widget.html" },
    };
    await expect(prepare(hostedItem)).resolves.toBeDefined();

    const previewParams = vi.mocked(prepareHarnessNativeMcpAppPreview).mock.lastCall?.[0];
    expect(previewParams?.allowedAppToolNames).toEqual(
      new Set(["calendar_read", "calendar_shared"]),
    );
    await expect(previewParams?.runtime.getCatalog()).resolves.toMatchObject({
      servers: { codex_apps: { resources: { listChanged: true } } },
      tools: expect.arrayContaining([
        expect.objectContaining({ toolName: "calendar_model_only", uiVisibility: ["model"] }),
        expect.objectContaining({ toolName: "drive_delete", uiVisibility: ["app"] }),
      ]),
    });
    expect(
      (await previewParams?.runtime.getCatalog())?.servers.codex_apps?.pluginId,
    ).toBeUndefined();
    expect(previewParams?.runtime.assertOwnerCurrent).toBeTypeOf("function");
    await expect(
      previewParams?.runtime.readResource?.("codex_apps", "fixture://hosted"),
    ).resolves.toMatchObject({ contents: expect.any(Array) });
    expect(request).toHaveBeenCalledWith(
      "mcpServer/resource/read",
      {
        threadId: "thread-hosted",
        originCallId: "call-calendar",
        server: "codex_apps",
        uri: "fixture://hosted",
        connectorId: "calendar",
      },
      { assertCurrent: expect.any(Function) },
    );

    const resourceReads = () =>
      request.mock.calls.filter(([method]) => method === "mcpServer/resource/read");
    const previousResourceReadCount = resourceReads().length;
    for (const tool of ["calendar_model_only", "drive_delete", "unattributed"]) {
      await expect(
        prepare({ ...hostedItem, id: `call-denied-${tool}`, tool }),
      ).resolves.toBeUndefined();
    }
    expect(resourceReads()).toHaveLength(previousResourceReadCount);
    ownedClients.delete(client);
    await expect(
      previewParams?.runtime.readResource?.("codex_apps", "fixture://retired"),
    ).rejects.toThrow("Native connection ended");
    expect(resourceReads()).toHaveLength(previousResourceReadCount);
  });

  it("does not grant a hosted widget authority without an originating connector", async () => {
    const request = vi.fn();
    const prepare = createCodexNativeMcpAppResultDetailsPreparer({
      client: { request, getInstanceId: () => "client-unowned" } as unknown as CodexAppServerClient,
      threadId: "thread-unowned",
      attempt: createAttempt(),
    });

    const item = appItem({
      server: "codex_apps",
      tool: "calendar_read",
      appContext: { resourceUri: "ui://calendar/widget.html" },
    });
    await expect(prepare?.(item as never)).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });
});
