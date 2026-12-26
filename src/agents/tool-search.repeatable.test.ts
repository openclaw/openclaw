import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import {
  captureAgent,
  makeCall,
  toolResultMessages,
} from "../../packages/agent-core/src/agent-loop.test-support.js";
import { getInternalToolRepeatArguments } from "../../packages/agent-core/src/internal-hooks.js";
import {
  TOOL_REPEAT_LIMIT_CODE,
  TOOL_REPEAT_STOP_AT,
} from "../../packages/agent-core/src/tool-repeat-guard.js";
import { createLazyExecTool } from "./lazy-exec-tool.js";
import { createReadTool } from "./sessions/tools/read.js";
import type { ToolSearchCatalogRef } from "./tool-search-types.js";
import {
  applyToolSchemaDirectoryCatalog,
  applyToolSearchCatalog,
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
} from "./tool-search.js";
import { createAgentsWaitTool } from "./tools/agents-wait-tool.js";
import type { AnyAgentTool } from "./tools/common.js";
import { createSessionsSpawnTool } from "./tools/sessions-spawn-tool.js";
import { createSubagentsTool } from "./tools/subagents-tool.js";

const refs: ToolSearchCatalogRef[] = [];
afterEach(() => {
  refs.splice(0).forEach((catalogRef) => clearToolSearchCatalog({ catalogRef }));
});

const answer = [{ type: "text" as const, text: "done" }];
const turns = (count: number, name: string, args: Record<string, unknown>) =>
  Array.from({ length: count }, (_, index) => [
    { ...makeCall(name, `${name}-${index}`), arguments: args },
  ]);

const familyFactories: Record<string, () => AnyAgentTool> = {
  agents_wait: () => createAgentsWaitTool({}),
  sessions_spawn: () => createSessionsSpawnTool({ config: {} }),
  subagents: () => createSubagentsTool(),
};
const delegationFamily = Object.keys(familyFactories);

function surface(
  mode: "tools" | "directory",
  executed: string[] = [],
  members: readonly string[] = Object.keys(familyFactories),
  include?: Array<{ name: string }>,
  directToolNames?: string[],
) {
  const catalogRef = createToolSearchCatalogRef();
  refs.push(catalogRef);
  const ctx = {
    config: { tools: { toolSearch: { mode, ...(include ? { include } : {}) } } },
    catalogRef,
  };
  const record = (name: string) => async () => {
    executed.push(name);
    return { content: [{ type: "text" as const, text: `${name} ok` }], details: {} };
  };
  const lookup: AnyAgentTool = {
    name: "lookup",
    label: "Lookup",
    description: "Look up one record.",
    parameters: Type.Object({}),
    execute: record("lookup"),
  };
  const { tools } = (mode === "tools" ? applyToolSearchCatalog : applyToolSchemaDirectoryCatalog)({
    ...ctx,
    directToolNames,
    tools: [
      ...createToolSearchTools(ctx),
      createReadTool("/tmp/repeatable"),
      ...members.flatMap((name) => {
        const create = familyFactories[name];
        return create ? [{ ...create(), execute: record(name) }] : [];
      }),
      lookup,
    ],
  });
  return { tools, sent: tools.map((tool) => tool.name) };
}

it.each(["tools", "directory"] as const)(
  "%s: defers polling tools with their whole delegation family",
  (mode) => {
    const { sent } = surface(mode);
    for (const name of ["sessions_spawn", "subagents", "agents_wait", "lookup"]) {
      expect(sent).not.toContain(name);
    }
  },
);

it.each(["tools", "directory"] as const)(
  "%s: the delegation family always has one visibility",
  (mode) => {
    const subsets = Array.from({ length: 2 ** delegationFamily.length - 1 }, (_, index) =>
      delegationFamily.filter((_name, bit) => ((index + 1) >> bit) & 1),
    );
    for (const include of [undefined, ...delegationFamily.map((name) => [{ name }])]) {
      for (const members of subsets) {
        const sent = surface(mode, [], members, include).sent.filter((name) =>
          members.includes(name),
        );
        expect([0, members.length]).toContain(sent.length);
      }
    }
  },
);

it.each([
  ["agents_wait", "agents_wait", { ids: ["child-1"], timeoutSeconds: 30 }, undefined],
  ["agents_wait", "openclaw:core:agents_wait", { ids: ["child-1"], timeoutSeconds: 30 }, undefined],
  ["subagents", "subagents", { action: "list" }, undefined],
  ["subagents", "subagents", { action: "list" }, ["subagents"]],
] as const)(
  "lets 25 identical %s polls through dispatch_action (id %s, direct %s) run with no note and no stop",
  async (name, id, args, direct) => {
    const executed: string[] = [];
    const { tools } = surface("tools", executed, undefined, undefined, direct && [...direct]);
    const { agent } = captureAgent(tools, {}, [
      ...turns(25, "dispatch_action", { id, args }),
      answer,
    ]);

    await agent.prompt("start");

    expect(executed).toEqual(Array.from({ length: 25 }, () => name));
    expect(JSON.stringify(agent.state.messages)).not.toContain("[System note:");
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
  },
);

it("still stops a polling tool's non-polling action repeated through dispatch_action", async () => {
  const executed: string[] = [];
  const { agent } = captureAgent(surface("tools", executed).tools, {}, [
    ...turns(TOOL_REPEAT_STOP_AT, "dispatch_action", {
      id: "subagents",
      args: { action: "cancel", runId: "child-1" },
    }),
    answer,
  ]);

  await agent.prompt("start");

  expect(executed).toEqual(Array.from({ length: TOOL_REPEAT_STOP_AT - 1 }, () => "subagents"));
  expect(agent.state.messages.at(-1)).toMatchObject({ errorCode: TOOL_REPEAT_LIMIT_CODE });
});

it("still stops a non-repeatable target repeated through dispatch_action at the twentieth call", async () => {
  const executed: string[] = [];
  const { agent } = captureAgent(surface("tools", executed).tools, {}, [
    ...turns(TOOL_REPEAT_STOP_AT, "dispatch_action", { id: "lookup", args: {} }),
    answer,
  ]);

  await agent.prompt("start");

  expect(executed).toEqual(Array.from({ length: TOOL_REPEAT_STOP_AT - 1 }, () => "lookup"));
  expect(agent.state.messages.at(-1)).toMatchObject({
    role: "assistant",
    stopReason: "error",
    errorCode: TOOL_REPEAT_LIMIT_CODE,
  });
});

const captured = { type: "text" as const, text: "captured" };
const thirdCallNote = { type: "text", text: expect.stringContaining("same arguments 3 times") };

function inertExecCatalog() {
  const payloads: unknown[] = [];
  const exec = createLazyExecTool();
  // Preserve the factory identity, but replace the effect before the catalog ever sees it.
  exec.execute = async (_id, args) => {
    payloads.push(args);
    return { content: [captured], details: {} };
  };
  const catalogRef = createToolSearchCatalogRef();
  refs.push(catalogRef);
  const ctx = { config: { tools: { toolSearch: { mode: "tools" as const } } }, catalogRef };
  const { tools } = applyToolSearchCatalog({
    ...ctx,
    tools: [...createToolSearchTools(ctx), exec],
  });
  return { tools, payloads, catalogRef };
}

async function captureDispatchedExec(
  calls: Array<{ args: { command: string; description?: string }; description?: string }>,
) {
  const { tools, payloads } = inertExecCatalog();
  const { agent, events } = captureAgent(tools, {}, [
    ...calls.map((call, i) => [
      {
        ...makeCall("dispatch_action", `dispatch-${i + 1}`),
        arguments: { id: "openclaw:core:exec", ...call },
      },
    ]),
    answer,
  ]);
  await agent.prompt("start");
  return { payloads, results: toolResultMessages(events), final: agent.state.messages.at(-1) };
}

it.each([
  ["toolId", "args"],
  ["name", "input"],
] as const)(
  "accepts %s and %s in direct calls but keeps rejected model calls exact",
  async (selector, field) => {
    const { tools, payloads } = inertExecCatalog();
    const dispatch = tools.find((tool) => tool.name === "dispatch_action")!;
    const project = getInternalToolRepeatArguments(dispatch)!;
    const operation = { command: "fixture-operation" };
    const nested = { ...operation, description: "Target label" };
    const call = { [selector]: " exec ", [field]: nested, description: "Outer label" };
    expect(project(call)).toBe(call);
    await dispatch.execute("direct", call);
    expect(payloads).toEqual([nested]);

    // The direct reader accepts aliases; the model-facing dispatcher still requires id.
    const { agent, events } = captureAgent(tools, {}, [
      ...Array.from({ length: 20 }, (_, i) => [
        {
          ...makeCall(dispatch.name, `alias-${i}`),
          arguments: { ...call, [field]: { ...nested, description: `Label ${i % 2}` } },
        },
      ]),
      answer,
    ]);
    await agent.prompt("start");
    const results = toolResultMessages(events);
    expect(results).toHaveLength(20);
    for (const result of results) {
      expect(result).toMatchObject({
        isError: true,
        content: [
          {
            type: "text",
            text: expect.stringContaining('Validation failed for tool "dispatch_action"'),
          },
        ],
      });
      expect(result.content).toHaveLength(1);
    }
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
    expect(payloads).toHaveLength(1);
  },
);

it.each(["ambiguous", "exact-only", "missing"] as const)(
  "uses the dispatch target for repeat comparison when the bare name becomes %s",
  async (state) => {
    const { tools, payloads, catalogRef } = inertExecCatalog();
    const dispatch = tools.find((tool) => tool.name === "dispatch_action")!;
    const project = getInternalToolRepeatArguments(dispatch)!;
    const catalog = catalogRef.current!;
    const exec = catalog.entries.find((entry) => entry.name === "exec")!;
    const nested = { command: "fixture-operation", description: "Target label" };
    const bare = { id: exec.name, args: nested };
    const projected = { command: nested.command };
    expect(project(bare)).toEqual({ ...bare, args: projected });

    // A live catalog can gain a client sibling, retain only an exact-id entry, or lose it.
    catalog.entries =
      state === "missing"
        ? []
        : state === "exact-only"
          ? [{ ...exec, requiresExactId: true }]
          : [exec, { ...exec, id: "client:exec", source: "client" }];
    expect(project(bare)).toBe(bare);
    await expect(dispatch.execute("bare", bare)).rejects.toThrow(
      state === "missing"
        ? "Unknown tool id: exec."
        : "Ambiguous tool name: exec; use an exact tool id.",
    );
    expect(payloads).toEqual([]);
    if (state !== "missing") {
      const exact = { ...bare, id: exec.id };
      expect(project(exact)).toEqual({ ...exact, args: projected });
      await dispatch.execute("exact", exact);
      expect(payloads).toEqual([nested]);
    }
  },
);

it("keeps malformed selectors and nonstandard alias wrappers unchanged for repeat comparison", () => {
  const dispatch = inertExecCatalog().tools.find((tool) => tool.name === "dispatch_action")!;
  const project = getInternalToolRepeatArguments(dispatch)!;
  const args = { command: "fixture-operation", description: "Target label" };
  for (const call of [
    { id: "exec", args: { description: "No command" } },
    { id: "exec", args: { command: 42 } },
    { id: "exec", args, "args.timeoutSeconds": 1 },
    { id: " ", toolId: "exec", args },
    { id: null, toolId: "exec", args },
    { toolId: null, name: "exec", args },
    { args: { toolId: "exec", args } },
    { toolId: "exec", ...args },
    { toolId: "exec", args, "args.timeoutSeconds": 1 },
  ]) {
    expect(project(call)).toBe(call);
  }
});

it("counts the same dispatched shell operation when only its nested description changes", async () => {
  const calls = Array.from({ length: 20 }, (_, i) => ({
    args: { command: "fixture-operation", description: i % 2 ? "Second label" : "First label" },
  }));
  const { payloads, results, final } = await captureDispatchedExec(calls);

  expect(payloads).toEqual(calls.slice(0, 19).map(({ args }) => args));
  expect(results[2]).toMatchObject({
    toolCallId: "dispatch-3",
    isError: false,
    content: [captured, thirdCallNote],
  });
  expect(results.at(-1)).toMatchObject({
    toolCallId: "dispatch-20",
    isError: true,
    details: { status: "blocked", deniedReason: TOOL_REPEAT_LIMIT_CODE, count: 20 },
  });
  expect(final).toMatchObject({
    role: "assistant",
    stopReason: "error",
    errorCode: TOOL_REPEAT_LIMIT_CODE,
  });
});

it("keeps the dispatcher's outer description distinct from the shell's nested description", async () => {
  const args = { command: "fixture-operation", description: "Unchanged target label" };
  const calls = ["First", "First", "Second", "Second", "Second"].map((description) => ({
    args,
    description,
  }));
  const { payloads, results } = await captureDispatchedExec(calls);

  expect(payloads).toEqual(calls.map(() => args));
  expect(results.map((result) => result.content)).toEqual([
    [captured],
    [captured],
    [captured],
    [captured],
    [captured, thirdCallNote],
  ]);
});
