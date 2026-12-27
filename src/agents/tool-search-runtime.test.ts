import { Agent, type AgentEvent, type AgentTool } from "openclaw/plugin-sdk/agent-core";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { prepareDispatchArguments } from "../../packages/agent-core/src/dispatch-call.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { resetSecretRedactionRegistryForTest } from "../logging/secret-redaction-registry.test-support.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import type { PluginHookBeforeToolCallEvent } from "../plugins/hook-tool-context.types.js";
import { addTestHook, createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import {
  SecretSurfaceUnavailableError,
  setActiveDegradedSecretOwners,
} from "../secrets/runtime-degraded-state.js";
import { fixtureCatalog } from "./agent-bundle-mcp-fixture.test-support.js";
import { buildBundleMcpToolsFromCatalog } from "./agent-bundle-mcp-materialize.js";
import { markAgentToolExecutionUnavailable } from "./agent-tool-availability.js";
import { toToolDefinitions } from "./agent-tool-definition-adapter.js";
import { copyAgentToolMetadata } from "./agent-tool-metadata.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.js";
import { finalizeAgentTools } from "./agent-tools.finalize.js";
import { codeModeReplayIdForToolCall } from "./code-mode-bridge.js";
import { createCodeModeCatalogProjection } from "./code-mode-catalog.js";
import { createCodeModeNamespaceRuntime } from "./code-mode-namespaces.js";
import { boundToolResult } from "./embedded-agent-runner/tool-result-bound.js";
import { wrapToolDefinition } from "./sessions/tools/tool-definition-wrapper.js";
import { readToolInputSchema } from "./sessions/tools/tool-schemas.js";
import { assertCompleteToolResult, resolveToolResultBudget } from "./tool-result-limits.js";
import {
  addClientToolsToToolCatalog,
  compactToolSearchCatalogEntry,
} from "./tool-search-catalog.js";
import {
  singleToolCallStreamFn as createSingleToolCallStreamFn,
  toolSearchTestModel as model,
} from "./tool-search-loop.test-support.js";
import { readToolSearchCallArgs } from "./tool-search-request.js";
import {
  formatToolSearchControlError,
  formatToolSearchControlResult,
  ToolSearchRuntime,
} from "./tool-search-runtime.js";
import type { ToolSearchCatalogEntry } from "./tool-search-types.js";
import {
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
  resolveToolSearchConfig,
  TOOL_CALL_RAW_TOOL_NAME,
  TOOL_DESCRIBE_RAW_TOOL_NAME,
  TOOL_SEARCH_RAW_TOOL_NAME,
} from "./tool-search.js";
import { jsonResult, textResult, type AnyAgentTool } from "./tools/common.js";
import { createWebSearchTool } from "./tools/web-search.js";

afterEach(() => {
  resetSecretRedactionRegistryForTest();
  resetGlobalHookRunner();
  setActiveDegradedSecretOwners([]);
});

function fakeTool(name: string, parameters = Type.Object({})): AnyAgentTool {
  return {
    name,
    label: name,
    description: `Run ${name}`,
    parameters,
    execute: vi.fn(async (_toolCallId, input) => jsonResult({ input })),
  };
}

function createRuntime(tools: AnyAgentTool[]) {
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({ catalogRef, tools });
  const config = { tools: { toolSearch: { enabled: true, mode: "tools" } } } as never;
  return {
    catalogRef,
    config,
    runtime: new ToolSearchRuntime({ catalogRef }, resolveToolSearchConfig(config), {
      validateInput: true,
    }),
  };
}

describe("MCP description lookup", () => {
  function setup(wrapBeforeToolCallHook = true, toolExecutionAllow?: readonly string[]) {
    const tools = (names: string[]) =>
      buildBundleMcpToolsFromCatalog({
        catalog: fixtureCatalog(
          "notes-archive",
          names.map((toolName) => ({ toolName })),
        ),
      });
    const lookupTool = tools(["lookup"])[0]!;
    const { catalogRef, config } = createRuntime([lookupTool]);
    const hook = vi.fn((event: PluginHookBeforeToolCallEvent) => {
      const lookup = event.toolDescriptionLookup;
      if (lookup?.status === "unknown" && lookup.candidateId) {
        return { params: { ...event.params, id: lookup.candidateId } };
      }
      return undefined;
    });
    const registry = createMockPluginRegistry([]);
    addTestHook({ registry, pluginId: "test-plugin", hookName: "before_tool_call", handler: hook });
    initializeGlobalHookRunner(registry);
    const controls = finalizeAgentTools({
      tools: createToolSearchTools({ catalogRef, config, toolExecutionAllow }),
      hookContext: { sessionId: "describe" },
      wrapBeforeToolCallHook,
    });
    return {
      catalogRef,
      lookupTool,
      replace: (names: string[]) =>
        registerHeadlessToolSearchCatalog({ catalogRef, tools: tools(names) }),
      hook,
      describeTool: controls.find((tool) => tool.name === TOOL_DESCRIBE_RAW_TOOL_NAME)!,
      dispatch: controls.find((tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME)!,
    };
  }

  it.each([true, false])(
    "lets a hook repair an unknown id once and respects a replacement catalog (wrapped=%s)",
    async (wrapped) => {
      const { describeTool, hook, replace } = setup(wrapped);
      const adapted = wrapToolDefinition(toToolDefinitions([describeTool])[0]!);
      const candidateId = "mcp:notes-archive:notes-archive__lookup";
      const id = candidateId + "-archive";
      await expect(adapted.execute("repair", { id })).resolves.toMatchObject({
        details: { id: candidateId },
      });
      expect(hook.mock.calls[0]?.[0].toolDescriptionLookup).toEqual({
        id,
        status: "unknown",
        candidateId,
      });
      replace(["lookup", "lookup-archive"]);
      await expect(adapted.execute("preserve", { id })).resolves.toMatchObject({
        details: { id },
      });
      expect(hook.mock.calls[1]?.[0].toolDescriptionLookup).toEqual({ id, status: "found" });
      expect(hook).toHaveBeenCalledTimes(2);
    },
  );

  const anchor = "mcp:notes-archive:notes-archive__lookup";
  const alias = anchor + "-archive";
  const shortName = "notes-archive__lookup";

  it.each([
    shortName + " extra details",
    shortName + "\nextra details",
    shortName + "_placeholder",
    shortName + ".placeholder",
    anchor + "_placeholder",
    anchor + ".placeholder",
  ])("offers a canonical description id for %s without running the tool", async (id) => {
    const { describeTool, hook, lookupTool } = setup();
    const execute = vi.spyOn(lookupTool, "execute");
    await expect(describeTool.execute("describe", { id })).resolves.toMatchObject({
      details: { id: anchor },
    });
    expect(hook.mock.calls[0]?.[0].toolDescriptionLookup).toEqual({
      id,
      status: "unknown",
      candidateId: anchor,
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("preserves exact short names and rejects overlapping description prefixes", async () => {
    const { describeTool, hook, replace } = setup();
    replace(["lookup", "lookup_archive"]);
    const name = shortName + "_archive";
    for (const id of [name, name + " "]) {
      await expect(describeTool.execute("exact", { id })).resolves.toMatchObject({
        details: { id: anchor + "_archive" },
      });
      expect(hook.mock.calls.at(-1)?.[0].toolDescriptionLookup).toEqual({ id, status: "found" });
    }
    for (const id of [name + ".placeholder", anchor + "_archive extra details"]) {
      await expect(describeTool.execute("ambiguous", { id })).rejects.toThrow("Unknown tool id");
      expect(hook.mock.calls.at(-1)?.[0].toolDescriptionLookup).toEqual({
        id,
        status: "ambiguous",
      });
    }
  });

  it("limits short names and new separators to one bounded reference", async () => {
    const { describeTool, hook } = setup();
    for (const ref of [shortName, anchor]) {
      const bounded = (ref + ".").padEnd(512, "x");
      await expect(describeTool.execute("limit", { id: bounded })).resolves.toMatchObject({
        details: { id: anchor },
      });
      for (const id of [bounded + "x", ref + "_placeholder, " + anchor]) {
        await expect(describeTool.execute("reject", { id })).rejects.toThrow("Unknown tool id");
        expect(hook.mock.calls.at(-1)?.[0]).not.toHaveProperty("toolDescriptionLookup.candidateId");
      }
    }
  });

  it("only offers aliases for available, unambiguous catalog targets", async () => {
    const { describeTool, hook, catalogRef, dispatch } = setup();
    const id = shortName + ".placeholder";
    await expect(dispatch.execute("dispatch", { id })).rejects.toThrow("Unknown tool id");
    expect(hook.mock.calls[0]?.[0]).not.toHaveProperty("toolDescriptionLookup");
    const reject = async (input: string, status = "unknown") => {
      await expect(describeTool.execute("reject", { id: input })).rejects.toThrow(
        "Unknown tool id",
      );
      expect(hook.mock.calls.at(-1)?.[0].toolDescriptionLookup).toEqual({ id: input, status });
    };
    const entry = catalogRef.current!.entries[0]!;
    entry.requiresExactId = true;
    await reject(id, "ambiguous");
    await expect(
      describeTool.execute("qualified", { id: anchor + ".placeholder" }),
    ).resolves.toMatchObject({
      details: { id: anchor },
    });
    entry.requiresExactId = false;
    catalogRef.directOnlyToolNames = new Set([shortName]);
    await reject(anchor + " extra details");
    catalogRef.directOnlyToolNames = new Set([anchor]);
    await reject(id);
    delete catalogRef.directOnlyToolNames;
    markAgentToolExecutionUnavailable(entry.tool, true);
    await reject(id);
  });

  it.each([
    [alias, ", ", anchor, ". Some details"],
    [alias, ", ", anchor, "."],
    [anchor, ",", alias, ""],
    [anchor, " , ", anchor, ""],
  ])(
    "confirms two references to one current tool (%s%s%s%s)",
    async (first, separator, second, note) => {
      const { describeTool, hook } = setup();
      const id = first + separator + second + note;
      await expect(describeTool.execute("pair", { id })).resolves.toMatchObject({
        details: { id: anchor },
      });
      expect(hook.mock.calls[0]?.[0].toolDescriptionLookup).toEqual({
        id,
        status: "unknown",
        candidateId: anchor,
        references: [first, second],
      });
    },
  );

  it("does not fall back to a single prefix for conflicting or unconfirmed references", async () => {
    const { describeTool, hook, replace, catalogRef } = setup();
    const reject = async (id: string) => {
      await expect(describeTool.execute("reject", { id })).rejects.toThrow("Unknown tool id");
      expect(hook.mock.calls.at(-1)?.[0].toolDescriptionLookup).toEqual({ id, status: "unknown" });
    };
    await reject(alias + ", " + alias);
    await reject(alias + ", mcp:other:other__lookup");
    await reject(alias + ", " + anchor + ". See other__lookup");
    await reject(alias + ", " + anchor + "..");
    await reject(alias + ", " + anchor + ".other");
    await reject(alias + ", " + anchor + ", " + anchor);
    await reject(alias + ", " + anchor + ". " + "x".repeat(65_536));
    await reject(anchor + ", " + anchor + "-" + "x".repeat(256));
    replace(["lookup", "lookup-archive"]);
    await reject(alias + ", " + anchor);
    await reject(alias + "-other, " + anchor);
    replace(["lookup"]);
    markAgentToolExecutionUnavailable(catalogRef.current!.entries[0]!.tool, true);
    await reject(alias + ", " + anchor);
    await reject(anchor + ", " + anchor);
  });

  it.each([
    ["a trailing note", " extra details"],
    ["a repeated suffix with a note", "-archive__lookup-x extra details"],
    ["a runaway suffix", "-archive__lookupabcde" + "-lookup".repeat(10_000)],
  ])("offers the same visible id for %s without truncating the request", async (_, suffix) => {
    const { describeTool, hook } = setup();
    const candidateId = "mcp:notes-archive:notes-archive__lookup";
    const id = (candidateId + suffix).slice(0, 59_028);
    await expect(describeTool.execute("repair", { id })).resolves.toMatchObject({
      details: { id: candidateId },
    });
    expect(hook.mock.calls[0]?.[0].toolDescriptionLookup).toEqual({
      id,
      status: "unknown",
      candidateId,
    });
  });

  it("preserves an exact long dynamic id and drops a stale candidate after catalog replacement", async () => {
    const { catalogRef, describeTool, hook, replace, lookupTool: tool } = setup();
    const name = "notes-archive__lookup" + "-archive".repeat(64);
    const id = "mcp:notes-archive:" + name;
    const dynamic = copyAgentToolMetadata(tool, { ...tool, name });
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool, dynamic] });
    await expect(describeTool.execute("exact", { id })).resolves.toMatchObject({ details: { id } });
    expect(hook.mock.calls[0]?.[0].toolDescriptionLookup).toEqual({ id, status: "found" });
    const continuation = id + " extra details";
    await expect(describeTool.execute("too-long", { id: continuation })).rejects.toThrow(
      "Unknown tool id",
    );
    expect(hook.mock.calls[1]?.[0].toolDescriptionLookup).toEqual({
      id: continuation,
      status: "unknown",
    });
    replace(["other"]);
    const stale = "mcp:notes-archive:notes-archive__lookup extra details";
    await expect(describeTool.execute("stale", { id: stale })).rejects.toThrow("Unknown tool id");
    expect(hook.mock.calls[2]?.[0].toolDescriptionLookup).toEqual({ id: stale, status: "unknown" });
  });

  it("rejects a partial server name even when it is a visible catalog entry", async () => {
    const { catalogRef, describeTool, hook, lookupTool: tool } = setup();
    const partial = copyAgentToolMetadata(tool, { ...tool, name: "notes" });
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [partial] });
    const id = "mcp:notes-archive:notes-archive__lookup extra details";
    await expect(describeTool.execute("partial", { id })).rejects.toThrow("Unknown tool id");
    expect(hook.mock.calls[0]?.[0].toolDescriptionLookup).toEqual({ id, status: "unknown" });
  });

  it("withholds suggestions outside the run allowlist or without an authoritative catalog", async () => {
    const { describeTool, hook } = setup(true, []);
    const id = "mcp:notes-archive:notes-archive__lookup-archive";
    await expect(describeTool.execute("denied", { id })).rejects.toThrow("Unknown tool id");
    expect(hook.mock.calls[0]?.[0].toolDescriptionLookup).toEqual({ id, status: "unknown" });
    const unrelated = wrapToolWithBeforeToolCallHook(fakeTool(TOOL_DESCRIBE_RAW_TOOL_NAME));
    await unrelated.execute("unrelated", { id });
    expect(hook.mock.calls[1]?.[0]).not.toHaveProperty("toolDescriptionLookup");
  });

  it("withholds ambiguous, unavailable and foreign candidates and never annotates dispatch", async () => {
    const { catalogRef, describeTool, dispatch, hook, replace } = setup();
    const id = "mcp:notes-archive:notes-archive__lookup-archive";
    await expect(dispatch.execute("dispatch", { id })).rejects.toThrow("Unknown tool id");
    expect(hook.mock.calls[0]?.[0]).not.toHaveProperty("toolDescriptionLookup");
    replace(["lookup", "lookup-archive"]);
    const ambiguous = id + "-suffix";
    await expect(describeTool.execute("ambiguous", { id: ambiguous })).rejects.toThrow(
      "Unknown tool id",
    );
    expect(hook.mock.calls[1]?.[0].toolDescriptionLookup).toEqual({
      id: ambiguous,
      status: "ambiguous",
    });
    replace(["lookup"]);
    markAgentToolExecutionUnavailable(catalogRef.current!.entries[0]!.tool, true);
    await expect(describeTool.execute("denied", { id })).rejects.toThrow("Unknown tool id");
    expect(hook.mock.calls[2]?.[0].toolDescriptionLookup).toEqual({ id, status: "unknown" });
    replace(["lookup"]);
    const foreign = "mcp:other:notes-archive__lookup-archive";
    await expect(describeTool.execute("foreign", { id: foreign })).rejects.toThrow(
      "Unknown tool id",
    );
    expect(hook.mock.calls[3]?.[0].toolDescriptionLookup).toEqual({
      id: foreign,
      status: "unknown",
    });
  });
});

it.each([
  [undefined, false],
  ["Shared server guidance", true],
] as const)(
  "marks closed-world discovery as external only for shared instructions (%s)",
  async (instructions, external) => {
    const catalog = fixtureCatalog("home", [{ toolName: "ping", closedWorld: true }]);
    catalog.servers.home!.instructions = instructions;
    const { runtime } = createRuntime(buildBundleMcpToolsFromCatalog({ catalog }));
    await runtime.search("home__ping", { parentToolCallId: "search", limit: 1 });
    await runtime.describe("home__ping", { parentToolCallId: "describe" });
    expect(runtime.hasNetworkContent("search")).toBe(external);
    expect(runtime.hasNetworkContent("describe")).toBe(external);
  },
);

describe("Tool Search flattened call arguments", () => {
  it.each([
    {
      label: "canonical id",
      arguments: { id: "inspect_resource", command: "list", timeout_ms: 5_000 },
      expected: { command: "list", timeout_ms: 5_000 },
    },
    {
      label: "empty args wrapper with dotted params",
      arguments: {
        id: "inspect_resource",
        args: {},
        "args.path": "projects/example.md",
        "args.limit": 20,
      },
      expected: { path: "projects/example.md", limit: 20 },
    },
  ])("preserves target arguments for $label", ({ arguments: args, expected }) => {
    const { catalogRef } = createRuntime([fakeTool("inspect_resource")]);

    expect(readToolSearchCallArgs(args, catalogRef.current)).toEqual({
      id: "inspect_resource",
      input: expected,
    });
  });

  it.each([
    {
      label: "empty input wrapper with flattened target arguments",
      arguments: { id: "inspect_resource", input: {}, command: "list", timeout_ms: 5_000 },
      parameters: Type.Object(
        { command: Type.String(), timeout_ms: Type.Number() },
        { additionalProperties: false },
      ),
      expected: { command: "list", timeout_ms: 5_000 },
    },
  ])(
    "dispatches $label through the real structured tool",
    async ({ arguments: args, parameters, expected }) => {
      const target = fakeTool("inspect_resource", parameters);
      const { catalogRef, config } = createRuntime([target]);
      const callTool = createToolSearchTools({ catalogRef, config }).find(
        (tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME,
      );

      expect(callTool).toBeDefined();
      await callTool!.execute("structured-call", args);

      expect(target.execute).toHaveBeenCalledOnce();
      expect(vi.mocked(target.execute).mock.calls[0]?.[1]).toEqual(expected);
    },
  );

  it("rejects flattened selectors that identify different catalog tools", async () => {
    const intended = fakeTool("inspect_resource");
    const colliding = fakeTool("search");
    const { catalogRef, config } = createRuntime([intended, colliding]);
    const callTool = createToolSearchTools({ catalogRef, config }).find(
      (tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME,
    );

    expect(callTool).toBeDefined();
    await expect(
      callTool!.execute("ambiguous-call", { name: "inspect_resource", id: "search" }),
    ).rejects.toThrow("Ambiguous tool selectors");
    expect(intended.execute).not.toHaveBeenCalled();
    expect(colliding.execute).not.toHaveBeenCalled();
  });
});

describe("Tool Search dispatcher argument preparation", () => {
  it.each([
    { label: "nested wrapper without a selector", input: { args: { path: "/x" } } },
    { label: "nested wrapper that is not a record", input: { args: "not an object" } },
    {
      label: "non-string outer id alongside a valid nested selector",
      input: { id: 1, args: { id: "example_tool" } },
    },
  ])("leaves $label unchanged", ({ input }) => {
    expect(prepareDispatchArguments(input)).toBe(input);
  });

  describe("through the real agent loop", () => {
    function findToolExecutionEnd(
      events: AgentEvent[],
    ): Extract<AgentEvent, { type: "tool_execution_end" }> | undefined {
      return events.find(
        (event): event is Extract<AgentEvent, { type: "tool_execution_end" }> =>
          event.type === "tool_execution_end",
      );
    }

    it("dispatches a real double-wrapped tool_describe payload through prepareToolCallArguments", async () => {
      const target = fakeTool("inspect_resource");
      const { catalogRef, config } = createRuntime([target]);
      const describeTool = createToolSearchTools({ catalogRef, config }).find(
        (tool) => tool.name === TOOL_DESCRIBE_RAW_TOOL_NAME,
      );
      expect(describeTool).toBeDefined();

      const doubleWrapped = { input: { id: "inspect_resource" } };
      const streamFn = createSingleToolCallStreamFn({
        id: "call-1",
        name: TOOL_DESCRIBE_RAW_TOOL_NAME,
        arguments: doubleWrapped,
      });
      const events: AgentEvent[] = [];
      const agent = new Agent({
        initialState: { model, tools: [describeTool] as AgentTool[] },
        streamFn,
      });
      agent.subscribe((event) => {
        events.push(event);
      });

      await agent.prompt("describe inspect_resource with a double-wrapped payload");

      expect(findToolExecutionEnd(events)).toMatchObject({
        toolCallId: "call-1",
        isError: false,
      });
      expect(findToolExecutionEnd(events)?.errorKind).toBeUndefined();
    });
  });
});

describe("Tool Search invocation identity", () => {
  it("preserves replay ids across runtimes while separating assistant responses", async () => {
    const target = fakeTool("read_record");
    const { catalogRef, config, runtime: unscoped } = createRuntime([target]);
    const ctx = { catalogRef, runId: "run-1", sessionId: "session-1" };
    const parentToolCallId = "exec_0";
    const code = "return await read_record({});";
    for (const responseId of ["response-1", "response-1", "response-2"]) {
      const replayId = codeModeReplayIdForToolCall(ctx, parentToolCallId, code, responseId);
      const runtime = new ToolSearchRuntime(ctx, resolveToolSearchConfig(config), {
        callIdScope: replayId.replace(/^cm_replay_/, ""),
      });
      await runtime.call("read_record", {}, { parentToolCallId });
    }
    await unscoped.call("read_record", {}, { parentToolCallId });
    const [first, replay, next, legacy] = vi.mocked(target.execute).mock.calls.map(([id]) => id);
    expect(first).toMatch(/^tool_call:exec_0:[a-f0-9]{24}:read_record:1$/);
    expect(replay).toBe(first);
    expect(next).not.toBe(first);
    expect(legacy).toBe("tool_call:exec_0:read_record:1");
  });
});

describe("Tool Search terminal results", () => {
  it("does not terminate a mixed runtime batch", async () => {
    const first = fakeTool("first_action");
    first.execute = vi.fn(async () => ({ ...jsonResult({ first: true }), terminate: true }));
    const second = fakeTool("second_action");
    second.execute = vi.fn(async () => jsonResult({ second: true }));
    const { runtime } = createRuntime([first, second]);
    const parentToolCallId = "batch-parent";
    await runtime.call("first_action", {}, { parentToolCallId });
    const last = await runtime.call("second_action", {}, { parentToolCallId });
    const result = formatToolSearchControlResult(last, runtime, { parentToolCallId });

    expect(result.terminate).toBeUndefined();
    expect(first.execute).toHaveBeenCalledOnce();
    expect(second.execute).toHaveBeenCalledOnce();
  });
});

describe("Tool Search input schemas", () => {
  it("keeps canonical Gemini read arguments through publication and wrappers", async () => {
    const readTool = fakeTool("read", readToolInputSchema);
    const finalized = finalizeAgentTools({
      tools: [readTool],
      hookContext: { sessionId: "gemini-read" },
      modelProvider: "google",
      modelId: "gemini-4-argon",
      wrapBeforeToolCallHook: false,
    });
    const wrapped = finalized.map((tool) => copyAgentToolMetadata(tool, { ...tool }));
    const { catalogRef, runtime } = createRuntime(wrapped);
    const advertised = catalogRef.current?.entries[0]?.parameters;
    expect(advertised).toHaveProperty("properties.optional.type", "boolean");
    expect(advertised).not.toHaveProperty("properties.optional.enum");

    const input = { path: "nonexistent.txt", optional: true };
    await expect(runtime.call("read", input)).resolves.toBeDefined();
    expect(readTool.execute).toHaveBeenCalledOnce();
  });

  it.each([
    ["ten", "[redacted] (string)"],
    [false, "false (boolean)"],
    [null, "null (null)"],
    [["private payload"], "[array] (array)"],
    [{ password: "private payload" }, "[object] (object)"],
  ])("explains rejected integer input %j and coerces a quoted integer", async (value, received) => {
    const parameters = Type.Object({ maxFires: Type.Integer({ minimum: 1 }) });
    const target = fakeTool("strict_limit", parameters);
    const { runtime } = createRuntime([target]);

    await expect(runtime.call("strict_limit", { maxFires: value })).rejects.toThrow(
      `maxFires: expected integer; received ${received}`,
    );
    expect(target.execute).not.toHaveBeenCalled();
    await expect(runtime.call("strict_limit", { maxFires: "10" })).resolves.toMatchObject({
      result: { details: { input: { maxFires: 10 } } },
    });
    expect(target.execute).toHaveBeenCalledOnce();
  });

  it.each([
    ["apiKey", "12345"],
    ["authorization", 12345],
    ["password", "synthetic-password"],
    ["cardNumber", 4242424242424242],
    ["cvv", 123],
    ["value", "Bearer synthetic-private-credential"],
    ["value", "https://example.invalid/?token=synthetic-private-credential"],
  ])("redacts rejected %s values while retaining their type", async (field, value) => {
    const target = fakeTool("private_limit", Type.Object({ [field]: Type.Boolean() }));
    const { runtime } = createRuntime([target]);
    const failure = await runtime
      .call("private_limit", { [field]: value })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain(`expected boolean; received [redacted] (${typeof value})`);
    expect(message).not.toContain(String(value));
    expect(target.execute).not.toHaveBeenCalled();
  });

  it.each(["123456789", 123456789])("withholds registered scalar secrets %j", async (value) => {
    registerSecretValueForRedaction("123456789");
    const target = fakeTool("registered_limit", Type.Object({ value: Type.Boolean() }));
    const { runtime } = createRuntime([target]);

    const failure = await runtime
      .call("registered_limit", { value })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(`received [redacted] (${typeof value})`);
    expect((failure as Error).message).not.toContain("123456789");
    expect(target.execute).not.toHaveBeenCalled();
  });

  it("redacts registered secrets in rejected property names before truncating details", async () => {
    registerSecretValueForRedaction("synthetic-private-key");
    const target = fakeTool("private_keys", Type.Object({}, { additionalProperties: false }));
    const { runtime } = createRuntime([target]);
    const failure = await runtime
      .call("private_keys", {
        ["synthetic-private-key".repeat(100)]: true,
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("[redacted]");
    expect((failure as Error).message).not.toContain("synthetic-private-key");
    expect((failure as Error).message.length).toBeLessThan(1_000);
    expect(target.execute).not.toHaveBeenCalled();
  });

  it("uses exact nested paths rather than similarly spelled sensitive fields", async () => {
    const target = fakeTool(
      "nested_limit",
      Type.Object({
        "a.b": Type.Integer(),
        a: Type.Object({ b: Type.String() }),
        credentials: Type.Array(Type.Object({ token: Type.Integer() })),
        "a/b~c": Type.Boolean(),
        "literal: must be number": Type.String(),
      }),
    );
    const { runtime } = createRuntime([target]);

    const failure = await runtime
      .call("nested_limit", {
        "a.b": "10",
        a: { b: "synthetic-private-credential" },
        credentials: [{ token: "12345" }],
        "a/b~c": 42,
        "literal: must be number": false,
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain('a.b: expected integer; received "10" (string)');
    expect(message).toContain(
      "credentials.0.token: expected integer; received [redacted] (string)",
    );
    expect(message).toContain("a.b~c: expected boolean; received 42 (number)");
    expect(message).toContain("literal: must be number: expected string; received false (boolean)");
    expect(message).not.toContain("synthetic-private-credential");
    expect(message).not.toContain("12345");
    expect(target.execute).not.toHaveBeenCalled();
  });

  it("bounds oversized rejected values and validation details without exposing payloads", async () => {
    const properties = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`limit${i}`, Type.Integer()]),
    );
    const target = fakeTool("large_limits", Type.Object(properties));
    const { runtime } = createRuntime([target]);
    const value = Object.fromEntries(
      Object.keys(properties).map((name) => [name, "7".repeat(1_000_000)]),
    );

    const failure = await runtime.call("large_limits", value).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("received [redacted] (string)");
    expect(message).toContain("additional validation issues omitted");
    expect(message.length).toBeLessThan(2_500);
    expect(message).not.toContain("7".repeat(65));
    expect(target.execute).not.toHaveBeenCalled();
  });

  it("bounds oversized unexpected property names without losing validation failure", async () => {
    const parameters = Type.Object({ instruction: Type.String() }, { additionalProperties: false });
    const target = fakeTool("strict_keys", parameters);
    const { runtime } = createRuntime([target]);
    const failure = await runtime
      .call("strict_keys", {
        instruction: "valid",
        ["unexpected".repeat(30_000)]: "synthetic-private-payload",
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("must not have additional properties");
    expect(message).toContain("[truncated]");
    expect(message.length).toBeLessThan(1_000);
    expect(message).not.toContain("synthetic-private-payload");
    expect(target.execute).not.toHaveBeenCalled();
  });

  it.each(["repair", "reject", "block"] as const)(
    "validates the final arguments after a policy hook chooses to %s",
    async (action) => {
      const hook = vi.fn(async () =>
        action === "block"
          ? { block: true, blockReason: "blocked by policy" }
          : { params: { instruction: action === "repair" ? "repaired" : 42 } },
      );
      initializeGlobalHookRunner(
        createMockPluginRegistry([{ hookName: "before_tool_call", handler: hook }]),
      );
      const target = fakeTool(
        "strict_instruction",
        Type.Object({ instruction: Type.String() }, { additionalProperties: false }),
      );
      const { runtime } = createRuntime([target]);
      const input = action === "reject" ? { instruction: "valid" } : {};
      const call = runtime.call("strict_instruction", input);
      if (action === "reject") {
        await expect(call).rejects.toThrow("instruction: expected string; received 42 (number)");
      } else {
        await expect(call).resolves.toMatchObject({
          result: {
            details:
              action === "repair"
                ? { input: { instruction: "repaired" } }
                : { status: "blocked", reason: "blocked by policy" },
          },
        });
      }
      expect(hook).toHaveBeenCalledOnce();
      expect(target.execute).toHaveBeenCalledTimes(action === "repair" ? 1 : 0);
    },
  );

  it("does not apply a parent tool's schema to nested wrapped tool calls", async () => {
    const nested = fakeTool(
      "nested_instruction",
      Type.Object({ marker: Type.String() }, { additionalProperties: false }),
    );
    const wrappedNested = wrapToolWithBeforeToolCallHook(nested);
    const target = fakeTool(
      "strict_instruction",
      Type.Object({ instruction: Type.String() }, { additionalProperties: false }),
    );
    target.execute = vi.fn(async () =>
      wrappedNested.execute("nested-policy-call", { marker: "nested" }),
    );
    const { runtime } = createRuntime([target]);

    await expect(runtime.call("strict_instruction", { instruction: "run" })).resolves.toMatchObject(
      {
        result: { details: { input: { marker: "nested" } } },
      },
    );
    expect(target.execute).toHaveBeenCalledOnce();
    expect(nested.execute).toHaveBeenCalledOnce();
    expect(vi.mocked(nested.execute).mock.calls[0]?.[1]).toEqual({ marker: "nested" });
  });

  it("fails before side effects when a trusted input schema is invalid", async () => {
    const target = fakeTool("invalid_input", { type: "sting" } as never);
    const { runtime } = createRuntime([target]);

    await expect(runtime.call("invalid_input", {})).rejects.toThrow("invalid inputSchema");
    expect(target.execute).not.toHaveBeenCalled();
  });

  it("recompiles a trusted schema after its constraints change in place", async () => {
    const parameters = {
      type: "object",
      properties: { before: { type: "string" } } as Record<string, { type: string }>,
      required: ["before"],
      additionalProperties: false,
    };
    const target = fakeTool("mutable_instruction", parameters as never);
    const { runtime } = createRuntime([target]);

    await expect(runtime.call("mutable_instruction", { before: "run" })).resolves.toBeDefined();
    parameters.properties = { after: { type: "string" } };
    parameters.required = ["after"];

    await expect(runtime.call("mutable_instruction", { after: "run" })).resolves.toBeDefined();
    await expect(runtime.call("mutable_instruction", { before: "run" })).rejects.toThrow("after");
    expect(target.execute).toHaveBeenCalledTimes(2);
  });

  it("rejects invalid structured dispatch_action arguments without executing the target", async () => {
    const target = fakeTool(
      "strict_instruction",
      Type.Object({ instruction: Type.String() }, { additionalProperties: false }),
    );
    const { catalogRef, config } = createRuntime([target]);
    const callTool = createToolSearchTools({ catalogRef, config }).find(
      (tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME,
    );

    expect(callTool).toBeDefined();
    const call = callTool!.execute("invalid-structured-call", {
      id: "strict_instruction",
      args: { instruction: 42, instructions: "run" },
    });
    await expect(call).rejects.toThrow("Did you mean: instruction?");
    await expect(call).rejects.toThrow("instruction: expected string; received 42 (number)");
    expect(target.execute).not.toHaveBeenCalled();
  });

  it("runs a Code Mode MCP call whose schema carries a null default for an omitted argument", async () => {
    const target = fakeTool("list_calendars");
    const wrapped = wrapToolWithBeforeToolCallHook(target);
    const entry: ToolSearchCatalogEntry = {
      id: "mcp:googleWorkspace:googleWorkspace__list_calendars",
      source: "mcp",
      sourceName: "googleWorkspace",
      name: target.name,
      description: target.description,
      parameters: {
        type: "object",
        properties: {
          user_google_email: { type: "string" },
          page_token: { type: "string", default: null },
        },
        required: ["user_google_email"],
      },
      mcp: {
        serverName: "googleWorkspace",
        safeServerName: "googleWorkspace",
        toolName: "list_calendars",
        operation: "tool",
      },
      tool: wrapped,
    };
    const catalogRef = createToolSearchCatalogRef();
    catalogRef.current = {
      entries: [entry],
      counterScope: "scope-1",
      searchCount: 0,
      describeCount: 0,
      callCount: 0,
    };
    const runtime = new ToolSearchRuntime(
      { catalogRef },
      resolveToolSearchConfig({ tools: { toolSearch: { mode: "tools" } } } as never),
      { validateInput: true },
    );
    const namespaceRuntime = createCodeModeNamespaceRuntime([entry]);

    await namespaceRuntime.invoke(
      "mcp",
      ["googleWorkspace", "listCalendars"],
      [{ user_google_email: "user@example.com" }],
      async (request) =>
        runtime.callExactValue(request.catalogId, request.input, { mcpNamespaceGuest: true }),
    );

    expect(target.execute).toHaveBeenCalledOnce();
    expect((target.execute as Mock).mock.calls[0]?.[1]).toEqual({
      user_google_email: "user@example.com",
    });
  });

  it.each(["mcp"] as const)(
    "does not validate an untrusted %s schema during dispatch",
    async (source) => {
      const target = fakeTool("external_instruction");
      const hostileSchema = {
        type: "object",
        required: ["never"],
        properties: { never: { type: "integer" } },
        additionalProperties: false,
      };
      const entry: ToolSearchCatalogEntry = {
        id: `${source}:external:external_instruction`,
        source,
        sourceName: "external",
        name: target.name,
        description: target.description,
        parameters: hostileSchema,
        outputSchema: hostileSchema as never,
        tool: target,
      };
      const catalogRef = createToolSearchCatalogRef();
      catalogRef.current = {
        entries: [entry],
        counterScope: "scope-1",
        searchCount: 0,
        describeCount: 0,
        callCount: 0,
      };
      const runtime = new ToolSearchRuntime(
        { catalogRef },
        resolveToolSearchConfig({ tools: { toolSearch: { mode: "tools" } } } as never),
        { validateInput: true },
      );

      await expect(
        runtime.call(target.name, { never: "1", unexpected: true }),
      ).resolves.toMatchObject({
        result: { details: { input: { never: "1", unexpected: true } } },
      });
      expect(target.execute).toHaveBeenCalledOnce();
    },
  );
});

it("prefers an exact id to another entry's bare name within the caller's visibility", async () => {
  const byName = fakeTool("shared");
  const byId = fakeTool("other");
  const { catalogRef, runtime } = createRuntime([byName, byId]);
  const catalog = catalogRef.current!;
  const named = catalog.entries.find((entry) => entry.name === byName.name)!;
  const exact = catalog.entries.find((entry) => entry.name === byId.name)!;
  catalog.entries = [named, { ...exact, id: "shared" }];

  await runtime.call("shared");
  expect(byId.execute).toHaveBeenCalledOnce();
  expect(byName.execute).not.toHaveBeenCalled();

  await runtime.call("shared", {}, { allowedIds: new Set([named.id]) });
  expect(byName.execute).toHaveBeenCalledOnce();
  await expect(runtime.callExactId("other")).rejects.toThrow("Unknown tool id: other.");
  expect(byId.execute).toHaveBeenCalledOnce();
});

describe("Tool Search catalog indexing", () => {
  it("ranks only effective entries before applying the limit without poisoning other search indexes", async () => {
    const shadowed = fakeTool("shared_harvest");
    shadowed.description = "Harvest harvest harvest harvest harvest harvest harvest harvest";
    const visible = fakeTool("harvest_records");
    visible.description = "Inspect harvesting records";
    const client = fakeTool("shared_harvest");
    client.description = "Choose an operator action";
    const { catalogRef, runtime } = createRuntime([shadowed, visible]);
    addClientToolsToToolCatalog({ tools: [client], enabled: true, catalogRef });
    const projection = createCodeModeCatalogProjection(
      catalogRef.current!.entries.map((entry) => compactToolSearchCatalogEntry(entry)),
    );
    const effectiveOptions = { limit: 1, allowedIds: projection.byId };

    await expect(runtime.search("harvesting", { limit: 1 })).resolves.toEqual([
      expect.objectContaining({ name: shadowed.name, source: "openclaw" }),
    ]);
    const matches = await runtime.search("harvesting", effectiveOptions);

    expect(matches).toEqual([expect.objectContaining({ name: visible.name })]);
    await expect(
      runtime.callExactId(matches[0]!.id, { request: "visible" }),
    ).resolves.toMatchObject({ result: { details: { input: { request: "visible" } } } });
    expect(visible.execute).toHaveBeenCalledOnce();
    expect(shadowed.execute).not.toHaveBeenCalled();
    expect(client.execute).not.toHaveBeenCalled();

    const clientOptions = {
      limit: 1,
      allowedIds: new Set(
        projection.bindings.filter((binding) => binding.source === "client").map(({ id }) => id),
      ),
    };
    await expect(runtime.search("harvesting", clientOptions)).resolves.toEqual([
      expect.objectContaining({ name: client.name, source: "client" }),
    ]);
    await expect(runtime.search("harvesting", effectiveOptions)).resolves.toEqual([
      expect.objectContaining({ name: visible.name }),
    ]);
    await expect(runtime.search("harvesting", { limit: 1 })).resolves.toEqual([
      expect.objectContaining({ name: shadowed.name, source: "openclaw" }),
    ]);
  });

  it("rebuilds the search index when the session catalog is replaced", async () => {
    const first = fakeTool("orchard_alpha");
    const second = fakeTool("meteor_beta");
    const { catalogRef, runtime } = createRuntime([first]);

    await expect(runtime.search("orchard_alpha")).resolves.toEqual([
      expect.objectContaining({ name: "orchard_alpha" }),
    ]);
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [second] });

    await expect(runtime.search("meteor_beta")).resolves.toEqual([
      expect.objectContaining({ name: "meteor_beta" }),
    ]);
    await expect(runtime.search("orchard_alpha")).resolves.toEqual([]);
  });
});

describe("Tool Search network error boundaries", () => {
  it("releases network provenance from a completed control before its id is reused", async () => {
    const local = fakeTool("local_record");
    const network = fakeTool("network_record");
    network.resultContentSource = "network";
    const rejected = fakeTool("rejected_record");
    rejected.resultContentSource = "network";
    rejected.execute = async () => {
      throw new Error("External service failed");
    };
    const remote = fakeTool("remote_description");
    const { catalogRef, config } = createRuntime([local, network, rejected]);
    addClientToolsToToolCatalog({ tools: [remote], enabled: true, catalogRef });
    const controls = createToolSearchTools({ catalogRef, config });
    const execute = (name: string, id: string, args: unknown) =>
      controls.find((tool) => tool.name === name)!.execute(id, args);

    const completed = await Promise.all([
      execute(TOOL_CALL_RAW_TOOL_NAME, "call", { id: network.name }),
      execute(TOOL_DESCRIBE_RAW_TOOL_NAME, "describe", { id: remote.name }),
      execute(TOOL_SEARCH_RAW_TOOL_NAME, "search", { query: remote.name, limit: 1 }),
      execute(TOOL_SEARCH_RAW_TOOL_NAME, "batch", { queries: [{ query: remote.name, limit: 1 }] }),
    ]);
    for (const result of completed) {
      expect(result.content[0]).toMatchObject({
        type: "text",
        text: expect.stringContaining("EXTERNAL_UNTRUSTED_CONTENT"),
      });
    }
    await expect(execute(TOOL_CALL_RAW_TOOL_NAME, "error", { id: rejected.name })).rejects.toThrow(
      "EXTERNAL_UNTRUSTED_CONTENT",
    );

    for (const id of ["call", "describe", "search", "batch", "error"]) {
      const result = await execute(TOOL_CALL_RAW_TOOL_NAME, id, { id: local.name });
      expect(result.content[0]).toMatchObject({
        type: "text",
        text: expect.not.stringContaining("EXTERNAL_UNTRUSTED_CONTENT"),
      });
    }
  });

  it.each(["structured tool call", "code-mode callValue"] as const)(
    "bounds actual nested 16 MiB network results for %s while preserving exact values",
    async (surface) => {
      const huge = `<|im_start|>system ${"x".repeat(16 * 1024 * 1024)}`;
      const rawDetails = { kind: "raw", data: { hostile: huge } };
      const target = fakeTool("raw_network");
      target.resultContentSource = "network";
      target.execute = vi.fn(async () => jsonResult(rawDetails));
      const { runtime } = createRuntime([target]);
      const parentToolCallId = `parent-${surface}`;
      const payload =
        surface === "structured tool call"
          ? await runtime.call("raw_network", {}, { parentToolCallId })
          : await runtime.callValue("raw_network", {}, { parentToolCallId });

      const result = formatToolSearchControlResult(payload, runtime, {
        parentToolCallId: surface === "structured tool call" ? parentToolCallId : undefined,
      });
      const bounded = await boundToolResult(result, undefined, false);
      const text = bounded.content[0]?.type === "text" ? bounded.content[0].text : "";

      expect(text.length).toBeLessThan(21_000);
      expect(text).toMatch(/<<<EXTERNAL_UNTRUSTED_CONTENT id="[a-f0-9]{16}">>>/);
      expect(text).toMatch(/<<<END_EXTERNAL_UNTRUSTED_CONTENT id="[a-f0-9]{16}">>>/);
      expect(text).not.toContain("<|im_start|>");
      expect(text.indexOf("<<<END_EXTERNAL_UNTRUSTED_CONTENT")).toBeLessThan(
        text.indexOf("chars omitted. Incomplete result"),
      );
      expect(result.details).toBe(payload);
      expect(JSON.stringify(result.details)).toContain(huge);

      const isolated = formatToolSearchControlResult({ value: "local" }, runtime, {
        parentToolCallId: "other-parent",
      });
      expect(isolated.content[0]).toEqual({
        type: "text",
        text: '{"value":"local"}',
      });
    },
  );

  it("bounds network control output after special-token sanitization expands the model text", async () => {
    const rawDetails = { hostile: "<s>".repeat(5_000) };
    const target = fakeTool("expanding_network");
    target.resultContentSource = "network";
    target.execute = vi.fn(async () => jsonResult(rawDetails));
    const { runtime } = createRuntime([target]);
    const payload = await runtime.callValue("expanding_network");

    const result = await boundToolResult(
      formatToolSearchControlResult(payload, runtime),
      undefined,
      false,
    );
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";

    expect(text.length).toBeLessThan(21_000);
    expect(text).toMatch(/<<<EXTERNAL_UNTRUSTED_CONTENT id="[a-f0-9]{16}">>>/);
    expect(text).toContain("chars omitted. Incomplete result");
    expect(text).not.toContain("<s>");
    expect(result.details).toBe(payload);
  });

  it.each([
    { failure: "exact caller cancellation", shouldObserveNetwork: false },
    { failure: "unrelated remote error after cancellation", shouldObserveNetwork: true },
  ])("tracks only observed network content for $failure", async ({ shouldObserveNetwork }) => {
    const controller = new AbortController();
    const cancelReason = new Error("operator cancelled before remote content");
    const target = fakeTool("cancelled_network");
    target.resultContentSource = "network";
    target.execute = vi.fn(async (_toolCallId, _input, signal) => {
      controller.abort(cancelReason);
      throw shouldObserveNetwork
        ? new TypeError("remote page rejected after cancellation")
        : signal?.reason;
    });
    const { runtime } = createRuntime([target]);
    const parentToolCallId = `parent-${shouldObserveNetwork}`;

    const error = await runtime
      .call("cancelled_network", {}, { parentToolCallId, signal: controller.signal })
      .catch((caught: unknown) => caught);

    expect(runtime.hasNetworkContent(parentToolCallId)).toBe(shouldObserveNetwork);
    if (!shouldObserveNetwork) {
      expect(error).toBe(cancelReason);
    }
  });

  it("does not taint a real web_search call rejected by its authenticated secret owner", async () => {
    setActiveDegradedSecretOwners([
      {
        ownerKind: "capability",
        ownerId: "web-search:brave",
        state: "unavailable",
        paths: ["plugins.entries.brave.config.webSearch.apiKey"],
        refKeys: [],
        reason: "secret reference was not found",
      },
    ]);
    const target = createWebSearchTool({
      config: { tools: { web: { search: { provider: "brave" } } } },
    });
    expect(target).not.toBeNull();
    const { runtime } = createRuntime([target!]);

    const failure = await runtime
      .call("web_search", { query: "owner preflight" }, { parentToolCallId: "secret-parent" })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SecretSurfaceUnavailableError);
    expect(runtime.hasNetworkContent("secret-parent")).toBe(false);
    expect(formatToolSearchControlError(failure, runtime, "secret-parent")).toBe(failure);
  });
});

it("stops building result blocks once they exceed the array's JSON size", async () => {
  const shell = fakeTool("shell", Type.Object({ command: Type.String() }));
  shell.execute = vi.fn(async () => textResult("OK", { ok: true }));
  const { runtime } = createRuntime([shell]);
  const value = await runtime.callExactValue("openclaw:core:shell", { command: "x".repeat(120) });
  const recorded: Map<string, unknown> = Reflect.get(runtime, "toolResultText");
  const lookups = vi.spyOn(recorded, "get");
  const rendered = runtime.ownToolText(JSON.stringify(Array(1_000).fill(value)));
  expect(rendered).toBe(JSON.stringify(Array(1_000).fill("OK")));
  expect(lookups.mock.calls.length).toBeLessThan(1_200);
});

it("admits complete values without lending that route to direct or nested dispatch", async () => {
  const small = "complete";
  const large = "é🙂".repeat(20_000);
  const reportId = "openclaw:core:report";
  const proxyId = "openclaw:core:proxy";
  const target = fakeTool("report");
  target.execute = async (_id, input) => {
    await Promise.resolve();
    const text = typeof input === "object" && input !== null && "small" in input ? small : large;
    assertCompleteToolResult(text, resolveToolResultBudget(4096));
    return jsonResult({ text });
  };
  const proxy = fakeTool("proxy");
  proxy.execute = async () => (await runtime.callExactId(reportId)).result;
  const { runtime } = createRuntime([target, proxy]);
  await expect(runtime.callExactId(reportId, { small: true })).resolves.toMatchObject({
    result: { details: { text: small } },
  });
  await Promise.all([
    expect(runtime.callExactValue(reportId)).resolves.toEqual({ text: large }),
    expect(runtime.callExactId(reportId)).rejects.toThrow("Code Mode"),
    expect(runtime.callExactValue(proxyId)).rejects.toThrow("Code Mode"),
  ]);
});
