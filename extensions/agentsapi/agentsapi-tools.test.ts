import "openclaw/plugin-sdk/compiled-subprocess-testing";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  AgentHarnessAttemptParamsV2,
  AnyAgentTool,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  copyAgentToolMetadata,
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
  resolveTurnToolSurface,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/hook-runtime";
import {
  createAgentHarnessHostCapabilitiesForTest,
  createMockPluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { wrapExternalContent } from "openclaw/plugin-sdk/security-runtime";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { Type } from "typebox";
import { afterEach, assert, describe, expect, it, vi, type Mock } from "vitest";
import { createAttemptParams } from "./agentsapi-attempt.test-helpers.js";
import { buildAgentsApiToolSurface, type AgentsApiToolSurface } from "./agentsapi-tools.js";
import { recordAgentsApiToolTranscript } from "./agentsapi-transcript.js";

// mock-isolation: Transcript persistence is independent of Gateway file authorization.
vi.mock("./agentsapi-transcript.js", () => ({ recordAgentsApiToolTranscript: vi.fn() }));

afterEach(() => {
  resetGlobalHookRunner();
  vi.restoreAllMocks();
});

it("omits both tool-call hooks for a pure gate", async () => {
  const beforeToolCall = vi.fn();
  const afterToolCall = vi.fn();
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      { hookName: "before_tool_call", handler: beforeToolCall },
      { hookName: "after_tool_call", handler: afterToolCall },
    ]),
  );
  const source: AnyAgentTool = {
    name: "fixture_gate",
    label: "Fixture gate",
    description: "Inspect a fixture",
    parameters: Type.Object({}),
    execute: vi.fn(async () => ({ content: [], details: {} })),
  };
  const reason = "This tool is unavailable for this turn.";
  const tool = markAgentToolExecutionUnavailable(
    copyAgentToolMetadata(source, gateAgentToolExecution(source, reason)),
  );
  await withFixtureTool(tool, async (surface) => {
    expect(surface.declarations.map((entry) => entry.name)).toEqual([tool.name]);
    expect(surface.callableToolNames).toEqual([]);
    expect(await execute(surface, tool.name, "pure-gate", {})).toEqual({
      success: false,
      error: reason,
    });
    expect(beforeToolCall).not.toHaveBeenCalled();
    expect(afterToolCall).not.toHaveBeenCalled();
    expect(source.execute).not.toHaveBeenCalled();
  });
});

it("keeps both tool-call hooks for scoped reads and management refusals", async () => {
  const beforeToolCall = vi.fn();
  const afterToolCall = vi.fn();
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      { hookName: "before_tool_call", handler: beforeToolCall },
      { hookName: "after_tool_call", handler: afterToolCall },
    ]),
  );
  const source: AnyAgentTool = {
    name: "automations",
    label: "Automations",
    description: "Read and manage automations",
    parameters: Type.Object({ action: Type.String() }),
    execute: vi.fn(async () => ({
      content: [{ type: "text" as const, text: "scoped read" }],
      details: {},
    })),
  };
  const [tool] = resolveTurnToolSurface({
    turnTools: [source],
    ownerOnlyDenied: new Set([source.name]),
    hostSystemTurn: true,
  }).tools;
  assert(tool);
  await withFixtureTool(tool, async (surface) => {
    expect(surface.callableToolNames).toEqual([tool.name]);
    expect(await execute(surface, tool.name, "scoped-list", { action: "list" })).toEqual({
      success: true,
      output: "scoped read",
    });
    expect(beforeToolCall).toHaveBeenCalledOnce();
    expect(afterToolCall).toHaveBeenCalledOnce();
    expect(await execute(surface, tool.name, "scoped-add", { action: "add" })).toMatchObject({
      success: false,
    });
    expect(beforeToolCall).toHaveBeenCalledTimes(2);
    expect(afterToolCall).toHaveBeenCalledTimes(2);
    expect(source.execute).toHaveBeenCalledOnce();
  });
});

it.each(["returned", "thrown"])(
  "shortens a %s error for the model and transcript but not for hooks",
  async (kind) => {
    const long = `FIRST ${"detail ".repeat(800)}LAST`;
    const afterToolCall = vi.fn();
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "after_tool_call", handler: afterToolCall }]),
    );
    const tool: AnyAgentTool = {
      name: "failing_tool",
      label: "Failing",
      description: "Fails with a long error",
      parameters: Type.Object({}),
      execute: async () => {
        if (kind === "thrown") {
          throw new Error(long);
        }
        return { content: [{ type: "text", text: long }], details: { status: "error" } };
      },
    };
    vi.mocked(recordAgentsApiToolTranscript).mockClear();
    await withFixtureTool(
      tool,
      async (surface) => {
        const result = await execute(surface, tool.name, "long-error", {});

        expect(result.success).toBe(false);
        expect(JSON.stringify(result).length).toBeLessThanOrEqual(2_200);
        const transcript = vi.mocked(recordAgentsApiToolTranscript).mock.calls[0]?.[3];
        expect(JSON.stringify(transcript?.content).length).toBeLessThanOrEqual(2_200);
        expect(JSON.stringify(afterToolCall.mock.calls[0]?.[0])).toContain(long);
      },
      undefined,
      200_000,
    );
  },
);

it("records source payloads separately from outbound message targets", async () => {
  const tool: AnyAgentTool = {
    name: "message",
    label: "Fixture message",
    description: "Returns a synthetic messaging transport result",
    parameters: Type.Object(
      {
        action: Type.Literal("send"),
        message: Type.String(),
        final: Type.Boolean(),
        channel: Type.Optional(Type.String()),
        target: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: async (id) => ({
      content: [{ type: "text", text: "Sent" }],
      details:
        id === "outbound"
          ? { messageId: "fixture-outbound" }
          : {
              sourceReplySink: "internal-ui",
              deliveryStatus: "sent",
              sourceReply: { text: "Delivered source reply" },
            },
    }),
  };
  await withFixtureTool(tool, async (surface) => {
    await execute(surface, "message", "source", {
      action: "send",
      message: "Requested source reply",
      final: false,
    });
    await execute(surface, "message", "outbound", {
      action: "send",
      message: "Outbound text",
      final: true,
      channel: "slack",
      target: "C123",
    });
    expect(surface.delivery).toMatchObject({
      didSendViaMessagingTool: true,
      messagingToolSourceReplyPayloads: [
        { text: "Delivered source reply", sourceReplyFinal: false },
      ],
      messagingToolSentTexts: ["Outbound text"],
      messagingToolSentMediaUrls: [],
      messagingToolSentTargets: [
        { tool: "message", provider: "slack", to: "C123", text: "Outbound text" },
      ],
    });
  });
});

it("serializes mixed tool output and supplies the empty-output fallback", async () => {
  const tool: AnyAgentTool = {
    name: "fixture_output",
    label: "Fixture output",
    description: "Returns synthetic external tool content",
    parameters: Type.Object({ empty: Type.Boolean() }, { additionalProperties: false }),
    execute: async (id) => ({
      content:
        id === "output-true"
          ? []
          : [
              { type: "text", text: "First" },
              { type: "image", data: "AA==", mimeType: "image/png" },
              { type: "text", text: "Last" },
            ],
      details: {},
    }),
  };
  await withFixtureTool(tool, async (surface) => {
    for (const [empty, output] of [
      [false, "First\n[Image result omitted from Agents API function output]\nLast"],
      [true, "Tool completed with no text output."],
    ] as const) {
      expect(await execute(surface, tool.name, `output-${empty}`, { empty })).toEqual({
        success: true,
        output,
      });
    }
  });
});

it("bounds oversized output with head, tail and a size-only notice", async () => {
  const full = [...Array.from({ length: 6_000 }, (_, i) => `row ${i}`), "LAST-ROW"].join("\n");
  const tool: AnyAgentTool = {
    name: "fixture_large",
    label: "Fixture large",
    description: "Returns synthetic oversized content",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async () => ({ content: [{ type: "text", text: full }], details: {} }),
  };
  await withFixtureTool(tool, async (surface) => {
    const result = await execute(surface, tool.name, "large", {});
    assert(result.success);
    expect(result.output.length).toBeLessThan(full.length);
    expect(result.output).toContain("row 0\n");
    expect(result.output).toMatch(/LAST-ROW$/u);
    expect(result.output).toMatch(/\[\.\.\. \d+ chars omitted\. Incomplete result[^\]]*\]/u);
    expect(result.output).not.toContain("Full output:");
  });
});

it("keeps both untrusted-content markers when an image precedes the envelope", async () => {
  const wrapped = wrapExternalContent(
    Array.from({ length: 40_000 }, (_, i) => `line ${i}`).join("\n"),
    { source: "web_fetch" },
  );
  const id = /<<<EXTERNAL_UNTRUSTED_CONTENT id="([a-f0-9]{16})">>>/u.exec(wrapped)?.[1];
  assert(id);
  const tool: AnyAgentTool = {
    name: "fixture_envelope",
    label: "Fixture envelope",
    description: "Returns a synthetic wrapped page after an image",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async () => ({
      content: [
        { type: "image", data: "AA==", mimeType: "image/png" },
        { type: "text", text: wrapped },
      ],
      details: {},
    }),
  };
  await withFixtureTool(
    tool,
    async (surface) => {
      const result = await execute(surface, tool.name, "envelope", {});
      assert(result.success);
      const placeholder = "[Image result omitted from Agents API function output]\n";
      expect(result.output.startsWith(placeholder)).toBe(true);
      expect(result.output).toContain(`<<<EXTERNAL_UNTRUSTED_CONTENT id="${id}">>>`);
      const end = `<<<END_EXTERNAL_UNTRUSTED_CONTENT id="${id}">>>\n\n`;
      const notice = /\[\.\.\. (\d+) chars omitted\. Incomplete result[^\]]*\]$/u.exec(
        result.output,
      );
      assert(notice);
      expect(result.output.slice(0, notice.index).endsWith(end)).toBe(true);
      const kept = notice.index - placeholder.length - 2 - "\n…\n".length;
      expect(Number(notice[1])).toBe(wrapped.length - kept);
    },
    undefined,
    4_000,
  );
});

it("keeps every wrapped page's frame when several blocks are joined", async () => {
  const header = "Fetched 2 pages.";
  const frame = wrapExternalContent("", { source: "api" }).length;
  const pageA = wrapExternalContent("a".repeat(22_400 - header.length - 1 - frame), {
    source: "api",
  });
  const pageB = wrapExternalContent("b".repeat(31_999 - header.length - pageA.length - frame), {
    source: "api",
  });
  const tool: AnyAgentTool = {
    name: "fixture_pages",
    label: "Fixture pages",
    description: "Returns a header and two wrapped pages",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async () => ({
      content: [
        { type: "text", text: header },
        { type: "text", text: pageA },
        { type: "text", text: pageB },
      ],
      details: {},
    }),
  };
  await withFixtureTool(
    tool,
    async (surface) => {
      const result = await execute(surface, tool.name, "pages", {});
      assert(result.success);
      const markers = [
        ...result.output.matchAll(/<<<(END_)?EXTERNAL_UNTRUSTED_CONTENT id="([a-f0-9]{16})">>>/gu),
      ].map((match) => `${match[1] ? "end" : "start"}:${match[2]}`);
      expect(result.output.length).toBeLessThanOrEqual(32_000);
      expect(markers).toHaveLength(4);
      expect(markers[1]).toBe(markers[0]!.replace("start:", "end:"));
      expect(markers[3]).toBe(markers[2]!.replace("start:", "end:"));
    },
    undefined,
    128_000,
  );
});

describe("a delivered send to a configured delivery target", () => {
  const tool: AnyAgentTool = {
    name: "message",
    label: "Fixture message",
    description: "Fixture message tool",
    parameters: Type.Object({}, { additionalProperties: true }),
    execute: async () => ({
      content: [{ type: "text", text: '{"ok":true}' }],
      details: {
        ok: true,
        messageDelivery: {
          status: "settled",
          partialDelivery: false,
          createdThreadIds: [],
          sourceReplyDelivered: true,
        },
      },
    }),
  };
  it.each([
    { finalByDefault: false, final: undefined, ends: false },
    { finalByDefault: false, final: true, ends: true },
    { finalByDefault: undefined, final: undefined, ends: true },
  ])(
    "ends the native turn only when final resolves true (default $finalByDefault, final $final)",
    async ({ finalByDefault, final, ends }) => {
      await withFixtureTool(
        tool,
        async (surface) => {
          const result = await execute(surface, "message", "send-call", {
            action: "send",
            message: "daily drop",
            ...(final === undefined ? {} : { final }),
          });

          expect(result.terminate).toBe(ends ? true : undefined);
          expect(surface.delivery.sourceReplyDelivered).toBe(true);
        },
        finalByDefault,
      );
    },
  );
});

it("continues after a delivered send that does not answer the current message", async () => {
  const tool: AnyAgentTool = {
    name: "message",
    label: "Fixture message",
    description: "Fixture message tool",
    parameters: Type.Object({}, { additionalProperties: true }),
    execute: async () => ({
      content: [{ type: "text", text: '{"ok":true}' }],
      details: {
        ok: true,
        receipt: { replyToId: "steered-message" },
        messageDelivery: { status: "settled", partialDelivery: false, createdThreadIds: [] },
      },
    }),
  };
  await withFixtureTool(tool, async (surface) => {
    const args = { action: "send", message: "quoted answer", replyTo: "steered-message" };
    const result = await execute(surface, "message", "quote-call", args);
    expect(result.terminate).toBeUndefined();
    expect(surface.delivery.sourceReplyDelivered).toBeUndefined();
  });
});

async function withFixtureTool(
  tool: AnyAgentTool,
  run: (surface: Awaited<ReturnType<typeof buildAgentsApiToolSurface>>) => Promise<void>,
  messageToolFinalByDefault?: boolean,
  contextTokenBudget?: number,
) {
  await withOpenClawTestState({ label: "agentsapi-tool-results" }, async (state) => {
    const attempt = createAttemptParams({
      workspaceDir: state.workspaceDir,
      agentDir: state.agentDir(),
      sessionFile: state.statePath("fixture-session.jsonl"),
      config: { plugins: { allow: [] } },
      ...(messageToolFinalByDefault === undefined ? {} : { messageToolFinalByDefault }),
      ...(contextTokenBudget === undefined ? {} : { contextTokenBudget }),
    });
    await withSurface(attempt, new AbortController(), run, tool);
  });
}

function execute(surface: AgentsApiToolSurface, name: string, call_id: string, args: object) {
  return surface.execute({
    type: "function_call",
    turn_id: "fixture-turn",
    call_id,
    name,
    arguments: args,
  });
}

async function withSurface(
  attempt: AgentHarnessAttemptParamsV2,
  controller: AbortController,
  run: (
    surface: AgentsApiToolSurface,
    construction: Mock<
      NonNullable<AgentHarnessAttemptParamsV2["hostCapabilities"]["createToolSurfaceAsync"]>
    >,
  ) => Promise<void>,
  tool?: AnyAgentTool,
) {
  const host = await createAgentHarnessHostCapabilitiesForTest({ attempt, pluginId: "agentsapi" });
  const create = host.capabilities.createToolSurfaceAsync;
  assert(create);
  const construction = vi.fn(tool ? async () => host.capabilities.bindToolSurface([tool]) : create);
  const cleanups: Array<(reason: string) => Promise<void>> = [];
  try {
    await run(
      await buildAgentsApiToolSurface(
        {
          ...attempt,
          hostCapabilities: { ...host.capabilities, createToolSurfaceAsync: construction },
        },
        { append: async () => [], user: async () => {} },
        controller.signal,
        host.capabilities.assertActive,
        (cleanup) => cleanups.push(cleanup),
      ),
      construction,
    );
  } finally {
    if (!tool) {
      controller.abort();
    }
    for (const cleanup of cleanups.toReversed()) {
      await cleanup(tool ? "Tool result test complete" : "Permission test complete");
    }
    host.close();
  }
}

it.each([
  ["guarded", true],
  ["read-only", true],
  ["guarded", false],
  ["full", true],
] as const)("applies %s PDF access with recordedRoot=%s", async (permissionMode, recordedRoot) => {
  await withOpenClawTestState({ label: "agentsapi-gateway-permissions" }, async (state) => {
    const sessionRoot = recordedRoot
      ? path.join(state.workspaceDir, "project")
      : state.workspaceDir;
    const cwd = path.join(sessionRoot, "src");
    const inside = path.join(sessionRoot, "inside.txt");
    const outside = state.statePath("canvas", "outside.txt");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.dirname(outside), { recursive: true });
    await fs.writeFile(inside, "synthetic inside document");
    await fs.writeFile(outside, "synthetic outside document");
    const controller = new AbortController();
    const attempt = createAttemptParams({
      sessionId: "permission-session",
      sessionKey: "agent:main:permission-session",
      sessionFile: state.statePath("permission-session.jsonl"),
      workspaceDir: state.workspaceDir,
      cwd,
      ...(recordedRoot ? { sessionRoot } : {}),
      agentDir: state.agentDir(),
      permissionMode,
      execOverrides: permissionMode === "full" ? { security: "deny", ask: "always" } : undefined,
      config: {
        plugins: { allow: [] },
        agents: {
          defaults: {
            workspace: state.workspaceDir,
            pdfModel: { primary: "openai/fixture-model" },
          },
        },
        tools: { allow: ["pdf"], fs: { workspaceOnly: false } },
        skills: { load: { watch: false } },
      },
      runId: `permission-${permissionMode}`,
      prompt: "Inspect the synthetic document.",
      timeoutMs: 5_000,
      abortSignal: controller.signal,
    });
    await withSurface(attempt, controller, async (surface, construction) => {
      expect(surface.declarations.map((tool) => tool.name)).toContain("pdf");
      const read = (id: string, file: string) => execute(surface, "pdf", id, { pdf: file });
      if (permissionMode !== "full") {
        expect(await read("inside", inside)).toMatchObject({
          success: false,
          error: expect.stringContaining("Expected PDF but got"),
        });
      }
      expect(await read("outside", outside)).toMatchObject({
        success: false,
        error: expect.stringContaining(
          permissionMode === "full" ? "Expected PDF but got" : "not under an allowed directory",
        ),
      });
      if (permissionMode === "full") {
        expect(construction.mock.calls[0]?.[0]).toMatchObject({
          exec: { security: "deny", ask: "always" },
        });
      }
    });
  });
});
