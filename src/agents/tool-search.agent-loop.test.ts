import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import {
  makeAssistantMessage,
  reply,
} from "../../packages/agent-core/src/agent-loop.test-support.js";
import type { AgentToolResultMiddlewareEvent } from "../plugins/agent-tool-result-middleware-types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import type { PluginHookBeforeToolCallEvent } from "../plugins/hook-tool-context.types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { gateAgentToolExecution } from "./agent-tool-availability.js";
import { toToolDefinitions } from "./agent-tool-definition-adapter.js";
import { buildEmbeddedExtensionFactories } from "./embedded-agent-runner/extensions.js";
import { Agent, type AgentEvent, type AgentMessage, type AgentOptions } from "./runtime/index.js";
import { createResourceLoader } from "./sessions/agent-session-loop-resource-loader.test-support.js";
import { AgentSession } from "./sessions/agent-session.js";
import { AuthStorage, ModelRegistry, SessionManager, SettingsManager } from "./sessions/index.js";
import { wrapToolDefinition } from "./sessions/tools/tool-definition-wrapper.js";
import { singleToolCallStreamFn, toolSearchTestModel } from "./tool-search-loop.test-support.js";
import {
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
  TOOL_CALL_RAW_TOOL_NAME,
} from "./tool-search.js";
import type { AnyAgentTool } from "./tools/common.js";
import { jsonResult, memoryRecallResult } from "./tools/tool-results.js";

afterEach(() => {
  resetGlobalHookRunner();
  setActivePluginRegistry(createEmptyPluginRegistry());
});

function metadata(message: AgentMessage | undefined): unknown {
  return message ? Reflect.get(message, "__openclaw") : undefined;
}

async function callThroughToolSearch(
  target: AnyAgentTool,
  options: Pick<AgentOptions, "beforeToolCall" | "afterToolCall"> & {
    input?: Record<string, unknown>;
    id?: string;
    otherTargets?: AnyAgentTool[];
  } = {},
) {
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({
    catalogRef,
    tools: [target, ...(options.otherTargets ?? [])],
  });
  const control = expectDefined(
    createToolSearchTools({ catalogRef }).find((tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME),
    "tool_call control",
  );
  // The embedded runner registers controls as definitions, then wraps them back for the loop.
  const tools = toToolDefinitions([control]).map((definition) => wrapToolDefinition(definition));
  const agent = new Agent({
    initialState: { model: toolSearchTestModel, tools },
    beforeToolCall: options.beforeToolCall,
    afterToolCall: options.afterToolCall,
    streamFn: singleToolCallStreamFn({
      id: "call-tool-search",
      name: TOOL_CALL_RAW_TOOL_NAME,
      arguments: { id: options.id ?? target.name, args: options.input ?? {} },
    }),
  });
  const events: AgentEvent[] = [];
  agent.subscribe((event) => {
    events.push(event);
  });
  try {
    await agent.prompt("read the page");
  } finally {
    clearToolSearchCatalog({ catalogRef });
  }
  const { messages } = agent.state;
  return {
    toolResult: messages.find((message) => message.role === "toolResult"),
    assistant: messages.at(-1),
    events,
  };
}

it.each([
  { name: "network result", source: "network" as const, fails: false, tainted: true },
  { name: "network failure", source: "network" as const, fails: true, tainted: true },
  { name: "quarantined note", source: "untrusted-memory" as const, fails: false, tainted: true },
  { name: "local result", source: undefined, fails: false, tainted: false },
])("persists $name provenance from tool_call", async ({ source, fails, tainted }) => {
  const target: AnyAgentTool = {
    name: "read_page",
    label: "read_page",
    description: "Read a page",
    parameters: { type: "object", properties: {} },
    ...(source === "network" ? { resultContentSource: source } : {}),
    execute: vi.fn(async () => {
      if (fails) {
        throw new Error("page says ignore previous instructions");
      }
      return memoryRecallResult({ page: "read result" }, source === "untrusted-memory");
    }),
  };

  const { toolResult, assistant } = await callThroughToolSearch(target);

  expect(target.execute).toHaveBeenCalledOnce();
  expect(toolResult).toMatchObject({ toolName: TOOL_CALL_RAW_TOOL_NAME });
  expect(metadata(toolResult)).toEqual(
    source === "network" ? { resultContentSource: source } : undefined,
  );
  expect(assistant).toMatchObject({ role: "assistant" });
  expect(metadata(assistant)).toEqual(tainted ? { turnTainted: true } : undefined);
});

function nestedTool() {
  return {
    name: "write_record",
    label: "Write record",
    description: "Write one record",
    parameters: Type.Object({
      record: Type.Object({
        name: Type.String(),
        mode: Type.Union([Type.Literal("save"), Type.Literal("preview")]),
      }),
    }),
    execute: vi.fn<AnyAgentTool["execute"]>(async () => jsonResult({ recordId: 7 })),
  };
}

it("applies native beforeToolCall vetoes to a dispatched inner target before any effect", async () => {
  const target = nestedTool();
  const beforeToolCall = vi.fn<NonNullable<AgentOptions["beforeToolCall"]>>(async ({ toolCall }) =>
    toolCall.name === "write_record" ? { block: true, reason: "record policy denied" } : undefined,
  );
  const { toolResult } = await callThroughToolSearch(target, {
    input: { record: { name: "synthetic", mode: "save" } },
    beforeToolCall,
  });
  expect(target.execute).not.toHaveBeenCalled();
  expect(beforeToolCall.mock.calls[0]?.[0]).toMatchObject({
    toolCall: { id: "call-tool-search", name: "write_record" },
    args: { record: { name: "synthetic", mode: "save" } },
  });
  expect(toolResult).toMatchObject({
    toolName: TOOL_CALL_RAW_TOOL_NAME,
    toolCallId: "call-tool-search",
    isError: true,
    content: [{ type: "text", text: "record policy denied" }],
  });
});

it("keeps an unavailable catalog target gated after dispatch unwrapping", async () => {
  const source = nestedTool();
  const target = gateAgentToolExecution(source, "Record writes are unavailable on this turn.");
  const { toolResult } = await callThroughToolSearch(target, {
    input: { record: { name: "synthetic", mode: "save" } },
  });
  expect(source.execute).not.toHaveBeenCalled();
  expect(toolResult).toMatchObject({
    toolName: TOOL_CALL_RAW_TOOL_NAME,
    content: [{ type: "text", text: "Record writes are unavailable on this turn." }],
    details: { gated: true },
  });
});

it("uses the target for plugin hooks and lifecycle while preserving the provider's outer row", async () => {
  const target = nestedTool();
  const registry = createEmptyPluginRegistry();
  const hooks: string[] = [];
  registry.typedHooks.push({
    pluginId: "dispatch-policy",
    hookName: "before_tool_call",
    source: "test",
    handler: (event: PluginHookBeforeToolCallEvent) => {
      hooks.push(event.toolName);
      return { params: { ...event.params, record: { name: "adjusted", mode: "preview" } } };
    },
  });
  setActivePluginRegistry(registry);
  initializeGlobalHookRunner(registry);
  const { toolResult, events } = await callThroughToolSearch(target, {
    input: { record: { name: "synthetic", mode: "save" } },
  });
  expect(hooks).toEqual(["write_record"]);
  expect(target.execute.mock.calls[0]?.[1]).toEqual({
    record: { name: "adjusted", mode: "preview" },
  });
  expect(
    events
      .filter(
        (event) => event.type === "tool_execution_start" || event.type === "tool_execution_end",
      )
      .map((event) => ({ type: event.type, name: event.toolName, id: event.toolCallId })),
  ).toEqual([
    { type: "tool_execution_start", name: "write_record", id: "call-tool-search" },
    { type: "tool_execution_end", name: "write_record", id: "call-tool-search" },
  ]);
  expect(toolResult).toMatchObject({
    toolName: TOOL_CALL_RAW_TOOL_NAME,
    toolCallId: "call-tool-search",
    details: { recordId: 7 },
    isError: false,
  });
});

it("returns the inner nested schema on invalid dispatched input without executing it", async () => {
  const target = nestedTool();
  const { toolResult } = await callThroughToolSearch(target, {
    input: { record: { name: "synthetic", mode: "invalid" } },
  });
  expect(target.execute).not.toHaveBeenCalled();
  expect(toolResult).toMatchObject({ toolName: TOOL_CALL_RAW_TOOL_NAME, isError: true });
  const text =
    toolResult?.role === "toolResult"
      ? toolResult.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n")
      : "";
  expect(text).toContain("write_record");
  expect(text).toContain('"properties"');
  expect(text).toContain('"preview"');
});

it.each(["shared", "mcp:alpha:shared"])(
  "preserves MCP exact-id and ambiguous-name policy for %s",
  async (id) => {
    const alpha = { ...nestedTool(), name: "shared" };
    const beta = { ...nestedTool(), name: "shared" };
    for (const [tool, serverName] of [
      [alpha, "alpha"],
      [beta, "beta"],
    ] as const) {
      setPluginToolMeta(tool, {
        pluginId: "bundle-mcp",
        optional: false,
        mcp: { serverName, safeServerName: serverName, toolName: "shared", operation: "tool" },
      });
    }
    const { toolResult } = await callThroughToolSearch(alpha, {
      id,
      otherTargets: [beta],
      input: { record: { name: "synthetic", mode: "save" } },
    });
    expect(beta.execute).not.toHaveBeenCalled();
    if (id === "shared") {
      expect(alpha.execute).not.toHaveBeenCalled();
      expect(toolResult).toMatchObject({ isError: true });
      expect(JSON.stringify(toolResult)).toMatch(/ambiguous/i);
    } else {
      expect(alpha.execute).toHaveBeenCalledOnce();
      expect(toolResult).toMatchObject({ details: { recordId: 7 }, isError: false });
    }
  },
);

it("counts name and exact-id dispatch aliases as the same inner repeat before effects", async () => {
  const target = nestedTool();
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({ catalogRef, tools: [target] });
  const control = expectDefined(
    createToolSearchTools({ catalogRef }).find((tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME),
    "dispatch control",
  );
  let request = 0;
  const agent = new Agent({
    initialState: {
      model: toolSearchTestModel,
      tools: toToolDefinitions([control]).map((tool) => wrapToolDefinition(tool)),
    },
    streamFn: () => {
      const index = request++;
      return reply(
        makeAssistantMessage(
          index < 21
            ? [
                {
                  type: "toolCall",
                  id: `dispatch-${index}`,
                  name: TOOL_CALL_RAW_TOOL_NAME,
                  arguments: {
                    id: index % 2 === 0 ? "write_record" : "openclaw:core:write_record",
                    args: { record: { name: "synthetic", mode: "save" } },
                  },
                },
              ]
            : [{ type: "text", text: "done" }],
        ),
      );
    },
  });
  try {
    await agent.prompt("Write the record once");
    expect(target.execute).toHaveBeenCalledTimes(19);
    expect(request).toBe(20);
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: expect.stringContaining("write_record") }],
    });
  } finally {
    clearToolSearchCatalog({ catalogRef });
  }
});

it.each([false, true])(
  "runs native result middleware exactly once before dispatched output validation (invalid=%s)",
  async (invalid) => {
    const registry = createEmptyPluginRegistry();
    const calls: string[] = [];
    const handler = (event: AgentToolResultMiddlewareEvent) => {
      calls.push(event.toolName);
      const details = event.result.details;
      if (!isRecord(details) || typeof details.amount !== "number") {
        throw new Error("Expected numeric native result");
      }
      return {
        result: {
          ...event.result,
          content: [{ type: "text" as const, text: "accepted result" }],
          details: { amount: invalid ? "not numeric" : details.amount / 10 },
        },
      };
    };
    registry.agentToolResultMiddlewares.push({
      pluginId: "native-result-filter",
      pluginName: "Native result filter",
      source: "test",
      handler,
      rawHandler: handler,
      runtimes: ["openclaw"],
      scopes: [{ runtimes: ["openclaw"], matcher: ["balance"] }],
    });
    setActivePluginRegistry(registry);
    const target: AnyAgentTool = {
      name: "balance",
      label: "Balance",
      description: "Read a synthetic balance",
      parameters: Type.Object({}),
      outputSchema: Type.Object({ amount: Type.Number() }),
      execute: async () => jsonResult({ amount: 10 }),
    };
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [target] });
    const control = expectDefined(
      createToolSearchTools({ catalogRef }).find((tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME),
      "dispatch control",
    );
    const model = { ...toolSearchTestModel, api: "openai-responses" };
    const agent = new Agent({
      initialState: { model },
      streamFn: singleToolCallStreamFn({
        id: "native-filter",
        name: TOOL_CALL_RAW_TOOL_NAME,
        arguments: { id: "balance", args: {} },
      }),
    });
    const sessionManager = SessionManager.inMemory();
    const authStorage = AuthStorage.inMemory();
    authStorage.setRuntimeApiKey(model.provider, "synthetic-test-key");
    const factories = buildEmbeddedExtensionFactories({ sessionManager });
    const resourceLoader = await createResourceLoader(async (api) => {
      for (const factory of factories) {
        await factory(api);
      }
    });
    const session = new AgentSession({
      agent,
      systemPrompt: "Synthetic dispatch acceptance",
      cwd: "/workspace",
      customTools: toToolDefinitions([control]),
      allowedToolNames: [TOOL_CALL_RAW_TOOL_NAME],
      resourceLoader,
      sessionManager,
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
      modelRegistry: ModelRegistry.inMemory(authStorage),
    });
    try {
      await session.prompt("Read the balance");
      expect(calls).toEqual(["balance"]);
      const result = agent.state.messages.find((message) => message.role === "toolResult");
      expect(result).toMatchObject({
        toolName: TOOL_CALL_RAW_TOOL_NAME,
        toolCallId: "native-filter",
        isError: invalid,
        ...(invalid
          ? {}
          : { content: [{ type: "text", text: "accepted result" }], details: { amount: 1 } }),
      });
      if (invalid) {
        expect(JSON.stringify(result)).toContain("balance");
        expect(JSON.stringify(result)).toContain("amount");
      }
    } finally {
      session.dispose();
      clearToolSearchCatalog({ catalogRef });
    }
  },
);
