import { afterEach, expect, it } from "vitest";
import {
  captureAgent,
  makeCall,
  toolResultMessages,
} from "../../packages/agent-core/src/agent-loop.test-support.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { addTestHook } from "../plugins/hooks.test-fixtures.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import type { PluginHookBeforeToolCallEvent } from "../plugins/types.js";
import { toToolDefinitions } from "./agent-tool-definition-adapter.js";
import { resetAdjustedParamsByToolCallIdForTests } from "./agent-tools.before-tool-call.state.js";
import { createLazyExecTool } from "./lazy-exec-tool.js";
import { wrapToolDefinition } from "./sessions/tools/tool-definition-wrapper.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import type { AnyAgentTool } from "./tools/common.js";

const captured = { type: "text" as const, text: "captured" };
const input = { command: "fixture-operation", title: "Inspect fixture" };

afterEach(() => {
  resetGlobalHookRunner();
  resetAdjustedParamsByToolCallIdForTests();
});

async function captureCalls(
  source: AnyAgentTool,
  inputs: Record<string, unknown>[],
  options?: Parameters<typeof captureAgent>[1],
) {
  const payloads: unknown[] = [];
  // Replace the effect on this fresh instance before adaptation; keep the factory's identity.
  source.execute = async (_id, args) => {
    payloads.push(args);
    return { content: [captured], details: {} };
  };
  const tools = toToolDefinitions([source]).map((definition) => wrapToolDefinition(definition));
  const { agent, events } = captureAgent(tools, options, [
    ...inputs.map((args, i) => [{ ...makeCall(source.name, `call-${i + 1}`), arguments: args }]),
    [{ type: "text", text: "done" }],
  ]);
  await agent.prompt("start");
  return {
    payloads,
    starts: events.flatMap((event) => (event.type === "tool_execution_start" ? [event.args] : [])),
    results: toolResultMessages(events),
    final: agent.state.messages.at(-1),
  };
}

it.each(["title", "description"])(
  "keeps the embedded shell repeat note and stop when only the input %s changes",
  async (field) => {
    // `description` is an accepted extra input, not an advertised exec parameter.
    const original = { ...input, [field]: "Inspect fixture" };
    const revised = { ...input, [field]: "Inspect local fixture" };
    const inputs = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? original : revised));
    const { payloads, starts, results, final } = await captureCalls(createLazyExecTool(), inputs);

    expect(payloads).toEqual(inputs.slice(0, 19));
    expect(starts).toEqual(inputs);
    expect(results.map((result) => result.isError)).toEqual([
      ...Array<boolean>(19).fill(false),
      true,
    ]);
    expect(results.slice(0, 19).map((result) => result.content)).toEqual(
      inputs
        .slice(0, 19)
        .map((_, i) =>
          i === 2
            ? [captured, { type: "text", text: expect.stringContaining("same arguments 3 times") }]
            : [captured],
        ),
    );
    expect(results.at(-1)).toMatchObject({
      toolCallId: "call-20",
      details: { status: "blocked", deniedReason: "tool_repeat_limit", count: 20 },
    });
    expect(final).toMatchObject({
      role: "assistant",
      stopReason: "error",
      errorCode: "tool_repeat_limit",
    });
  },
);

it.each([
  ["missing command", {}],
  ["unavailable host", { command: "fixture-operation", host: "sandbox" }],
] as const)("keeps rejected calls exact under the instance schema: %s", async (_case, args) => {
  const { payloads, results } = await captureCalls(createLazyExecTool({ host: "gateway" }), [
    { ...args, title: "First" },
    { ...args, title: "Second" },
    { ...args, title: "First" },
  ]);
  expect(payloads).toEqual([]);
  expect(results).toHaveLength(3);
  for (const result of results) {
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining("Validation failed") }],
    });
    expect(result.content).toHaveLength(1);
  }
});

it("leaves differently labeled operations to a custom loop callback", async () => {
  const revised = { ...input, title: "Hold for review" };
  const inputs = [...Array.from({ length: 19 }, () => ({ ...input })), revised];
  const seen: unknown[] = [];
  const { payloads, results } = await captureCalls(createLazyExecTool(), inputs, {
    beforeToolCall: async ({ args, toolCall }) => {
      seen.push(args);
      return toolCall.arguments.title === revised.title
        ? { block: true, reason: "held by fixture policy" }
        : undefined;
    },
  });
  expect(seen).toEqual(inputs);
  expect(payloads).toEqual(inputs.slice(0, 19));
  expect(results.at(-1)).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringContaining("held by fixture policy") }],
  });
});

it.each([
  { timeoutSeconds: 2 },
  { ask: "always" },
  { command: "another-fixture" },
  { other: "present" },
])("keeps a changed shell argument %o significant", async (changes) => {
  const inputs = [input, input, { ...input, ...changes }];
  const { payloads, results } = await captureCalls(createLazyExecTool(), inputs);
  expect(payloads).toEqual(inputs);
  expect(results.map((result) => result.content)).toEqual(inputs.map(() => [captured]));
});

it("still counts shell calls when a hook only matches another tool", async () => {
  const registry = createEmptyPluginRegistry();
  addTestHook({
    registry,
    pluginId: "fixture",
    hookName: "before_tool_call",
    matcher: ["read"],
    handler: () => {
      throw new Error("unrelated hook ran");
    },
  });
  initializeGlobalHookRunner(registry);
  const { results } = await captureCalls(createLazyExecTool(), [
    input,
    input,
    { ...input, title: "Revised fixture" },
  ]);
  expect(results[2]?.content).toEqual([
    captured,
    { type: "text", text: expect.stringContaining("same arguments 3 times") },
  ]);
});

it("keeps exact repeat comparison when a registered hook selects the timeout by title", async () => {
  const revised = { ...input, title: "Inspect extended fixture" };
  const seen: unknown[] = [];
  const registry = createEmptyPluginRegistry();
  addTestHook({
    registry,
    pluginId: "fixture-timeout",
    hookName: "before_tool_call",
    handler: ({ params }: PluginHookBeforeToolCallEvent) => {
      seen.push(params);
      return { params: { ...params, timeoutSeconds: params.title === revised.title ? 5 : 1 } };
    },
  });
  initializeGlobalHookRunner(registry);
  const inputs = [input, input, revised, revised, revised];
  const { payloads, results } = await captureCalls(createLazyExecTool(), inputs);

  expect(seen).toEqual(inputs);
  expect(payloads[1]).toEqual({ ...input, timeoutSeconds: 1 });
  expect(payloads[2]).toEqual({ ...revised, timeoutSeconds: 5 });
  expect(results[2]?.content).toEqual([captured]);
  expect(results[4]?.content).toEqual([
    captured,
    { type: "text", text: expect.stringContaining("same arguments 3 times") },
  ]);
});

it.each(["lookup", "exec"])(
  "keeps title and description significant for a custom %s",
  async (name) => {
    const original = { title: "First record", description: "First detail" };
    const retitled = { ...original, title: "Second record" };
    const inputs = [
      original,
      original,
      retitled,
      retitled,
      { ...retitled, description: "Second detail" },
    ];
    const { payloads, results } = await captureCalls(createStubTool(name), inputs);
    expect(payloads).toEqual(inputs);
    expect(results.map((result) => result.content)).toEqual(inputs.map(() => [captured]));
  },
);
