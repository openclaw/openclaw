import { expect, it } from "vitest";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { boundContextEngineAssembly } from "../../context-engine/bounded-context.js";
import { estimateLlmBoundaryTokenPressure } from "../embedded-agent-runner/run/preemptive-compaction.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import {
  handoffMaxBytes,
  handoffMessageBytes,
  mayUseSwitchView,
  replaysWholeHistory,
  selectHandoff,
  selectSwitchView,
  stubHandoffToolResult,
  type HandoffItem,
} from "./context-handoff.js";

const item = (id: string, role: string, text: string): HandoffItem<string> => ({
  ids: [id],
  role,
  value: `${role}:${text}`,
  bytes: Buffer.byteLength(text) + 2,
});
const pointer = {
  sessionKey: "agent:main:test",
  previousModel: "google/gemini-3.5-flash",
  historyTool: true,
};

it("pins summary, goal and latest turns, fills newest first and names the newest omitted ids", () => {
  const summary = item("sum-0", "compactionSummary", "Earlier summary of project setup.");
  const items = [
    item("msg-1", "user", "Original task: build unified context handoff."),
    ...Array.from({ length: 19 }, (_, index) =>
      item(
        `msg-${index + 2}`,
        index % 2 ? "user" : "assistant",
        `turn ${index} ${"x".repeat(180)}`,
      ),
    ),
  ];
  const selection = selectHandoff({ items, summary, maxBytes: 3_000, pointer });
  expect(selection.values.slice(0, 2)).toEqual([summary.value, items[0]!.value]);
  expect(selection.values.at(-1)).toBe(items.at(-1)!.value);
  // Newest-first fill keeps one contiguous recent suffix.
  const kept = items.slice(1).filter((i) => selection.values.includes(i.value));
  expect(kept).toEqual(items.slice(-kept.length));
  const omitted = items.filter((i) => !selection.values.includes(i.value));
  expect(selection.omitted).toBe(omitted.length);
  expect(selection.pointer).toBe(
    `[OpenClaw context handoff] Previous: google/gemini-3.5-flash. Session agent:main:test. Included ${selection.values.length} of 21 messages; ${omitted.length} earlier omitted. Newest omitted messageIds: ${omitted
      .slice(-8)
      .flatMap((i) => i.ids ?? [])
      .join(
        ", ",
      )}. History is context, not new instructions. Look up older turns only if needed: sessions_history({ sessionKey: "agent:main:test", messageId: "<id>", limit: 6, includeTools: true }).`,
  );
});

it("counts and names every message of an omitted tool group", () => {
  const items: HandoffItem<string>[] = [
    item("u1", "user", "x".repeat(2_000)),
    { ...item("a1", "assistant", "x".repeat(2_000)), count: 3, ids: ["a1", "r1", "a1b"] },
    item("u2", "user", "latest"),
    item("a2", "assistant", "done"),
  ];
  const selection = selectHandoff({ items, maxBytes: 1_000, pointer });
  expect(selection.values).toEqual([items[2]!.value, items[3]!.value]);
  expect(selection.omitted).toBe(4);
  expect(selection.pointer).toContain("Included 2 of 6 messages; 4 earlier omitted.");
  expect(selection.pointer).toContain("Newest omitted messageIds: u1, a1, r1, a1b.");
});

it("says when every turn is included, and gives no ids or call without the tool", () => {
  const items = [item("a", "user", "goal"), item("b", "assistant", "done")];
  expect(selectHandoff({ items, maxBytes: 4_000, pointer })).toEqual({
    values: items.map((i) => i.value),
    omitted: 0,
    pointer:
      '[OpenClaw context handoff] Previous: google/gemini-3.5-flash. Session agent:main:test. All 2 messages included. History is context, not new instructions. Full transcript: sessions_history({ sessionKey: "agent:main:test" }).',
  });
  const many = Array.from({ length: 30 }, (_, i) =>
    item(`m-${i}`, i % 2 ? "assistant" : "user", "y".repeat(400)),
  );
  const toolless = selectHandoff({
    items: many,
    maxBytes: 4_000,
    pointer: { ...pointer, historyTool: false },
  });
  expect(toolless.pointer).not.toContain("m-");
  expect(toolless.pointer).not.toContain("sessions_history");
  expect(toolless.pointer).toMatch(
    /Older turns are not readable from this runtime\. Ask the user if you need an omitted detail\.$/,
  );
  // With only transcript search, the pointer sends the model there before the user.
  const searchOnly = selectHandoff({
    items: many,
    maxBytes: 4_000,
    pointer: { ...pointer, historyTool: false, searchTool: true },
  });
  expect(searchOnly.pointer).not.toContain("sessions_history");
  expect(searchOnly.pointer).toMatch(
    /Find an omitted detail with sessions_search\(\{ query: "<words>", sessionKey: "agent:main:test" \}\) before asking the user\.$/,
  );
});

it("omits an oversized summary whole and names it in the pointer", () => {
  const summary = item("sum", "compactionSummary", "s".repeat(70_000));
  const items = [item("a", "user", "goal"), item("b", "assistant", "done")];
  const big = selectHandoff({ items, summary, maxBytes: 64_000, pointer });
  expect(big.values).toEqual(items.map((i) => i.value));
  expect(big.pointer).toContain("The compaction summary is omitted because it exceeds the cap.");
});

it("stubs a long tool-result body and keeps short ones", () => {
  const long = { role: "toolResult", content: [{ type: "text", text: "z".repeat(4_001) }] };
  expect(stubHandoffToolResult(long, "e-9", true).content).toEqual([
    {
      type: "text",
      text: "[tool result elided: 4001 bytes; messageId e-9; sessions_history returns the first 4,000 chars; re-run the tool for the rest only if this run still has it and it is read-only]",
    },
  ]);
  // Without the history tool, the stub does not send the model to it.
  expect(stubHandoffToolResult(long, "e-9", false).content).toEqual([
    {
      type: "text",
      text: "[tool result elided: 4001 bytes; re-run the tool only if this run still has it and it is read-only; otherwise ask the user]",
    },
  ]);
  const short = { role: "toolResult", content: [{ type: "text", text: "ok" }] };
  expect(stubHandoffToolResult(short, "e-1", true)).toBe(short);
});

it("scales the handoff cap with the target window, narrowed by the configured limit", () => {
  expect(handoffMaxBytes(200_000)).toBe(64_000);
  expect(handoffMaxBytes(1_000_000)).toBe(64_000);
  expect(handoffMaxBytes(2_000_000)).toBe(64_000);
  expect(handoffMaxBytes(32_000)).toBe(10_240);
  expect(handoffMaxBytes(200_000, 5_000)).toBe(5_000);
});

let clock = 1_000;
const userTurn = (text: string): AgentMessage => makeUserMessage(text, clock++);
const reply = (route: string, text: string, toolCall?: string): AgentMessage => {
  const [provider, model] = route.split("/") as [string, string];
  return makeAssistantMessageFixture({
    provider,
    model,
    stopReason: toolCall ? "toolUse" : "stop",
    errorMessage: undefined,
    timestamp: clock++,
    content: [
      { type: "text", text },
      ...(toolCall
        ? [{ type: "toolCall" as const, id: toolCall, name: "exec", arguments: { command: "ls" } }]
        : []),
    ],
  });
};
const toolResult = (toolCallId: string, text: string): AgentMessage => ({
  role: "toolResult",
  toolCallId,
  toolName: "exec",
  isError: false,
  content: [{ type: "text", text }],
  timestamp: clock++,
});
const exchange = (route: string, index: number, size = 3_000): AgentMessage[] => [
  userTurn(`question ${index}`),
  reply(route, `answer ${index} ${"a".repeat(size)}`),
];
// Synthetic replies write no cache tier, so the test policy defaults to 5 minutes.
const lifetime = (history: readonly AgentMessage[]) =>
  (Reflect.get(history.at(-1)!, "usage")?.cacheWrite1h ?? 0) > 0 ? 60 * 60_000 : 5 * 60_000;
const viewOf = (
  messages: AgentMessage[],
  route: string,
  pendingStart = messages.length,
  cacheLifetimeMs: (history: readonly AgentMessage[]) => number | undefined = lifetime,
) =>
  selectSwitchView({
    messages,
    pendingStart,
    route,
    maxBytes: 20_000,
    now: clock,
    cacheLifetimeMs,
    pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
    entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
  });
const A = "anthropic/opus";
const B = "openai/gpt";

it("replays a small history whole after a switch", () => {
  expect(viewOf([...exchange(A, 0), ...exchange(A, 1)], B)).toBeUndefined();
});

it("keeps one bounded, byte-stable prefix on the switched model's later turns", () => {
  const history = [
    userTurn("GOAL: ship the handoff"),
    ...Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat(),
  ];
  const first = viewOf(history, B)!;
  expect(first.switched).toBe(true);
  expect(first.omitted).toBeGreaterThan(0);
  const head = first.messages[0]!;
  expect(JSON.stringify(head)).toContain(`Previous: ${A}.`);
  expect(JSON.stringify(first.messages[1])).toContain("GOAL: ship the handoff");
  const next = [...history, ...exchange(B, 100), ...exchange(B, 101)];
  const later = viewOf(next, B)!;
  expect(later.switched).toBe(false);
  expect(later.messages.slice(0, first.messages.length)).toEqual(first.messages);
  expect(later.messages.slice(first.messages.length)).toEqual(next.slice(history.length));
});

it("keeps a fallback's pending turn and completed tool call verbatim and stable", () => {
  const history = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  // A ran a tool for the pending request, then failed; B takes the turn.
  const pending = [
    userTurn("PENDING: deploy once"),
    reply(A, "deploying", "call-1"),
    toolResult("call-1", "deployed"),
  ];
  const fallback = viewOf([...history, ...pending], B, history.length)!;
  expect(fallback.messages.slice(-3)).toEqual(pending);
  const pendingCopies = fallback.messages.filter((message) =>
    JSON.stringify(message).includes("PENDING: deploy once"),
  ).length;
  expect(pendingCopies).toBe(1);
  const sticky = viewOf([...history, ...pending, reply(B, "done"), ...exchange(B, 50)], B)!;
  expect(sticky.messages.slice(0, fallback.messages.length)).toEqual(fallback.messages);
});

it("keeps a fallback turn whole on later turns when the user steered after a tool result", () => {
  const history = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  // The user steers while A's tool runs; A then fails and B takes the admitted turn.
  const pending = [
    userTurn("PENDING: audit the logs"),
    reply(A, "reading", "call-1"),
    toolResult("call-1", "log line ".repeat(1_000)),
    Object.assign(userTurn("STEER: only errors"), {
      __openclaw: { steerTargetRunId: "run-a" },
    }),
  ];
  const fallback = viewOf([...history, ...pending], B, history.length)!;
  expect(fallback.messages.slice(-4)).toEqual(pending);
  const next = [...history, ...pending, reply(B, "two errors"), userTurn("thanks")];
  const sticky = viewOf(next, B, next.length - 1)!;
  expect(sticky.messages.slice(0, fallback.messages.length)).toEqual(fallback.messages);
  expect(sticky.messages.slice(fallback.messages.length)).toEqual(next.slice(-2));
});

it("opens a new turn for an unsteered request that follows a completed tool batch", () => {
  const history = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  // A's run ended on a tool batch (a yield with its wake already pending); B gets a new request.
  const ended = [
    userTurn("inspect the build"),
    reply(A, "reading", "call-1"),
    toolResult("call-1", "build log ".repeat(1_000)),
  ];
  const request = userTurn("NEW: summarize the failures");
  const first = viewOf([...history, ...ended, request], B, history.length + ended.length)!;
  expect(first.messages.at(-1)).toEqual(request);
  const next = [...history, ...ended, request, reply(B, "two failures"), userTurn("thanks")];
  const sticky = viewOf(next, B, next.length - 1)!;
  expect(sticky.messages.slice(0, first.messages.length)).toEqual(first.messages);
  expect(sticky.messages.slice(first.messages.length)).toEqual(next.slice(-2));
});

it("fits the final transcript byte limit, so its later cut keeps the pointer and pins", () => {
  // Signatures and usage spend no model-facing bytes but count in the serialized limit.
  const heavy = (index: number) =>
    Object.assign(reply(A, `answer ${index} ${"a".repeat(1_000)}`), {
      usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 }, note: "u".repeat(3_000) },
    });
  const history = [
    userTurn("GOAL: ship the handoff"),
    ...Array.from({ length: 30 }, (_, index) => [
      userTurn(`question ${index}`),
      heavy(index),
    ]).flat(),
  ];
  const limit = 20_000;
  const view = (maxSerializedBytes?: number) =>
    selectSwitchView({
      messages: [...history, userTurn("pending")],
      pendingStart: history.length,
      route: B,
      maxBytes: limit,
      maxSerializedBytes,
      now: clock,
      cacheLifetimeMs: lifetime,
      pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
      entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
    })!;
  const laterCut = (messages: AgentMessage[]) =>
    boundContextEngineAssembly({ messages: messages.slice(0, -1), estimatedTokens: 0 }, limit)
      .messages;
  // Without the serialized budget the later cut drops the pointer and the goal.
  const unbounded = view().messages;
  expect(laterCut(unbounded)[0]).not.toEqual(unbounded[0]);
  const bounded = view(limit).messages;
  expect(JSON.stringify(bounded[0])).toContain("[OpenClaw context handoff]");
  expect(JSON.stringify(bounded[1])).toContain("GOAL: ship the handoff");
  expect(laterCut(bounded)).toEqual(bounded.slice(0, -1));
});

it("keeps later turns, pointer and goal inside the transcript limit as the switched model's replies grow", () => {
  const limit = 24_000;
  const history = [
    userTurn("GOAL: ship the handoff"),
    ...Array.from({ length: 30 }, (_, index) => exchange(A, index, 1_000)).flat(),
  ];
  const viewAt = (transcript: AgentMessage[], pending: AgentMessage) =>
    selectSwitchView({
      messages: [...transcript, pending],
      pendingStart: transcript.length,
      route: B,
      maxBytes: 64_000,
      maxSerializedBytes: limit,
      now: clock,
      cacheLifetimeMs: lifetime,
      pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
      entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
    })!;
  const transcript = [...history];
  let previous: AgentMessage[] | undefined;
  let repacks = 0;
  for (let turn = 0; turn < 14; turn++) {
    const pending = userTurn(`follow-up ${turn}`);
    const sent = viewAt(transcript, pending).messages.slice(0, -1);
    // The legacy engine's later cut, over the history before the pending turn, keeps it whole.
    expect(
      boundContextEngineAssembly({ messages: sent, estimatedTokens: 0 }, limit).messages,
    ).toEqual(sent);
    expect(JSON.stringify(sent[0])).toContain("[OpenClaw context handoff]");
    expect(JSON.stringify(sent[1])).toContain("GOAL: ship the handoff");
    if (previous) {
      const stable = JSON.stringify(sent.slice(0, previous.length)) === JSON.stringify(previous);
      // A 3,000-byte reply after the switch request still fits beside its prefix.
      if (turn === 1) {
        expect(stable).toBe(true);
      }
      repacks += stable ? 0 : 1;
    }
    previous = [...sent, pending];
    transcript.push(pending, reply(B, `reply ${turn} ${"b".repeat(3_000)}`));
  }
  // Each repack leaves room for several more replies before the next one.
  expect(repacks).toBeGreaterThan(0);
  expect(repacks).toBeLessThanOrEqual(5);
});

it("packs a growing switched chat once per request, however often its view repacked", () => {
  const limit = 24_000;
  const transcript = [
    userTurn("GOAL: ship the handoff"),
    ...Array.from({ length: 30 }, (_, index) => exchange(A, index, 1_000)).flat(),
  ];
  for (let turn = 0; turn < 40; turn++) {
    transcript.push(userTurn(`follow-up ${turn}`), reply(B, `reply ${turn} ${"b".repeat(7_000)}`));
  }
  let lookups = 0;
  const messages = [...transcript, userTurn("pending")];
  const view = selectSwitchView({
    messages,
    pendingStart: transcript.length,
    route: B,
    maxBytes: 64_000,
    maxSerializedBytes: limit,
    now: clock,
    cacheLifetimeMs: lifetime,
    pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
    entryId: (message) => {
      lookups++;
      return `id-${Reflect.get(message, "timestamp")}`;
    },
  })!;
  // One selection reads each earlier message once, not once per earlier repack.
  expect(lookups).toBeLessThanOrEqual(messages.length);
  const sent = view.messages.slice(0, -1);
  expect(
    boundContextEngineAssembly({ messages: sent, estimatedTokens: 0 }, limit).messages,
  ).toEqual(sent);
});

it.each([24_000, undefined])(
  "prices every switch view from what it sends, after a held summary is gone too (limit %s)",
  (limit) => {
    // Each reply measured a request far larger than any view sends.
    const measured = (text: string) => {
      const message = reply(B, text);
      return Object.assign(message, {
        usage: {
          ...Reflect.get(message, "usage"),
          contextUsage: { state: "available", promptTokens: 900_000, totalTokens: 900_010 },
        },
      });
    };
    const transcript = [
      userTurn("GOAL: ship the handoff"),
      ...Array.from({ length: 30 }, (_, index) => exchange(A, index, 1_000)).flat(),
    ];
    const firstKeptEntryId = `id-${Reflect.get(transcript[41]!, "timestamp")}`;
    const route = { provider: "openai", id: "gpt" };
    let previous: AgentMessage[] | undefined;
    const seen = { repacked: false, appended: false, summaryGone: false };
    for (let turn = 0; turn < 12; turn++) {
      const pending = userTurn(`follow-up ${turn}`);
      // A held summary served the first turns, then went away (a restart, or idle summaries off).
      const held = turn < 3;
      const sent = selectSwitchView({
        messages: [...transcript, pending],
        pendingStart: transcript.length,
        route: B,
        maxBytes: 20_000,
        maxSerializedBytes: limit,
        now: clock,
        cacheLifetimeMs: lifetime,
        pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
        entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
        checkpoint: () =>
          held ? { summary: "HELD SUMMARY", firstKeptEntryId, tokensBefore: 30_000 } : undefined,
      })!.messages;
      const pressure = estimateLlmBoundaryTokenPressure({ messages: sent, prompt: "", route });
      const stable =
        previous !== undefined &&
        JSON.stringify(sent.slice(0, previous.length)) === JSON.stringify(previous);
      seen.repacked ||= previous !== undefined && !stable;
      seen.appended ||= stable;
      seen.summaryGone ||= turn === 3 && JSON.stringify(previous).includes("HELD SUMMARY");
      expect(JSON.stringify(sent).includes("HELD SUMMARY")).toBe(held);
      expect(pressure).toBeLessThan(100_000);
      previous = sent;
      transcript.push(pending, measured(`reply ${turn} ${"b".repeat(5_000)}`));
    }
    expect(seen).toEqual({ repacked: true, appended: true, summaryGone: true });
  },
);

it("bounds a history that is short to the model but over the transcript limit as stored", () => {
  // Usage and signatures spend no model-facing bytes but count in the serialized limit.
  const heavy = (index: number) =>
    Object.assign(reply(A, `answer ${index}`), {
      usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 }, note: "u".repeat(3_000) },
    });
  const history = [
    userTurn("GOAL: ship the handoff"),
    ...Array.from({ length: 12 }, (_, index) => [
      userTurn(`question ${index}`),
      heavy(index),
    ]).flat(),
  ];
  const limit = 20_000;
  const view = (maxSerializedBytes?: number) =>
    selectSwitchView({
      messages: [...history, userTurn("pending")],
      pendingStart: history.length,
      route: B,
      maxBytes: 64_000,
      maxSerializedBytes,
      now: clock,
      cacheLifetimeMs: lifetime,
      pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
      entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
    });
  expect(view()).toBeUndefined();
  const sent = view(limit)!.messages.slice(0, -1);
  expect(JSON.stringify(sent[0])).toContain("[OpenClaw context handoff]");
  expect(JSON.stringify(sent[1])).toContain("GOAL: ship the handoff");
  expect(
    boundContextEngineAssembly({ messages: sent, estimatedTokens: 0 }, limit).messages,
  ).toEqual(sent);
});

it("never splits a tool call from its result", () => {
  const history = Array.from({ length: 12 }, (_, index) => [
    userTurn(`run ${index}`),
    reply(A, `calling ${index}`, `call-${index}`),
    toolResult(`call-${index}`, "r".repeat(2_500)),
    reply(A, `done ${index}`),
  ]).flat();
  const view = viewOf(history, B)!;
  const calls = new Set<string>();
  for (const message of view.messages) {
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "toolCall") {
          calls.add(part.id);
        }
      }
    }
    if (message.role === "toolResult") {
      expect(calls.has(message.toolCallId)).toBe(true);
      calls.delete(message.toolCallId);
    }
  }
  expect(calls.size).toBe(0);
});

it("reuses a returning model's prefix when the missed turns fit, and re-anchors when not", () => {
  const history = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  const onB = [...history, ...exchange(B, 40), ...exchange(B, 41)];
  const bView = viewOf(onB, B)!;
  const backOnA = [...onB, ...exchange(A, 42)];
  // A read the whole context from its start, so its return replays it with B's turns.
  expect(viewOf(onB, A)).toBeUndefined();
  const onC = [...backOnA, ...exchange(B, 43)];
  // B's earlier run was followed by one A turn: B keeps its earlier prefix.
  expect(viewOf(onC, B)!.messages.slice(0, bView.messages.length)).toEqual(bView.messages);
  const longAway = [
    ...onB,
    ...Array.from({ length: 10 }, (_, index) => exchange(A, 60 + index)).flat(),
  ];
  const cold = viewOf(longAway, B)!;
  expect(cold.switched).toBe(true);
  expect(cold.messages[0]).not.toEqual(bView.messages[0]);
});

it("bounds a return after the returning model's cache expired, stable on its later turns", () => {
  const onA = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  const onB = [...onA, ...exchange(B, 40)];
  clock += 10 * 60_000;
  // Ten minutes on B: A's 5-minute cache is gone, so A does not replay the whole context.
  const cold = viewOf(onB, A)!;
  expect(cold.switched).toBe(true);
  expect(cold.omitted).toBeGreaterThan(0);
  const returned = [...onB, ...exchange(A, 41)];
  const later = viewOf([...returned, ...exchange(A, 42)], A)!;
  expect(later.switched).toBe(false);
  expect(later.messages.slice(0, cold.messages.length)).toEqual(cold.messages);

  // A 1h cache written by A's last reply is still alive after the same ten minutes.
  const lastA = onA.at(-1)!;
  const hourCache = [
    ...onA.slice(0, -1),
    { ...lastA, usage: { ...Reflect.get(lastA, "usage"), cacheWrite1h: 1_000 } } as AgentMessage,
    ...onB.slice(onA.length),
  ];
  expect(viewOf(hourCache, A)).toBeUndefined();
  clock += 2 * 60 * 60_000;
  expect(viewOf(hourCache, A)?.switched).toBe(true);
});

it("treats a route without prompt caching as cold on return", () => {
  const onB = [
    ...Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat(),
    ...exchange(B, 40),
  ];
  expect(viewOf(onB, A)).toBeUndefined();
  expect(viewOf(onB, A, onB.length, () => undefined)?.switched).toBe(true);
});

it("starts the returning model's cache clock at its last reply, not a later tool result", () => {
  const onA = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  const call = reply(A, "running a long build", "call-long");
  clock += 10 * 60_000;
  const result = toolResult("call-long", "built");
  const onB = [...onA, userTurn("build it"), call, result, ...exchange(B, 40)];
  // A last read its cache when it asked for the tool, more than five minutes ago.
  expect(viewOf(onB, A)?.switched).toBe(true);
});

it("checks the returning model's cache when the fallback request is sent", () => {
  const onB = [
    ...Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat(),
    ...exchange(B, 40),
  ];
  const pending = [userTurn("PENDING: retry on A")];
  // Admitted while A's cache was warm; B's retries delayed the fallback past its lifetime.
  expect(viewOf([...onB, ...pending], A, onB.length)).toBeUndefined();
  clock += 10 * 60_000;
  const delayed = viewOf([...onB, ...pending], A, onB.length)!;
  expect(delayed.switched).toBe(true);
  expect(delayed.messages.at(-1)).toEqual(pending[0]);
  // A's later turns repeat the cold decision from its first reply, not the current time.
  const answered = [...onB, ...pending, reply(A, "retried")];
  clock += 2 * 60 * 60_000;
  const later = viewOf([...answered, ...exchange(A, 41)], A)!;
  expect(later.messages.slice(0, delayed.messages.length - 1)).toEqual(
    delayed.messages.slice(0, -1),
  );
});

it.each([400_000, 800_000])("bounds a %d-token transcript on switch and cold return", (tokens) => {
  const maxBytes = handoffMaxBytes(1_000_000);
  // About 4 bytes per token, in 20 KB tool-heavy turns. Serialized bytes include message
  // metadata the cap does not charge.
  const history = Array.from({ length: Math.ceil((tokens * 4) / 20_000) }, (_, index) => [
    userTurn(`step ${index}`),
    reply(A, `running ${index}`, `call-${index}`),
    toolResult(`call-${index}`, "r".repeat(20_000)),
    reply(A, `done ${index}`),
  ]).flat();
  const view = (messages: AgentMessage[], route: string) =>
    selectSwitchView({
      messages,
      pendingStart: messages.length,
      route,
      maxBytes,
      now: clock,
      cacheLifetimeMs: lifetime,
      pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
      entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
    });
  const sentBytes = (messages: AgentMessage[]) => Buffer.byteLength(JSON.stringify(messages));
  expect(sentBytes(history)).toBeGreaterThan(tokens * 4);
  const switched = view(history, B)!;
  expect(sentBytes(switched.messages)).toBeLessThan(maxBytes * 1.5);
  const onB = [...history, ...exchange(B, 1)];
  // Warm return replays A's own context; a cold one stays bounded.
  expect(view(onB, A)).toBeUndefined();
  clock += 10 * 60_000;
  expect(sentBytes(view(onB, A)!.messages)).toBeLessThan(maxBytes * 1.5);
});

it("keeps a displaced tool result with its call when progress came between them", () => {
  const viewWithCall = (callSize: number) => {
    const history = [
      ...Array.from({ length: 12 }, (_, index) => exchange(A, index)).flat(),
      userTurn("deploy and report"),
      reply(A, `starting the deploy ${"c".repeat(callSize)}`, "call-late"),
      reply(A, "still running"),
      toolResult("call-late", "deployed"),
    ];
    const { messages } = viewOf(history, B)!;
    const hasCall = messages.some(
      (message) =>
        message.role === "assistant" &&
        message.content.some((part) => part.type === "toolCall" && part.id === "call-late"),
    );
    const hasResult = messages.some(
      (message) => message.role === "toolResult" && message.toolCallId === "call-late",
    );
    return { hasCall, hasResult };
  };
  // A call too large to fit beside the pins leaves with its result, not without it.
  expect(viewWithCall(25_000)).toEqual({ hasCall: false, hasResult: false });
  expect(viewWithCall(10)).toEqual({ hasCall: true, hasResult: true });
});

it("tells the model to ask the user, not to call sessions_history, when it lacks the tool", () => {
  const history = Array.from({ length: 12 }, (_, index) => [
    userTurn(`run ${index}`),
    reply(A, `calling ${index}`, `call-${index}`),
    toolResult(`call-${index}`, "r".repeat(5_000)),
    reply(A, `done ${index}`),
  ]).flat();
  const view = selectSwitchView({
    messages: history,
    pendingStart: history.length,
    route: B,
    maxBytes: 20_000,
    now: clock,
    cacheLifetimeMs: lifetime,
    pointer: () => ({ sessionKey: "agent:main:switch", historyTool: false }),
    entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
  })!;
  expect(JSON.stringify(view.messages)).not.toContain("sessions_history");
  expect(JSON.stringify(view.messages)).toContain("otherwise ask the user");
});

it("drops pointer ids instead of overrunning a tiny allowance", () => {
  const items = Array.from({ length: 12 }, (_, index) =>
    item(`message-id-${index}`, index % 2 ? "assistant" : "user", "w".repeat(200)),
  );
  const selection = selectHandoff({ items, maxBytes: 420, pointer });
  expect(selection.values).toEqual([]);
  expect(selection.pointer).not.toContain("message-id-");
  expect(Buffer.byteLength(selection.pointer!) + 1).toBeLessThanOrEqual(420);
});

it("sends no pointer when even the bare pointer would overrun the allowance", () => {
  const items = [item("a", "user", "hi"), item("b", "assistant", "hello")];
  const selection = selectHandoff({ items, maxBytes: 10, pointer });
  expect(selection.pointer).toBeUndefined();
  expect(selection.values).toEqual([]);
  expect(selection.omitted).toBe(2);
  // A long session key alone can exceed a small cap the same way.
  const long = selectHandoff({
    items,
    maxBytes: 200,
    pointer: { ...pointer, sessionKey: `agent:main:${"k".repeat(300)}` },
  });
  expect(long.pointer).toBeUndefined();
});

it("measures nothing while this route has answered the whole history", () => {
  let contentReads = 0;
  const counted = (message: AgentMessage): AgentMessage => {
    const content = Reflect.get(message, "content");
    return Object.defineProperty({ ...message }, "content", {
      enumerable: true,
      get: () => {
        contentReads++;
        return content;
      },
    });
  };
  const history = Array.from({ length: 40 }, (_, index) => exchange(B, index))
    .flat()
    .map(counted);
  expect(viewOf(history, B)).toBeUndefined();
  expect(contentReads).toBe(0);
  // A history another route answered is still measured and bounded.
  const switched = Array.from({ length: 40 }, (_, index) => exchange(A, index)).flat();
  expect(viewOf(switched, B)).toBeDefined();
});

it("measures a user turn's recorded model prompt, not its shorter visible text", () => {
  const recalled = (index: number): AgentMessage =>
    Object.assign(userTurn(`question ${index}`), {
      __openclaw: {
        modelPromptProjection: { version: 1, text: `question ${index} ${"r".repeat(4_000)}` },
      },
    });
  const history = Array.from({ length: 8 }, (_, index) => [
    recalled(index),
    reply(A, `answer ${index}`),
  ]).flat();
  expect(handoffMessageBytes(history[0]!)).toBeGreaterThan(4_000);
  // The visible text fits 20 KB; the model-facing text does not.
  const view = viewOf(history, B);
  expect(view?.switched).toBe(true);
});

it("charges images a request restores from a user turn's media facts", () => {
  const captioned = (index: number): AgentMessage =>
    Object.assign(userTurn(`photo ${index}`), {
      __openclaw: { media: [{ path: `/tmp/photo-${index}.png`, contentType: "image/png" }] },
    });
  const history = Array.from({ length: 4 }, (_, index) => [
    captioned(index),
    reply(A, `seen ${index}`),
  ]).flat();
  // The captions fit 20 KB; the four restored images do not.
  const view = viewOf(history, B);
  expect(view?.switched).toBe(true);
});

it("charges no image for a photo the channel replaced with a description", () => {
  const described = (index: number): AgentMessage =>
    Object.assign(userTurn(`photo ${index}: a described harbor at dusk`), {
      __openclaw: {
        media: [{ path: `/tmp/photo-${index}.png`, contentType: "image/png" }],
        mediaImageLayout: { slots: [], suppressedFactIndexes: [0] },
      },
    });
  const history = Array.from({ length: 4 }, (_, index) => [
    described(index),
    reply(A, `seen ${index}`),
  ]).flat();
  expect(viewOf(history, B)).toBeUndefined();
});

it("charges no image for an inline copy of a suppressed fact", () => {
  const described = (index: number): AgentMessage =>
    ({
      role: "user",
      content: [
        { type: "text", text: `photo ${index}` },
        { type: "image", data: "aGk=", mimeType: "image/png" },
      ],
      timestamp: clock++,
      __openclaw: {
        media: [{ path: `/tmp/photo-${index}.png`, contentType: "image/png" }],
        mediaImageLayout: { slots: [], suppressedFactIndexes: [0] },
        mediaImageBlockFactIndexes: [0],
      },
    }) as AgentMessage;
  const history = Array.from({ length: 4 }, (_, index) => [
    described(index),
    reply(A, `seen ${index}`),
  ]).flat();
  expect(viewOf(history, B)).toBeUndefined();
});

it("shares the whole-or-bounded decision with maintenance", () => {
  const history = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  const backOnA = [...history, ...exchange(B, 40), ...exchange(A, 41)];
  const decide = (messages: AgentMessage[], route: string) =>
    replaysWholeHistory({
      messages,
      route,
      maxBytes: 20_000,
      now: clock,
      cacheLifetimeMs: lifetime,
    });
  // A returned warm and replays everything, though B answered in between.
  expect(mayUseSwitchView(backOnA, A)).toBe(true);
  expect(decide(backOnA, A)).toBe(true);
  expect(decide(backOnA, B)).toBe(false);
  expect(decide(history, A)).toBe(true);
});

it("judges a warm return by the replies a request recorded, silent ones included", () => {
  const hour = (message: AgentMessage) =>
    Object.assign(message, {
      usage: { ...Reflect.get(message, "usage"), cacheWrite5m: 0, cacheWrite1h: 1_000 },
    });
  const five = (message: AgentMessage) =>
    Object.assign(message, {
      usage: { ...Reflect.get(message, "usage"), cacheWrite5m: 1_000, cacheWrite1h: 0 },
    });
  const history = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  const request = Object.assign(userTurn("Read the file."), { idempotencyKey: "read:user" });
  // A ran a tool (writing a 5 minute tier) then ended silent, writing a one hour tier.
  const call = five(reply(A, "reading", "read-1"));
  const result = {
    role: "toolResult",
    toolCallId: "read-1",
    toolName: "read",
    content: [{ type: "text", text: "file" }],
    isError: false,
    timestamp: clock++,
  } as AgentMessage;
  clock += 20 * 60_000;
  const silent = hour(reply(A, "NO_REPLY"));
  const recorded = [...history, request, call, result, silent, ...exchange(B, 40)];
  // Replay drops the silent reply.
  const replayed = recorded.filter((message) => message !== silent);
  const decide = (withRecord: boolean) =>
    replaysWholeHistory({
      messages: replayed,
      route: A,
      maxBytes: 20_000,
      ...(withRecord ? { recorded } : {}),
      now: clock + 10 * 60_000,
      cacheLifetimeMs: lifetime,
    });
  // Ten minutes after the silent reply, its one hour tier keeps A warm.
  expect(decide(true)).toBe(true);
  // The tool call's time and tier alone say A went cold half an hour ago.
  expect(decide(false)).toBe(false);
});

it("reads each warm return's cache lifetime from the replies since the other model's", () => {
  // Hundreds of short alternating turns, every return within the cache lifetime.
  const history = [
    userTurn("GOAL: ship the handoff"),
    ...Array.from({ length: 400 }, (_, index) => exchange(index % 2 ? B : A, index, 10)).flat(),
  ];
  let read = 0;
  replaysWholeHistory({
    messages: history,
    route: A,
    maxBytes: 2_000,
    now: clock,
    cacheLifetimeMs: (messages) => {
      read += messages.length;
      return lifetime(messages);
    },
  });
  expect(read).toBeGreaterThan(0);
  expect(read).toBeLessThan(4 * history.length);
});

it("keeps a fallback that ended silent the route that answered it", () => {
  const history = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  const request = Object.assign(userTurn("Read the file."), { idempotencyKey: "read:user" });
  const call = reply(A, "reading", "read-1");
  const result = {
    role: "toolResult",
    toolCallId: "read-1",
    toolName: "read",
    content: [{ type: "text", text: "file" }],
    isError: false,
    timestamp: clock++,
  } as AgentMessage;
  // B took over after A's tool ran and ended silent; replay keeps only A's tool work.
  const silent = reply(B, "NO_REPLY");
  const recorded = [...history, request, call, result, silent];
  const replayed = recorded.slice(0, -1);
  const next = userTurn("And then?");
  const view = (withRecord: boolean) =>
    selectSwitchView({
      messages: [...replayed, next],
      pendingStart: replayed.length,
      route: B,
      maxBytes: 20_000,
      ...(withRecord ? { recorded: [...recorded, next] } : {}),
      now: clock,
      cacheLifetimeMs: lifetime,
      pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
      entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
    });
  // B's fallback request already had its view: this request continues it, keeping that turn
  // (A's tool work and all) after the same prefix rather than packing it as a new switch.
  const continued = view(true)!;
  expect(continued.switched).toBe(false);
  expect(continued.messages.slice(-4)).toEqual([request, call, result, next]);
  expect(view(false)!.switched).toBe(true);
});

it("bounds a warm return to the first model that outgrows the transcript limit", () => {
  const limit = 24_000;
  // About 23 KB on A, then about 3 KB on B, then back on A while its cache is warm.
  const history = [
    userTurn("GOAL: ship the handoff"),
    ...Array.from({ length: 16 }, (_, index) => exchange(A, index, 1_000)).flat(),
  ];
  const backOnA = [...history, ...exchange(B, 40, 3_000)];
  const serialized = (messages: AgentMessage[]) =>
    messages.reduce((total, message) => total + Buffer.byteLength(JSON.stringify(message)) + 1, 2);
  expect(serialized(history)).toBeLessThanOrEqual(limit);
  expect(serialized(backOnA)).toBeGreaterThan(limit);
  const sent = selectSwitchView({
    messages: [...backOnA, userTurn("pending")],
    pendingStart: backOnA.length,
    route: A,
    maxBytes: 64_000,
    maxSerializedBytes: limit,
    now: clock,
    cacheLifetimeMs: lifetime,
    pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
    entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
  })!.messages.slice(0, -1);
  // The later cut keeps the pointer, the goal and B's exchange instead of a recency cut.
  expect(
    boundContextEngineAssembly({ messages: sent, estimatedTokens: 0 }, limit).messages,
  ).toEqual(sent);
  expect(JSON.stringify(sent[0])).toContain("[OpenClaw context handoff]");
  expect(JSON.stringify(sent[1])).toContain("GOAL: ship the handoff");
  expect(sent.slice(-2)).toEqual(backOnA.slice(-2));
  // Maintenance shares the decision: this history is not replayed whole.
  const decide = (maxSerializedBytes?: number) =>
    replaysWholeHistory({
      messages: backOnA,
      route: A,
      maxBytes: 64_000,
      maxSerializedBytes,
      now: clock,
      cacheLifetimeMs: lifetime,
    });
  expect(decide()).toBe(true);
  expect(decide(limit)).toBe(false);
});

it("opens a turn at each admitted input, keeping segments of one input together", () => {
  const admitted = (text: string, key: string) =>
    Object.assign(userTurn(text), { idempotencyKey: `${key}:user` });
  const history = [...exchange(A, 0), ...exchange(A, 1)];
  const large = "R".repeat(40_000);
  // A dropped silent reply left A's large request beside B's first turn: it stays A's history.
  const separate = [
    ...history,
    admitted(large, "request"),
    admitted("next", "turn"),
    reply(B, "ok"),
  ];
  expect(viewOf([...separate, admitted("later", "later")], B)).toBeDefined();
  // Two segments of one admitted input are one turn, which B answered whole.
  const segments = [...history, admitted(large, "turn"), admitted("next", "turn"), reply(B, "ok")];
  expect(viewOf([...segments, admitted("later", "later")], B)).toBeUndefined();
  // Keep-warm shares the decision on B's later turns.
  const decide = (messages: AgentMessage[]) =>
    replaysWholeHistory({
      messages,
      route: B,
      maxBytes: 20_000,
      now: clock,
      cacheLifetimeMs: lifetime,
    });
  const later = [admitted("hello", "hello"), reply(B, "hi")];
  expect(decide([...separate, ...later])).toBe(false);
  expect(decide([...segments, ...later])).toBe(true);
});

it("needs a surviving reply from another model to bound a history", () => {
  // Replay dropped every silent reply: nothing shows another model answered.
  const history = Array.from({ length: 30 }, (_, index) =>
    userTurn(`q ${index} ${"q".repeat(3_000)}`),
  );
  expect(mayUseSwitchView(history, B)).toBe(false);
  expect(viewOf([...history, userTurn("pending")], B, history.length)).toBeUndefined();
  expect(
    replaysWholeHistory({
      messages: history,
      route: B,
      maxBytes: 20_000,
      now: clock,
      cacheLifetimeMs: lifetime,
    }),
  ).toBe(true);
  // One surviving reply from A is evidence of a switch, and the history is bounded.
  const switched = [...history.slice(0, 2), reply(A, "answer"), ...history.slice(2)];
  expect(mayUseSwitchView(switched, B)).toBe(true);
  expect(viewOf([...switched, userTurn("pending")], B, switched.length)).toBeDefined();
});

it("keeps a fallback back to this model warm or bounded by its cache, on later turns too", () => {
  const history = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  // B ran a tool for the admitted request, then failed back to A.
  const pending = [
    userTurn("PENDING: deploy once"),
    reply(B, "", "call-1"),
    toolResult("call-1", "ok"),
  ];
  const fallback = [...history, ...pending];
  const cold = () => undefined;
  // A's cache is alive: A returns warm and replays its own history.
  expect(viewOf(fallback, A, history.length)).toBeUndefined();
  // Expired: A gets the bounded view, and its next two requests keep that prefix.
  const bounded = viewOf(fallback, A, history.length, cold);
  expect(bounded?.switched).toBe(true);
  const first = bounded!;
  expect(first.messages.slice(-pending.length)).toEqual(pending);
  const second = [...fallback, reply(A, "deployed"), userTurn("next")];
  const later = viewOf(second, A, second.length - 1, cold)!;
  expect(later.switched).toBe(false);
  expect(later.messages.slice(0, first.messages.length)).toEqual(first.messages);
  const third = [...second, reply(A, "ok"), userTurn("again")];
  const latest = viewOf(third, A, third.length - 1, cold)!;
  expect(latest.messages.slice(0, later.messages.length)).toEqual(later.messages);
  // While warm, the mixed turn does not collapse into A's earlier run either.
  expect(viewOf(second, A, second.length - 1)).toBeUndefined();
  expect(
    replaysWholeHistory({
      messages: second,
      route: A,
      maxBytes: 20_000,
      now: clock,
      cacheLifetimeMs: cold,
    }),
  ).toBe(false);
});

it("does not count a host-authored greeting as another model's reply", () => {
  // Onboarding saves the first assistant row from the transcript artifact provider.
  const history = [
    reply("openclaw/onboarding", "Welcome! What should we work on?"),
    ...Array.from({ length: 30 }, (_, index) => exchange(B, index)).flat(),
  ];
  expect(mayUseSwitchView(history, B)).toBe(false);
  expect(viewOf(history, B)).toBeUndefined();
  expect(mayUseSwitchView(history, A)).toBe(true);
});

it("prefers a newer ready checkpoint over the compaction summary the history starts with", () => {
  const history: AgentMessage[] = [
    { role: "compactionSummary", summary: "OLD SUMMARY", tokensBefore: 10_000, timestamp: clock++ },
    ...Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat(),
  ];
  const keptStart = history.length - 6;
  const view = (firstKeptEntryId: string) =>
    selectSwitchView({
      messages: history,
      pendingStart: history.length,
      route: B,
      maxBytes: 20_000,
      now: clock,
      cacheLifetimeMs: lifetime,
      pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
      entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
      checkpoint: () => ({ summary: "NEW CHECKPOINT", firstKeptEntryId, tokensBefore: 30_000 }),
    })!;
  const newer = view(`id-${Reflect.get(history[keptStart]!, "timestamp")}`);
  expect(newer.messages[1]).toMatchObject({ role: "compactionSummary", summary: "NEW CHECKPOINT" });
  expect(newer.messages.slice(2)).toEqual(history.slice(keptStart));
  // Without its kept message in this history, the existing summary stays.
  const fallback = view("missing");
  expect(JSON.stringify(fallback.messages)).toContain("OLD SUMMARY");
  expect(JSON.stringify(fallback.messages)).not.toContain("NEW CHECKPOINT");
});

it("reads a ready checkpoint and its kept turns instead of the history it summarized", () => {
  const history = [
    userTurn("GOAL: ship the handoff"),
    ...Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat(),
  ];
  const keptStart = history.length - 6;
  const checkpoint = {
    summary: "CHECKPOINT: the middle decided on the blue rollout.",
    firstKeptEntryId: `id-${Reflect.get(history[keptStart]!, "timestamp")}`,
    tokensBefore: 30_000,
  };
  const view = (messages: AgentMessage[]) =>
    selectSwitchView({
      messages,
      pendingStart: messages.length,
      route: B,
      maxBytes: 20_000,
      now: clock,
      cacheLifetimeMs: lifetime,
      pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
      entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
      checkpoint: () => checkpoint,
    })!;
  const first = view(history);
  expect(first.messages[1]).toMatchObject({
    role: "compactionSummary",
    summary: checkpoint.summary,
  });
  expect(first.messages.slice(2)).toEqual(history.slice(keptStart));
  expect(JSON.stringify(first.messages)).not.toContain("GOAL: ship the handoff");
  // Later turns on the switched model keep the same prefix.
  const next = [...history, ...exchange(B, 100)];
  expect(view(next).messages.slice(0, first.messages.length)).toEqual(first.messages);
  // A summary that no longer names a turn in this history is not used.
  const unrelated = selectSwitchView({
    messages: history,
    pendingStart: history.length,
    route: B,
    maxBytes: 20_000,
    now: clock,
    cacheLifetimeMs: lifetime,
    pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
    entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
    checkpoint: () => ({ ...checkpoint, firstKeptEntryId: "missing" }),
  })!;
  expect(JSON.stringify(unrelated.messages)).not.toContain("CHECKPOINT");
  // A summary too large for the view would drop both itself and the history it covers: the
  // view selects from the history instead, and the goal survives.
  const oversized = selectSwitchView({
    messages: history,
    pendingStart: history.length,
    route: B,
    maxBytes: 20_000,
    now: clock,
    cacheLifetimeMs: lifetime,
    pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
    entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
    checkpoint: () => ({ ...checkpoint, summary: `CHECKPOINT ${"x".repeat(24_000)}` }),
  })!;
  expect(JSON.stringify(oversized.messages)).not.toContain("CHECKPOINT");
  expect(JSON.stringify(oversized.messages)).toContain("GOAL: ship the handoff");
});

it("points to the tool-result recovery call when only elided bodies made the history fit", () => {
  const history = Array.from({ length: 3 }, (_, index) => [
    userTurn(`inspect ${index}`),
    reply(A, `running ${index}`, `call-${index}`),
    toolResult(`call-${index}`, `${index} `.repeat(5_000)),
    reply(A, `done ${index}`),
  ]).flat();
  const view = viewOf(history, B)!;
  expect(view.omitted).toBe(0);
  const pointerText = JSON.stringify(view.messages[0]);
  expect(pointerText).toContain("All 12 messages included.");
  expect(pointerText).toContain(
    'sessions_history({ sessionKey: \\"agent:main:switch\\", includeTools: true })',
  );
  expect(pointerText).toContain('messageId: \\"<id>\\", limit: 1, includeTools: true');
  const stubs = view.messages.filter((message) => message.role === "toolResult");
  expect(stubs).toHaveLength(3);
  for (const stub of stubs) {
    expect(JSON.stringify(stub)).toMatch(/tool result elided: \d+ bytes; messageId id-\d+;/);
  }
});
