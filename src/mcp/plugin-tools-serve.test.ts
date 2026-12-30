import { afterEach, describe, expect, it, vi } from "vitest";
import {
  consumeAdjustedParamsForToolCall,
  type HookContext,
  wrapToolWithBeforeToolCallHook,
} from "../agents/agent-tools.before-tool-call.js";
import {
  consumeTrackedToolExecutionStarted,
  resetAdjustedParamsByToolCallIdForTests,
} from "../agents/agent-tools.before-tool-call.state.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { OpenClawConfig } from "../config/config.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import { PluginApprovalResolutions } from "../plugins/types.js";
import {
  createCodexSupervisionToolsMcpServer,
  serveCodexSupervisionToolsMcp,
} from "./codex-supervision-tools-serve.js";
import { createPluginToolsMcpHandlers } from "./plugin-tools-handlers.js";
import { acquirePluginToolsForMcp, servePluginToolsMcp } from "./plugin-tools-serve.js";
import { createTool, textResult, withMcpConnection } from "./tools-mcp.test-support.js";

const callGatewayTool = vi.hoisted(() => vi.fn());
const getRuntimeConfigMock = vi.hoisted(() =>
  vi.fn<() => OpenClawConfig>(() => ({ plugins: { enabled: true } })),
);
const acquireStandalonePluginToolRegistryMock = vi.hoisted(() =>
  vi.fn<typeof import("../plugins/tools.js").acquireStandalonePluginToolRegistry>(),
);
const releasePluginToolsMock = vi.hoisted(() => vi.fn(async () => {}));
const resolvePluginToolsMock = vi.hoisted(() => vi.fn<() => AnyAgentTool[]>(() => []));

// mock-isolation: gateway calls are controlled by this MCP transport fixture.
vi.mock("../agents/tools/gateway.js", () => ({ callGatewayTool }));

// mock-isolation: MCP tool fixtures provide config without starting a real config owner.
vi.mock("../config/config.js", () => ({
  getRuntimeConfig: getRuntimeConfigMock,
  captureRuntimeConfigAsyncReader: () => async () => getRuntimeConfigMock(),
}));

// mock-isolation: process storage selection belongs to the spawned serve, not this test worker.
vi.mock("../commands/config-preflight-snapshot.js", () => ({
  selectStandaloneProcessDatabaseEngine: vi.fn(async () => {}),
}));

vi.mock("../logging/console.js", async (original) => ({
  ...(await original<typeof import("../logging/console.js")>()),
  routeLogsToStderr: vi.fn(),
}));

vi.mock("../plugins/tools.js", async (original) => ({
  ...(await original<typeof import("../plugins/tools.js")>()),
  acquireStandalonePluginToolRegistry: acquireStandalonePluginToolRegistryMock,
}));

vi.mock("./tools-stdio-server.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tools-stdio-server.js")>();
  const serve: typeof actual.serveRegisteredToolsMcpServer = async (params) => {
    const { LegacyPluginSdkResourceHost } = await import("../plugins/legacy-sdk-resource-host.js");
    const host = new LegacyPluginSdkResourceHost();
    const acquisition = await host.run(params.acquireRegistry);
    const server = params.createServer(acquisition.resolveTools(), host);
    await server.close();
    await acquisition.release();
    await host.close();
  };
  return { ...actual, serveRegisteredToolsMcpServer: serve };
});

const acquireRegistry = async () => ({
  resolveTools: resolvePluginToolsMock,
  release: releasePluginToolsMock,
});
acquireStandalonePluginToolRegistryMock.mockImplementation(acquireRegistry);

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  acquireStandalonePluginToolRegistryMock.mockImplementation(acquireRegistry);
  getRuntimeConfigMock.mockReturnValue({ plugins: { enabled: true } });
  resolvePluginToolsMock.mockReturnValue([]);
  resetAdjustedParamsByToolCallIdForTests();
  resetGlobalHookRunner();
  vi.unstubAllEnvs();
});

function approvalHook(context?: HookContext) {
  const onResolution = vi.fn();
  const handler = vi.fn(async (_event: unknown, ctx: unknown) => {
    const hookContext = ctx as HookContext | undefined;
    if (context && hookContext?.sessionKey !== context.sessionKey) {
      return undefined;
    }
    return {
      requireApproval: {
        pluginId: "test-plugin",
        title: "Approval required",
        description: "Approval required",
        onResolution,
      },
    };
  });
  beforeToolCall(handler);
  return { handler, onResolution };
}

const stored = () => vi.fn().mockResolvedValue({ content: "Stored." });
function beforeToolCall(handler: (...args: unknown[]) => unknown) {
  initializeGlobalHookRunner(createMockPluginRegistry([{ hookName: "before_tool_call", handler }]));
}

describe("plugin tools MCP server", () => {
  it("rejects a non-agent session identity from the managed bridge", async () => {
    vi.stubEnv("OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY", "research-session");
    await expect(
      acquirePluginToolsForMcp({
        config: { plugins: { enabled: true } } as never,
      }),
    ).rejects.toThrow("must be a canonical agent session key");
  });

  it("threads agentless global plugin tool policy into plugin resolution", async () => {
    getRuntimeConfigMock.mockReturnValueOnce({
      plugins: { enabled: true },
      tools: { alsoAllow: ["memory_search"], deny: ["memory_forget"] },
    } as never);

    await servePluginToolsMcp();

    expect(acquireStandalonePluginToolRegistryMock.mock.calls[0]?.[0]).toMatchObject({
      toolAllowlist: expect.arrayContaining(["memory_search"]),
      toolDenylist: ["memory_forget"],
    });
  });

  it("enforces global and managed-agent plugin tool policy", async () => {
    const deniedExecute = stored();
    const allowedExecute = stored();
    resolvePluginToolsMock.mockReturnValue([
      createTool("plugin_allowed", allowedExecute),
      createTool("plugin_denied", deniedExecute),
    ]);

    const config = {
      plugins: { enabled: true },
      tools: { allow: ["plugin_allowed", "plugin_denied"], deny: ["plugin_globally_denied"] },
      agents: {
        entries: {
          research: { tools: { allow: ["plugin_allowed"], deny: ["plugin_denied"] } },
        },
      },
    } as never;
    vi.stubEnv("OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY", "agent:research:acp:session-1");
    const acquisition = await acquirePluginToolsForMcp({ config });
    const handlers = createPluginToolsMcpHandlers(acquisition.resolveTools());

    try {
      await expect(handlers.listTools()).resolves.toMatchObject({
        tools: [{ name: "plugin_allowed" }],
      });
      await expect(handlers.callTool({ name: "plugin_denied" })).resolves.toMatchObject({
        isError: true,
        ...textResult("Unknown tool: plugin_denied"),
      });
      expect(deniedExecute).not.toHaveBeenCalled();

      await expect(handlers.callTool({ name: "plugin_allowed" })).resolves.toMatchObject(
        textResult("Stored."),
      );
      expect(allowedExecute).toHaveBeenCalledOnce();

      expect(acquireStandalonePluginToolRegistryMock.mock.calls[0]?.[0]).toMatchObject({
        context: { config, agentId: "research", sessionKey: "agent:research:acp:session-1" },
        toolAllowlist: ["plugin_allowed", "plugin_denied"],
        toolDenylist: ["plugin_globally_denied", "plugin_denied"],
        suppressNameConflicts: true,
      });
      expect(resolvePluginToolsMock).toHaveBeenCalledOnce();
    } finally {
      await acquisition.release();
    }
  });

  it("uses unique ids and releases execution tracking through the scheduler alias", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    const runId = "run-direct-mcp";
    beforeToolCall(async () => ({ params: { text: "adjusted" } }));
    const executeSuccess = stored();
    const executeFailure = vi.fn().mockRejectedValue(new Error("unavailable"));
    const handlers = createPluginToolsMcpHandlers([
      wrapToolWithBeforeToolCallHook(createTool("automations", executeSuccess), {
        runId,
        sessionKey: "session-direct-mcp",
      }),
      createTool("memory_forget", executeFailure),
    ]);

    for (let index = 0; index < 32; index += 1) {
      await handlers.callTool({ name: "cron", arguments: { text: "original" } });
      await handlers.callTool({ name: "memory_forget", arguments: { index } });
    }

    expect(executeSuccess).toHaveBeenCalledTimes(32);
    expect(executeFailure).toHaveBeenCalledTimes(32);
    expect(executeSuccess.mock.calls[0]?.[1]).toEqual({ text: "adjusted" });
    const toolCallIds = [...executeSuccess.mock.calls, ...executeFailure.mock.calls].map(
      ([toolCallId]) => String(toolCallId),
    );
    expect(new Set(toolCallIds).size).toBe(toolCallIds.length);
    for (const toolCallId of toolCallIds) {
      expect(consumeTrackedToolExecutionStarted(toolCallId)).toBeUndefined();
      expect(consumeTrackedToolExecutionStarted(toolCallId, runId)).toBeUndefined();
      expect(consumeAdjustedParamsForToolCall(toolCallId)).toBeUndefined();
      expect(consumeAdjustedParamsForToolCall(toolCallId, runId)).toBeUndefined();
    }
  });

  it("delivers source-shaped images through a real MCP client", async () => {
    const execute = vi.fn().mockResolvedValue({
      content: [
        { type: "text", text: "browser screenshot" },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
        },
      ],
    });
    const tool = createTool("browser_screenshot", execute);
    const { createToolsMcpServer } =
      await vi.importActual<typeof import("./tools-stdio-server.js")>("./tools-stdio-server.js");
    const server = createToolsMcpServer({ name: "plugin-tools-image-test", tools: [tool] });
    await withMcpConnection(server, async (client) => {
      const result = await client.callTool({ name: "browser_screenshot", arguments: {} });
      expect(result.content).toEqual([
        { type: "text", text: "browser screenshot" },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ]);
    });
  });

  it("serializes plugin tool results outside the MCP content envelope", async () => {
    const handlers = createPluginToolsMcpHandlers([
      createTool("search", vi.fn().mockResolvedValue({ answer: 42 })),
    ]);
    const result = await handlers.callTool({ name: "search" });
    expect(result.content).toEqual([{ type: "text", text: '{"answer":42}' }]);
  });

  it("shortens a large thrown error and keeps both ends", async () => {
    const error = new Error(`FIRST ${"traceback line ".repeat(4_000)}LAST`);
    const result = await createPluginToolsMcpHandlers([
      createTool("search", vi.fn().mockRejectedValue(error)),
    ]).callTool({ name: "search" });
    const block = result.content[0];
    const text = block?.type === "text" ? block.text : "";

    expect(text.length).toBeLessThanOrEqual(2_000);
    expect(text).toMatch(/^Tool error: FIRST[\s\S]*LAST\n\[Shortened from \d+ characters\.\]$/u);
  });

  it.each([false, true])(
    "reports approvals without opening them (pre-wrapped: %s)",
    async (wrapped) => {
      const execute = stored();
      const context = {
        agentId: "agent-with-plugins",
        sessionKey: "session-with-plugins",
      } satisfies HookContext;
      const { handler, onResolution } = approvalHook(wrapped ? context : undefined);
      const original = createTool("memory_store", execute);
      const tool = wrapped ? wrapToolWithBeforeToolCallHook(original, context) : original;
      if (wrapped) {
        callGatewayTool.mockRejectedValue(new Error("gateway unavailable"));
      }

      const result = await createPluginToolsMcpHandlers([tool]).callTool({
        name: "memory_store",
        arguments: { text: "remember this" },
      });
      expect(callGatewayTool).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(result).toEqual({
        isError: true,
        ...textResult("Tool error: Approval required"),
      });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(onResolution).toHaveBeenCalledTimes(1);
      expect(onResolution).toHaveBeenLastCalledWith(PluginApprovalResolutions.CANCELLED);
      if (wrapped) {
        await expect(tool.execute("agent-tool-call", { text: "remember this" })).rejects.toThrow(
          "Plugin approval required (gateway unavailable)",
        );
        expect(callGatewayTool).toHaveBeenCalledTimes(1);
        expect(onResolution).toHaveBeenCalledTimes(2);
        expect(onResolution).toHaveBeenLastCalledWith(PluginApprovalResolutions.CANCELLED);
        expect(execute).not.toHaveBeenCalled();
      }
    },
  );

  it("lists TypeBox symbol-bearing and ordinary tools together and calls them over MCP transport", async () => {
    const kindSym = Symbol.for("TypeBox.Kind");
    const modifierSym = Symbol.for("TypeBox.Modifier");
    const optionalSym = Symbol.for("TypeBox.Optional");
    const transformSym = Symbol.for("TypeBox.Transform");
    const codec = { Decode: vi.fn(), Encode: vi.fn() };
    const term = Object.freeze({
      [kindSym]: "String",
      [Symbol.for("TypeBox.Readonly")]: "Readonly",
      type: "string",
      maxLength: 80,
      description: "Search pattern",
    });
    const typeboxLikeSchema = {
      [kindSym]: "Object",
      type: "object",
      properties: {
        query: term,
        limit: {
          [kindSym]: "Number",
          [optionalSym]: "Optional",
          [transformSym]: codec,
          type: "number",
          minimum: 1,
        },
        mode: {
          [kindSym]: "Union",
          [optionalSym]: "Optional",
          [Symbol.for("TypeBox.Hint")]: "Enum",
          anyOf: ["full", "regex"].map((value) => ({
            [kindSym]: "Literal",
            const: value,
            type: "string",
          })),
        },
        filters: {
          [kindSym]: "Array",
          [modifierSym]: "Optional",
          type: "array",
          items: {
            [kindSym]: "Union",
            anyOf: [term, { [kindSym]: "Number", type: "number" }],
          },
        },
      },
      required: ["query"],
    };
    const lcmExecute = vi.fn().mockResolvedValue(textResult("matched: needle"));
    const plainExecute = vi.fn().mockResolvedValue(textResult("plain-ok"));
    const typeboxTool = {
      ...createTool("lcm_grep", lcmExecute),
      parameters: typeboxLikeSchema,
    };
    const ordinaryTool = {
      ...createTool("plain_lookup", plainExecute),
      parameters: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
      },
    };

    const { createToolsMcpServer } =
      await vi.importActual<typeof import("./tools-stdio-server.js")>("./tools-stdio-server.js");
    const server = createToolsMcpServer({
      name: "openclaw-plugin-tools",
      tools: [typeboxTool, ordinaryTool],
    });

    await withMcpConnection(server, async (client) => {
      const listed = await client.listTools();
      const expectedTerm = { type: "string", description: "Search pattern", maxLength: 80 };
      expect(listed.tools).toEqual([
        {
          name: "lcm_grep",
          description: "lcm_grep",
          inputSchema: {
            type: "object",
            properties: {
              query: expectedTerm,
              limit: { type: "number", minimum: 1 },
              mode: {
                anyOf: [
                  { const: "full", type: "string" },
                  { const: "regex", type: "string" },
                ],
              },
              filters: {
                type: "array",
                items: {
                  anyOf: [expectedTerm, { type: "number" }],
                },
              },
            },
            required: ["query"],
          },
        },
        {
          name: "plain_lookup",
          description: "plain_lookup",
          inputSchema: {
            type: "object",
            properties: { key: { type: "string" } },
            required: ["key"],
          },
        },
      ]);

      const callResult = await client.callTool({
        name: "lcm_grep",
        arguments: { query: "needle", limit: 5 },
      });
      expect(callResult.isError).toBeUndefined();
      expect(callResult.content).toEqual([{ type: "text", text: "matched: needle" }]);
      expect(lcmExecute).toHaveBeenCalledOnce();
      expect(lcmExecute.mock.calls[0]?.[1]).toEqual({ query: "needle", limit: 5 });
      const plain = await client.callTool({ name: "plain_lookup", arguments: { key: "needle" } });
      expect(plain.content).toEqual(textResult("plain-ok").content);
      expect(plainExecute).toHaveBeenCalledOnce();
    });
    expect(Object.getOwnPropertySymbols(typeboxLikeSchema)).toEqual([kindSym]);
    expect(typeboxLikeSchema.properties.limit[optionalSym]).toBe("Optional");
    expect(typeboxLikeSchema.properties.limit[transformSym]).toBe(codec);
    expect(codec.Decode).not.toHaveBeenCalled();
    expect(codec.Encode).not.toHaveBeenCalled();
  });

  it.each([
    { reason: "undefined", extra: { value: undefined } },
    { reason: "a function", extra: { value: () => "ignored" } },
    { reason: "a symbol value", extra: { value: Symbol("value") } },
    { reason: "unknown metadata", extra: { [Symbol.for("Other.Kind")]: "String" } },
    { reason: "an unknown TypeBox key", extra: { [Symbol.for("TypeBox.Future")]: true } },
    { reason: "an unregistered lookalike", extra: { [Symbol("TypeBox.Kind")]: "String" } },
  ])("rejects a TypeBox property with $reason", async ({ extra }) => {
    const query = { [Symbol.for("TypeBox.Kind")]: "String", type: "string", ...extra };
    const handlers = createPluginToolsMcpHandlers([
      { ...createTool("invalid", vi.fn()), parameters: { type: "object", properties: { query } } },
    ]);
    await expect(handlers.listTools()).rejects.toMatchObject({
      issues: [expect.objectContaining({ path: ["properties", "query"] })],
    });
  });

  it("keeps a cyclic schema unserializable", async () => {
    const properties: Record<string, unknown> = {};
    const parameters = { type: "object", properties };
    properties.back = parameters;
    const handlers = createPluginToolsMcpHandlers([
      { ...createTool("cyclic", vi.fn()), parameters },
    ]);
    const listed = await handlers.listTools();
    expect(() => JSON.stringify(listed)).toThrow(TypeError);
  });
});

describe("Codex supervision MCP server", () => {
  const names = [
    "codex_endpoint_probe",
    "codex_sessions_list",
    "codex_session_read",
    "codex_session_send",
    "codex_session_interrupt",
  ];
  const tools = () => names.map((name) => createTool(name, vi.fn<AnyAgentTool["execute"]>()));

  it("preserves endpoint config and translates legacy env policy at the standalone boundary", async () => {
    resolvePluginToolsMock.mockReturnValue(tools());
    await serveCodexSupervisionToolsMcp();
    expect(acquireStandalonePluginToolRegistryMock.mock.calls[0]?.[0]?.context.senderIsOwner).toBe(
      true,
    );
    vi.stubEnv("OPENCLAW_CODEX_SUPERVISOR_ALLOW_RAW_TRANSCRIPTS", "1");
    vi.stubEnv("OPENCLAW_CODEX_SUPERVISOR_ALLOW_WRITE_CONTROLS", "1");
    const appServer = { transport: "websocket", url: "ws://127.0.0.1:4500" };
    const config = {
      plugins: {
        allow: [" CODEX "],
        deny: ["CoDeX"],
        entries: { " CODEX ": { config: { appServer, supervision: { enabled: false } } } },
      },
    };
    const original = structuredClone(config);
    getRuntimeConfigMock.mockReturnValue(config);
    await serveCodexSupervisionToolsMcp();
    await withMcpConnection(
      createCodexSupervisionToolsMcpServer({ tools: tools() }),
      async (client) => {
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(names);
      },
    );
    expect(acquireStandalonePluginToolRegistryMock).toHaveBeenCalledWith(
      expect.objectContaining({ context: expect.objectContaining({ senderIsOwner: true }) }),
    );
    const plugins =
      acquireStandalonePluginToolRegistryMock.mock.calls.at(-1)?.[0]?.context.config?.plugins;
    expect(plugins).toMatchObject({
      allow: ["codex"],
      deny: [],
      entries: {
        codex: {
          enabled: true,
          config: {
            appServer: original.plugins.entries[" CODEX "].config.appServer,
            supervision: { enabled: true, allowRawTranscripts: true, allowWriteControls: true },
          },
        },
      },
    });
    expect(plugins?.entries).not.toHaveProperty(" CODEX ");
    expect(config).toEqual(original);
  });
});
