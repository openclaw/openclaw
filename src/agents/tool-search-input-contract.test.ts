import { afterEach, expect, it, vi } from "vitest";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import type { PluginHookBeforeToolCallEvent } from "../plugins/hook-tool-context.types.js";
import { addTestHook, createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import { markAgentToolExecutionUnavailable } from "./agent-tool-availability.js";
import { runBeforeToolCallHook } from "./agent-tools.before-tool-call.js";
import { finalizeAgentTools } from "./agent-tools.finalize.js";
import { mcpTool } from "./code-mode.test-support.js";
import {
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
  TOOL_CALL_RAW_TOOL_NAME,
  TOOL_DESCRIBE_RAW_TOOL_NAME,
} from "./tool-search.js";

afterEach(resetGlobalHookRunner);

const name = "notes__lookup";
const id = "mcp:notes:" + name;
const schema = {
  type: "object",
  required: ["query"],
  properties: {
    query: { type: "string", description: "omitted", enum: ["example"], default: "example" },
    limit: { type: "integer", minimum: 1 },
    weight: { type: "number" },
    details: { type: "boolean" },
    tags: { type: "array", items: { type: "string", examples: ["omitted"] } },
    counts: { type: "array", items: { type: "integer" } },
    filters: { type: "object", properties: { nested: { type: "string" } } },
    option: { type: ["string", "null"] },
  },
};

function setup(options: { enabled?: boolean; toolExecutionAllow?: string[] } = {}) {
  const target = mcpTool({ name, serverName: "notes", toolName: "lookup", parameters: schema });
  target.parameters = {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  };
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({
    catalogRef,
    tools: [target],
    hookContext: { sessionId: "dispatch" },
  });
  const hook = vi.fn((_event: PluginHookBeforeToolCallEvent) => undefined);
  const registry = createMockPluginRegistry([]);
  addTestHook({ registry, pluginId: "test-plugin", hookName: "before_tool_call", handler: hook });
  initializeGlobalHookRunner(registry);
  const controls = finalizeAgentTools({
    tools: createToolSearchTools({
      catalogRef,
      config: { tools: { toolSearch: { enabled: options.enabled ?? true, mode: "tools" } } },
      toolExecutionAllow: options.toolExecutionAllow,
    }),
    hookContext: { sessionId: "dispatch" },
  });
  const dispatch = controls.find((tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME)!;
  const observe = async (selector = id, sourceTool = dispatch) => {
    hook.mockClear();
    await runBeforeToolCallHook({
      toolName: sourceTool.name,
      sourceTool,
      params: { id: selector, args: {} },
    });
    expect(hook).toHaveBeenCalledOnce();
    return hook.mock.calls[0]![0];
  };
  return {
    dispatch,
    target,
    catalogRef,
    hook,
    observe,
    describe: controls.find((tool) => tool.name === TOOL_DESCRIBE_RAW_TOOL_NAME)!,
    entry: catalogRef.current!.entries[0]!,
  };
}

it("reports only the current MCP field types and required names without bypassing validation", async () => {
  const { dispatch, target, hook } = setup();
  await expect(dispatch.execute("invalid", { id, args: { query: 42 } })).rejects.toThrow(
    "Invalid arguments for tool",
  );
  expect(hook.mock.calls[0]?.[0].toolInputContract).toStrictEqual({
    id,
    required: ["query"],
    fields: {
      query: "string",
      limit: "integer",
      weight: "number",
      details: "boolean",
      tags: "string[]",
      counts: "array",
      filters: "object",
      option: "unknown",
    },
  });
  expect(target.execute).not.toHaveBeenCalled();
});

it("requires the built-in dispatcher and one exact current ID", async () => {
  const { catalogRef, describe, dispatch, entry, observe } = setup();
  expect(await observe(id, describe)).not.toHaveProperty("toolInputContract");
  expect(await observe(id, { ...dispatch })).not.toHaveProperty("toolInputContract");
  expect(await observe(name)).not.toHaveProperty("toolInputContract");
  expect(await observe(id + " ")).not.toHaveProperty("toolInputContract");
  catalogRef.current!.entries.push({ ...entry });
  expect(await observe()).not.toHaveProperty("toolInputContract");
  registerHeadlessToolSearchCatalog({ catalogRef, tools: [] });
  expect(await observe()).not.toHaveProperty("toolInputContract");
  clearToolSearchCatalog({ catalogRef });
  expect(await observe()).not.toHaveProperty("toolInputContract");
});

it.each([{ enabled: false }, { toolExecutionAllow: [] }])(
  "omits input metadata when search or execution is disabled %j",
  async (options) => {
    expect(await setup(options).observe()).not.toHaveProperty("toolInputContract");
  },
);

it("omits input metadata for direct-only or unavailable entries", async () => {
  const { catalogRef, entry, observe } = setup();
  catalogRef.directOnlyToolNames = new Set([name]);
  expect(await observe()).not.toHaveProperty("toolInputContract");
  catalogRef.directOnlyToolNames = undefined;
  markAgentToolExecutionUnavailable(entry.tool);
  expect(await observe()).not.toHaveProperty("toolInputContract");
});

it("withholds partial contracts for unavailable, complex, oversized or malformed schemas", async () => {
  const { entry, observe } = setup();
  const properties = Object.fromEntries(Array.from({ length: 65 }, (_, i) => ["p" + i, {}]));
  for (const unsupported of [
    null,
    { ...schema, oneOf: [{}] },
    { ...schema, required: ["missing"] },
    { type: "object", properties: { "bad-name": {} } },
    { type: "object", properties },
  ]) {
    entry.listedMcpInputSchema = unsupported;
    expect(await observe()).not.toHaveProperty("toolInputContract");
  }
});

it("binds a structural MCP alias to one available target without executing it", async () => {
  const { entry, target, catalogRef, observe, describe } = setup();
  for (const alias of ["mcp:notes:lookup", "mcp:notes__lookup"]) {
    expect((await observe(alias)).toolInputContract).toMatchObject({ id, requestedId: alias });
    expect((await observe(alias, describe)).toolDescriptionLookup).toEqual({
      id: alias,
      status: "unknown",
      candidateId: id,
    });
  }
  for (const alias of [
    "mcp:other:lookup",
    "mcp:notes:lookup ",
    "mcp:notes:look",
    "mcp:notes:notes_lookup",
  ]) {
    expect(await observe(alias)).not.toHaveProperty("toolInputContract");
  }
  const short = "mcp:notes:lookup";
  catalogRef.current!.entries.push({ ...entry, id: short });
  expect(await observe(short)).not.toHaveProperty("toolInputContract");
  catalogRef.current!.entries.pop();
  catalogRef.directOnlyToolNames = new Set([short]);
  expect(await observe(short)).not.toHaveProperty("toolInputContract");
  catalogRef.directOnlyToolNames = undefined;
  catalogRef.current!.entries.push({ ...entry });
  expect(await observe(short)).not.toHaveProperty("toolInputContract");
  expect(target.execute).not.toHaveBeenCalled();
});

it("withholds abbreviated IDs when projected names collide with advertised operations", async () => {
  const { entry, catalogRef, observe, describe, target } = setup();
  const projected = { ...entry, name: name + "-2", id: id + "-2" };
  const actual = {
    ...entry,
    name: name + "-2-2",
    id: id + "-2-2",
    mcp: { ...entry.mcp!, toolName: "lookup-2" },
  };
  catalogRef.current!.entries.splice(0, 1, projected, actual);
  for (const alias of ["mcp:notes:lookup-2", "mcp:notes__lookup-2"]) {
    expect(await observe(alias)).not.toHaveProperty("toolInputContract");
    expect((await observe(alias, describe)).toolDescriptionLookup).not.toHaveProperty(
      "candidateId",
    );
  }
  expect((await observe(projected.id)).toolInputContract?.id).toBe(projected.id);
  expect(target.execute).not.toHaveBeenCalled();
});

it("reports positional arrays conservatively even when trailing items are strings", async () => {
  const { entry, observe } = setup();
  entry.listedMcpInputSchema = {
    type: "object",
    properties: {
      values: { type: "array", prefixItems: [{ type: "integer" }], items: { type: "string" } },
    },
  };
  expect((await observe()).toolInputContract?.fields.values).toBe("array");
});
