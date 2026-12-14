// @vitest-environment node
import { expect, it } from "vitest";
import type { AgentActivityItem } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ChatItem } from "../../lib/chat/chat-types.ts";
import { readPreparedActivity } from "../../lib/chat/tool-call-grouping.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import {
  coalesceToolActivityMessages,
  retireCoalescedMessageSources,
} from "./chat-tool-activity-coalesce.ts";

type Fields = Record<string, unknown>;
function result(id: string) {
  return { type: "tool_result", id, name: "custom", text: JSON.stringify({ exitCode: 0, id }) };
}
const item = (message: Fields, key = "current"): ChatItem => ({ kind: "message", key, message });
function toolCall(id: string, args: Record<string, unknown> = {}) {
  return { type: "tool_call", id, name: "custom", arguments: args };
}
function assistant(content: unknown[], fields: Fields = {}) {
  return { role: "assistant", content, ...fields };
}
function invocation(id: string) {
  const call = assistant([toolCall(id)]);
  const output = { role: "toolResult", content: [result(id)] };
  return { call, output, items: () => [item(call, `call-${id}`), item(output, `result-${id}`)] };
}
const messages = (items: ChatItem[]) =>
  coalesceToolActivityMessages(items).flatMap((row) =>
    row.kind === "message" ? [row.message] : [],
  );
const sameReferences = (actual: unknown[], expected: unknown[]) =>
  actual.map((entry, index) => entry === expected[index]);

it("coalesces a new projected boundary's invocation without borrowing from the previous turn", () => {
  const previous = assistant([toolCall("call", { turn: "old" })]);
  const current = assistant([toolCall("call", { turn: "new" })], {
    __openclaw: { turnBoundary: true },
  });
  const rows = messages([
    item(previous, "previous"),
    item(current, "current"),
    item({ role: "toolResult", content: [result("call")] }, "result"),
  ]);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toBe(previous);
  expect(extractToolCardsCached(rows[1])[0]).toMatchObject({ callId: "call", completed: true });
});
it("invalidates replaced blocks and messages without rebuilding unrelated bundles", () => {
  const first = invocation("first");
  const second = invocation("second");
  const initial = messages([...first.items(), ...second.items()]);
  first.output.content = [{ ...first.output.content[0]!, text: '{"exitCode":1}' }];
  const replacedBlock = messages([...first.items(), ...second.items()]);
  expect(sameReferences(replacedBlock, initial)).toEqual([false, true]);
  const replacedMessage = messages([
    item({ ...first.call }, "call-first"),
    first.items()[1]!,
    ...second.items(),
  ]);
  expect(sameReferences(replacedMessage, replacedBlock)).toEqual([false, true]);
  expect(extractToolCardsCached(initial[0])[0]?.exitCode).toBe(0);
  expect(extractToolCardsCached(replacedBlock[0])[0]?.exitCode).toBe(1);
});
const activity = (status?: AgentActivityItem["status"]): AgentActivityItem => ({
  itemId: "tool:active",
  toolCallId: "active",
  name: "exec",
  kind: "tool",
  title: "Run checks",
  phase: status === "running" ? "start" : "end",
  ...(status ? { status } : { summary: "Outcome unknown" }),
});
const execution = (content: unknown[], fields: Fields = {}, key = "current") =>
  item({ role: "assistant", runId: "run", activity: [activity()], content, ...fields }, key);
const activeCall = { type: "toolCall", id: "active", name: "exec", arguments: {} };
const call = (status?: AgentActivityItem["status"], live = false) =>
  execution(
    [{ ...activeCall, arguments: { command: "pnpm check" } }],
    {
      activity: [{ ...activity(status), ...(!live && !status ? { unpairedCall: true } : {}) }],
      ...(live
        ? { __openclawToolStreamLive: true, __openclawToolStreamResultReceived: false }
        : {}),
    },
    live ? "live" : "history",
  );
const outcomes = (rows: ChatItem[]) => messages(rows).flatMap(readPreparedActivity);

it.each([false, true])("replaces history placeholders (live first: %s)", (liveFirst) => {
  const history = call();
  const live = call("running", true);
  expect(outcomes(liveFirst ? [live, history] : [history, live])).toEqual([activity("running")]);
  expect(outcomes([history])).toEqual([{ ...activity(), unpairedCall: true }]);
});
it.each([true, false])("retains durable outcomes over stale live (raw=%s)", (hasRawResult) => {
  const terminal = execution(
    hasRawResult ? [{ type: "text", text: "Command ended" }] : [activeCall],
    {
      role: hasRawResult ? "toolResult" : "assistant",
      ...(hasRawResult ? { toolCallId: "active", toolName: "exec" } : {}),
    },
    hasRawResult ? "result" : "current",
  );
  const live = call("running", true);
  const orders = hasRawResult
    ? [
        [call(), terminal, live],
        [live, call(), terminal],
      ]
    : [[terminal, live]];
  for (const rows of orders) {
    expect(outcomes(rows)).toEqual([activity()]);
  }
});

it.each(["text", "thinking"])("keeps %s apart from its calls and prepared activity", (type) => {
  const prose = (value: string) => ({ type, text: value, thinking: value });
  const content = [prose("Now."), activeCall, prose("Then."), toolCall("b")];
  const rows = messages([execution(content)]);
  const cards = rows.map(extractToolCardsCached);
  expect(cards.map((list) => list.map((card) => card.callId))).toEqual([[], ["active"], [], ["b"]]);
  expect(rows.flatMap(readPreparedActivity)).toEqual([activity()]);
});

it("keeps a persisted call after its narration when an earlier live echo is present", () => {
  const prose = { type: "text", text: "Inspecting the project." };
  const position = { source: "source", rawSeq: 5 };
  const persisted = execution([prose, activeCall], {
    __openclaw: { id: "same-assistant", runId: "run", transcriptPosition: position },
  });
  const rows = messages([call("completed", true), persisted]);
  expect(rows.map((row) => extractToolCardsCached(row).map((card) => card.callId))).toEqual([
    [],
    ["active"],
  ]);
});

it("reads a batch's prepared items once and keeps each call's ordered activity", () => {
  const ids = Array.from({ length: 16 }, (_, i) => `call-${i}`);
  let reads = 0;
  const prepared = ids.map((id) => ({ ...activity(), itemId: id, toolCallId: id }));
  const tracked = new Proxy(prepared, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) {
        reads++;
      }
      return Reflect.get(target, key, receiver);
    },
  });
  const batch = assistant(
    ids.map((id) => toolCall(id)),
    { activity: tracked },
  );
  const results = ids.map((id) => item({ role: "toolResult", content: [result(id)] }, id));
  const rows = messages([item(batch), ...results]);
  expect(rows).toHaveLength(1);
  expect(rows.flatMap(readPreparedActivity)).toEqual(prepared);
  expect(reads).toBe(ids.length);
  expect(extractToolCardsCached(batch).map((card) => card.activity)).toEqual(prepared);
});

it("keeps hidden siblings and clears only the call with an unmatched prepared result", () => {
  const first = { ...activity(), hideFromChannelProgress: true };
  const second = { ...activity(), itemId: "second" };
  const suppressed = { ...activity(), itemId: "suppressed", suppressChannelProgress: true };
  const fallback = { ...activity(), toolCallId: undefined, itemId: "b" };
  const batch = assistant([activeCall, toolCall("b")], {
    activity: [first, suppressed, second, fallback, null],
  });
  const output = { role: "toolResult", content: [result("b")] };
  expect(outcomes([item(batch), item(output, "result")])).toEqual([first, second, fallback]);
  for (const projection of [[], [first]]) {
    expect(outcomes([item(batch), item({ ...output, activity: projection }, "result")])).toEqual([
      first,
      second,
    ]);
  }
});

it("retires memo dependencies without changing a peer's published bundles", () => {
  const first = invocation("retired");
  const second = invocation("retained");
  const initial = messages([...first.items(), ...second.items()]);
  retireCoalescedMessageSources([first.output]);
  expect(extractToolCardsCached(initial[0])[0]).toMatchObject({
    callId: "retired",
    completed: true,
  });
  expect(extractToolCardsCached(initial[1])[0]).toMatchObject({
    callId: "retained",
    completed: true,
  });
  const rebuilt = messages([...first.items(), ...second.items()]);
  expect(sameReferences(rebuilt, initial)).toEqual([false, true]);
  expect(extractToolCardsCached(rebuilt[0])[0]).toMatchObject({
    callId: "retired",
    completed: true,
  });
});

it("keeps prose memo identity through reassembly until its canonical source retires", () => {
  const text = { type: "text", text: "Retained commentary" };
  const source = assistant([text, toolCall("prose-call")]);
  const output = { role: "toolResult", content: [result("prose-call")] };
  const sibling = invocation("sibling");
  const items = () => [
    item(source, "prose-owner"),
    item(output, "prose-result"),
    ...sibling.items(),
  ];
  const prose = (rows: unknown[]) =>
    rows.find((message) => (message as { content?: unknown[] }).content?.includes(text));
  const initial = prose(messages(items()));
  expect(initial).toBeDefined();
  const published = JSON.stringify(initial);

  // Change a sibling to bypass the full-turn cache without changing this source.
  sibling.output.content = [{ ...result("sibling"), text: "updated sibling" }];
  expect(prose(messages(items()))).toBe(initial);
  retireCoalescedMessageSources([sibling.output]);
  expect(prose(messages(items()))).toBe(initial);

  const retired = retireCoalescedMessageSources([source]);
  expect(retired).toContain(initial);
  expect(prose(messages(items()))).not.toBe(initial);
  expect(JSON.stringify(initial)).toBe(published);
});
