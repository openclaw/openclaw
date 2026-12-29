import { describe, expect, it } from "vitest";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { projectTranscriptForModel } from "../../shared/transcript-model-context.js";
import { estimateLlmBoundaryTokenPressure } from "../embedded-agent-runner/run/preemptive-compaction.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import {
  type ContextHandoffRecord,
  mayUseSwitchView,
  nextRequestView,
  resolveHandoffMaxBytes,
  selectNativeSwitchHistory,
  selectSwitchView as selectView,
  withContextHandoff,
} from "./context-handoff.js";

// A request served a switch view records it on its replies, as the prompt phase stamps them: each
// switch below stamps the replies its route wrote after the row it followed.
const served: { route: string; after: AgentMessage; record: ContextHandoffRecord }[] = [];
const selectSwitchView = (params: Parameters<typeof selectView>[0]) => {
  for (const { route, after, record } of served) {
    for (const messages of [params.messages, params.recorded ?? []]) {
      // A fallback's turn can hold the failed model's work before this route's replies.
      let answered = false;
      for (let index = messages.indexOf(after) + 1; index > 0 && index < messages.length; index++) {
        const message = messages[index]!;
        const replyRoute =
          message.role === "assistant" ? `${message.provider}/${message.model}` : undefined;
        if (answered && replyRoute !== undefined && replyRoute !== route) {
          break;
        }
        if (replyRoute === route) {
          answered = true;
          Object.assign(message, withContextHandoff(message, record));
        }
      }
    }
  }
  const view = selectView(params);
  const after = params.messages[params.pendingStart - 1];
  if (view?.record && after) {
    served.push({ route: params.route, after, record: view.record });
  }
  return view;
};

it.each([
  [200_000, undefined, 64_000],
  [1_000_000, undefined, 320_000],
  [2_000_000, undefined, 640_000],
  [32_000, undefined, 10_240],
  [200_000, 5_000, 5_000],
] as const)(
  "scales the handoff cap for %i tokens and a %s-byte transcript limit",
  (contextTokens, maxActiveTranscriptBytes, expected) => {
    expect(resolveHandoffMaxBytes({ contextTokens, maxActiveTranscriptBytes })).toBe(expected);
  },
);

it.each([
  [200_000, undefined, { maxBytes: 262_144 }, 262_144],
  [1_000_000, undefined, { maxBytes: 524_288 }, 524_288],
  [32_000, undefined, { maxBytes: 262_144 }, 128_000],
  [1_000_000, undefined, { windowShare: 0.25 }, 1_000_000],
  [200_000, undefined, { windowShare: 0.25 }, 200_000],
  [1_000_000, undefined, { maxBytes: 524_288, windowShare: 0.25 }, 524_288],
  [200_000, undefined, { maxBytes: 524_288, windowShare: 0.25 }, 200_000],
  [1_000_000, undefined, { maxBytes: 0 }, Number.POSITIVE_INFINITY],
  [1_000_000, 120_000, { maxBytes: 0 }, 120_000],
  [1_000_000, undefined, { maxBytes: 0, windowShare: 0.25 }, 1_000_000],
] as const)(
  "honors configured handoff limits for %i tokens and a %s-byte transcript limit: %j",
  (contextTokens, maxActiveTranscriptBytes, contextHandoff, expected) => {
    expect(
      resolveHandoffMaxBytes({
        contextTokens,
        maxActiveTranscriptBytes,
        config: { agents: { defaults: { contextHandoff } } },
      }),
    ).toBe(expected);
  },
);

it("normalizes configured handoff byte sizes and active transcript limits", () => {
  expect(
    resolveHandoffMaxBytes({
      contextTokens: 1_000_000,
      config: {
        agents: { defaults: { contextHandoff: { maxBytes: "256kb", windowShare: 0.25 } } },
      },
    }),
  ).toBe(262_144);
  expect(
    resolveHandoffMaxBytes({
      contextTokens: 1_000_000,
      config: {
        agents: { defaults: { contextHandoff: { maxBytes: "512kb" } } },
      },
    }),
  ).toBe(524_288);
  expect(
    resolveHandoffMaxBytes({
      contextTokens: 1_000_000,
      config: {
        agents: {
          defaults: {
            contextHandoff: { maxBytes: "512kb" },
            compaction: { maxActiveTranscriptBytes: "128kb" },
          },
        },
      },
    }),
  ).toBe(131_072);
});

it("scales switch history to the destination unless maxBytes overrides it", () => {
  const history: AgentMessage[] = [
    userTurn("initial goal"),
    reply("openai/gpt-5", "a".repeat(30_000)),
    userTurn("follow up"),
    reply("openai/gpt-5", "b".repeat(45_000)),
    userTurn("resume"),
  ];
  const select = (contextTokens: number, maxBytes?: number | string) =>
    selectNativeSwitchHistory({
      messages: history,
      route: "google/gemini-3",
      sessionKey: "agent:main:test",
      historyTool: true,
      contextTokens,
      config: { agents: { defaults: { contextHandoff: { maxBytes } } } },
    });
  expect(select(200_000)?.record?.omitted).toBeGreaterThan(0);
  expect(select(1_000_000)).toBeUndefined();
  expect(select(1_000_000, 64_000)?.record?.omitted).toBeGreaterThan(0);
  expect(select(200_000, "256kb")).toBeUndefined();
  expect(select(200_000, 0)).toBeUndefined();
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
const customRow = (customType: string, content: string): AgentMessage => ({
  role: "custom",
  customType,
  content,
  display: false,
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
  // Keep-warm reads this as another model's history, which it only pings.
  expect(
    nextRequestView({
      messages: next,
      route: B,
      maxBytes: 20_000,
      now: clock,
      cacheLifetimeMs: lifetime,
    })?.kind,
  ).toBe("switch");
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

it("records the prompt of the failed model's tool call as the size a fallback replaced", () => {
  const history = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  Object.assign(history.at(-1)!, { usage: { input: 42_000 } });
  const pending = [
    userTurn("PENDING: deploy once"),
    Object.assign(reply(A, "deploying", "call-1"), { usage: { input: 80_000 } }),
    toolResult("call-1", "deployed"),
  ];
  const messages = [...history, ...pending];
  const fallback = viewOf(messages, B, history.length)!;
  expect(fallback.record).toMatchObject({ previousModel: A, promptTokensBefore: 80_000 });
  // A retry of the request keeps the size from before B's first reply.
  const retry = [...messages, Object.assign(reply(B, "failed"), { usage: { input: 24_100 } })];
  expect(viewOf(retry, B, history.length)?.record?.promptTokensBefore).toBe(80_000);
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

it("keeps a late attachment in its admitted turn on the switched model's later turns", () => {
  const history = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  // The attachment resolves after admission and is recorded as its own user row.
  const pending: AgentMessage[] = [
    Object.assign(userTurn(`PENDING: review this ${"spec ".repeat(5_000)}`), {
      idempotencyKey: "k-1",
    }),
    Object.assign(userTurn("[attachment]"), {
      idempotencyKey: "k-1:late-media",
      __openclaw: { lateMedia: true },
    }),
  ];
  const first = viewOf([...history, ...pending], B, history.length)!;
  expect(first.messages.slice(-2)).toEqual(pending);
  const next = [...history, ...pending, reply(B, "reviewed"), userTurn("thanks")];
  const later = viewOf(next, B, next.length - 1)!;
  expect(later.messages.slice(0, first.messages.length)).toEqual(first.messages);
  expect(later.messages.slice(first.messages.length)).toEqual(next.slice(-2));
  // On a cold switch after that request completed, the caption and attachment stay one unit.
  const cold = viewOf(next, "google/gemini", next.length - 1)!;
  const kept = cold.messages.filter((message) => pending.includes(message));
  expect(kept).toEqual(kept.length ? pending : []);
});

it("prices every switch view from what it sends, after a held summary is gone too", () => {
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
});

it("keeps the conversation of a tool-heavy history ahead of older tool output", () => {
  const history = Array.from({ length: 12 }, (_, index) => [
    userTurn(`ASK ${index}`),
    reply(A, `checking ${index}`, `call-${index}`),
    toolResult(`call-${index}`, `out ${index} ${"r".repeat(3_500)}`),
    reply(A, `DONE ${index}`),
  ]).flat();
  const view = viewOf(history, B)!;
  const sent = JSON.stringify(view.messages);
  expect(view.omitted).toBeGreaterThan(0);
  for (let index = 0; index < 12; index++) {
    expect(sent).toContain(`ASK ${index}`);
    expect(sent).toContain(`DONE ${index}`);
  }
  // The newest tool work stays; the oldest is what gives way.
  expect(sent).toContain("out 11 ");
  expect(sent).not.toContain("out 0 ");
});

it("includes older tool work only while the entire 1M handoff fits in 64 KB", () => {
  const toolIds = (turns: number, size: number) => {
    const history = Array.from({ length: turns }, (_, index) => [
      userTurn(`ASK ${index}`),
      reply(A, "checking", `call-${index}`),
      toolResult(`call-${index}`, "r".repeat(3_500)),
      reply(A, `DONE ${index} ${"a".repeat(size)}`),
    ]).flat();
    const view = selectNativeSwitchHistory({
      messages: history,
      route: B,
      sessionKey: "agent:main:test",
      historyTool: true,
      contextTokens: 1_000_000,
    });
    const sent = view?.messages ?? history;
    expect(
      sent.filter((row) => row.role === "assistant" && row.stopReason === "stop"),
    ).toHaveLength(turns);
    return sent.filter((row) => row.role === "toolResult").map((row) => row.toolCallId);
  };
  expect(toolIds(2, 1_000)).toEqual(["call-0", "call-1"]);
  expect(toolIds(3, 25_000)).toEqual(["call-2"]);
  expect(toolIds(3, 18_000)).toEqual(["call-1", "call-2"]);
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
  // B's switch request recorded its view, so its later turns keep it.
  viewOf([...history, onB[history.length]!], B, history.length);
  const bView = viewOf(onB, B)!;
  const backOnA = [...onB, ...exchange(A, 42)];
  // A read the whole context from its start, so its return replays it with B's turns.
  expect(viewOf(onB, A)).toBeUndefined();
  const returning = [...backOnA, userTurn("question 43")];
  // B's earlier run was followed by one A turn: B keeps its earlier prefix, on later turns too.
  const returned = viewOf(returning, B, backOnA.length)!;
  expect(returned.messages.slice(0, bView.messages.length)).toEqual(bView.messages);
  const onC = [...returning, reply(B, "answer 43")];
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

it.each([400_000, 800_000])("bounds a %d-token transcript on switch and cold return", (tokens) => {
  const maxBytes = resolveHandoffMaxBytes({ contextTokens: 1_000_000 });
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

it("keeps the whole history on later turns of a model whose run was served it", () => {
  const summary: AgentMessage = {
    role: "compactionSummary",
    summary: "SUMMARY: the transcription script lives in tools/",
    tokensBefore: 90_000,
    timestamp: clock++,
  };
  const onA = [summary, ...Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat()];
  // B's first turns read the whole history (a build before switch views were recorded), so its
  // later turns keep reading it instead of dropping what B already used.
  const onB = [...onA, ...exchange(B, 40), ...exchange(B, 41)];
  expect(viewOf(onB, B)).toBeUndefined();
  const pending = [...onB, userTurn("question 42")];
  expect(viewOf(pending, B, onB.length)).toBeUndefined();
  // A switch to another model is still bounded, and records its view for its later turns.
  const switched = viewOf(pending, "openai/other", onB.length)!;
  expect(switched.record).toMatchObject({ previousModel: B });
  // It records the prompt the last reply sent, the size the view replaced.
  const last = { ...onB.at(-1)!, usage: { input: 42_000 } } as AgentMessage;
  const sized = [...onB.slice(0, -1), last, userTurn("question 43")];
  expect(viewOf(sized, "openai/other", onB.length)?.record).toMatchObject({
    previousModel: B,
    promptTokensBefore: 42_000,
  });
  expect(viewOf([...pending, reply("openai/other", "answer 42")], "openai/other")).toBeDefined();
});

it("keeps a compaction summary larger than the cap in a switch view", () => {
  const summary: AgentMessage = {
    role: "compactionSummary",
    summary: `SUMMARY ${"s".repeat(30_000)}`,
    tokensBefore: 90_000,
    timestamp: clock++,
  };
  const history = [summary, ...Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat()];
  const view = viewOf(history, B)!;
  expect(view.omitted).toBeGreaterThan(0);
  expect(view.messages[1]).toBe(summary);
  // A summary that fits the configured transcript limit alone, but not with the pointer, would be
  // cut with it: recent turns take its place.
  const nearLimit = { ...summary, summary: `SUMMARY ${"s".repeat(19_800)}` };
  const near = [nearLimit, ...history.slice(1)];
  const limited = selectSwitchView({
    messages: near,
    pendingStart: near.length,
    route: B,
    maxBytes: 20_000,
    transcriptMaxBytes: 20_000,
    now: clock,
    cacheLifetimeMs: lifetime,
    pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
    entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
  })!;
  expect(limited.messages).not.toContain(nearLimit);
  expect(limited.messages).toContain(near.at(-1));
  expect(JSON.stringify(limited.messages[0])).toContain("compaction summary is omitted");
});

it("replays the whole history on a warm return to a model whose run was served it", () => {
  const onA = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  // B read the whole history (a build before switch views were recorded), then one C exchange.
  const away = [...onA, ...exchange(B, 40), ...exchange(B, 41), ...exchange("openai/other", 42)];
  const returning = [...away, userTurn("question 43")];
  expect(viewOf(returning, B, away.length)).toBeUndefined();
  // B's cache is gone after ten minutes: a fresh bounded view.
  clock += 10 * 60_000;
  const cold = [...away, userTurn("question 44")];
  expect(viewOf(cold, B, away.length)?.switched).toBe(true);
});

describe("idle return", () => {
  const MINUTE = 60_000;
  // A reply whose request read a large prompt.
  const large = (message: AgentMessage, input = 160_000) =>
    Object.assign(message, { usage: { ...Reflect.get(message, "usage"), input } });
  const idleView = (
    messages: AgentMessage[],
    pendingStart: number,
    now: number,
    cacheExpiresAt?: number,
  ) =>
    selectView({
      messages,
      pendingStart,
      route: A,
      maxBytes: 20_000,
      now,
      cacheLifetimeMs: lifetime,
      pointer: () => ({ sessionKey: "agent:main:idle", historyTool: true }),
      entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
      idleReturn: { minPromptTokens: 150_000, ...(cacheExpiresAt ? { cacheExpiresAt } : {}) },
    });
  const session = () => {
    const history = [
      userTurn("GOAL: keep the session cheap"),
      ...Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat(),
    ];
    large(history.at(-1)!);
    return history;
  };

  it("opens a bounded view on a cold return and keeps it byte-stable on later turns", () => {
    const history = session();
    const returning = userTurn("back after a few days");
    const cold = clock + 2 * 24 * 60 * MINUTE;
    const first = idleView([...history, returning], history.length, cold)!;
    expect(first).toMatchObject({ switched: false, idle: true });
    expect(first.omitted).toBeGreaterThan(0);
    expect(first.record).toEqual({
      omitted: first.omitted,
      idle: true,
      promptTokensBefore: 160_000,
    });
    expect(JSON.stringify(first.messages[0])).not.toContain("Previous:");
    expect(first.messages.at(-1)).toBe(returning);

    // Only the served request's replies record the view, as the prompt phase stamps them.
    const answer = withContextHandoff(reply(A, "welcome back"), first.record!);
    const next = [...history, returning, answer, ...exchange(A, 100)];
    const pending = userTurn("and another thing");
    const later = idleView([...next, pending], next.length, cold + MINUTE)!;
    expect(later.switched).toBe(false);
    expect(later.idle).toBeUndefined();
    expect(later.record).toBeUndefined();
    expect(later.messages.slice(0, first.messages.length)).toEqual(first.messages);
    expect(later.messages.slice(first.messages.length)).toEqual([
      answer,
      ...next.slice(-2),
      pending,
    ]);
    expect(mayUseSwitchView(next, A)).toBe(true);
    expect(mayUseSwitchView(history, A)).toBe(false);
    // Keep-warm reads the continued view as this route's own, which its idle summary compacts.
    expect(
      nextRequestView({
        messages: next,
        route: A,
        maxBytes: 20_000,
        now: cold + MINUTE,
        cacheLifetimeMs: lifetime,
      })?.kind,
    ).toBe("idle");
  });

  it.each([
    ["a final reply sent through the message tool", { final: true }, [], false, true],
    ["a reply sent beside other finished work", { final: true }, ["exec"], false, true],
    ["a final reaction", { action: "react", emoji: "👍", final: true }, [], false, true],
    ["a reaction that is not the whole reply", { action: "react" }, [], false, false],
    [
      "a reaction cleared by an empty emoji",
      { action: "react", emoji: "", final: true },
      [],
      false,
      false,
    ],
    ["a removed reaction", { action: "react", remove: true, final: true }, [], false, false],
    ["a send that was only a preview", { dryRun: true, final: true }, [], false, false],
    ["a progress update sent through the message tool", { final: false }, [], false, false],
    ["a reply that failed to send", { final: true }, [], true, false],
    ["a reply sent while waiting on subagents", { final: true }, ["sessions_yield"], false, false],
  ] as const)("reads a cold return after %s", (_name, args, siblings, failed, opens) => {
    const history = session().slice(0, -1);
    const sent = large(reply(A, "", "send"));
    Object.assign(sent, {
      content: [
        ...siblings.map((name) => ({ type: "toolCall", id: name, name, arguments: {} })),
        {
          type: "toolCall",
          id: "send",
          name: "message",
          arguments: { action: "send", message: "Done.", ...args },
        },
      ],
    });
    const mirror = Object.assign(reply("openclaw/delivery-mirror", "Done."), {
      api: "openclaw-transcript",
    });
    // Replayed history carries no tool-result details.
    const delivered = Object.assign(toolResult("send", "sent"), {
      toolName: "message",
      isError: failed,
    });
    history.push(
      sent,
      mirror,
      ...siblings.map((name) => Object.assign(toolResult(name, "ok"), { toolName: name })),
      delivered,
    );
    const cold = clock + 24 * 60 * MINUTE;
    const view = idleView([...history, userTurn("back")], history.length, cold);
    expect(view?.idle).toBe(opens ? true : undefined);
  });

  it("keeps the full history on a warm return", () => {
    const history = session();
    const pending = [...history, userTurn("quick follow-up")];
    expect(idleView(pending, history.length, clock + MINUTE)).toBeUndefined();
    // A keep-warm prewarm extended the cache past the reply's own lifetime.
    const now = clock + 30 * MINUTE;
    expect(idleView(pending, history.length, now, now + MINUTE)).toBeUndefined();
    expect(idleView(pending, history.length, now, now - MINUTE)?.idle).toBe(true);
  });

  it("keeps the history a compaction just kept", () => {
    const history = session();
    // The held summary was applied before this request: its retry sends the summary and the
    // kept tail, whose last reply still reports the prompt before compaction.
    const summary: AgentMessage = {
      role: "compactionSummary",
      summary: "SUMMARY: keep the session cheap",
      tokensBefore: 160_000,
      timestamp: clock++,
    };
    // The kept tail includes a reply that recorded an earlier idle view.
    const kept = history.slice(1);
    kept[kept.length - 3] = withContextHandoff(kept.at(-3)!, { omitted: 12, idle: true });
    const compacted = [summary, ...kept];
    const later = clock + 24 * 60 * MINUTE;
    expect(idleView([...compacted, userTurn("back")], compacted.length, later)).toBeUndefined();
    expect(idleView([...compacted, userTurn("soon")], compacted.length, clock)).toBeUndefined();
    expect(mayUseSwitchView(compacted, A)).toBe(true);
    // A large reply after the compaction still opens a view on a later cold return.
    const after = [...compacted, userTurn("more"), large(reply(A, "answer after compaction"))];
    expect(idleView([...after, userTurn("back")], after.length, clock + 2 * later)?.idle).toBe(
      true,
    );
  });

  it("measures the threshold by the final request's prompt, not the turn's billed total", () => {
    const history = session();
    // Several iterations billed 160k in total; the final request sent 100k.
    Object.assign(history.at(-1)!, {
      usage: {
        ...Reflect.get(history.at(-1)!, "usage"),
        contextUsage: { state: "available", promptTokens: 100_000, totalTokens: 101_000 },
      },
    });
    const later = clock + 24 * 60 * MINUTE;
    expect(idleView([...history, userTurn("hi")], history.length, later)).toBeUndefined();
    // Without a measurement the billed prompt still decides.
    Object.assign(history.at(-1)!, {
      usage: { ...Reflect.get(history.at(-1)!, "usage"), contextUsage: undefined },
    });
    expect(idleView([...history, userTurn("hi")], history.length, later)?.idle).toBe(true);
  });

  it("keeps the full history when the last prompt was small", () => {
    const history = session();
    large(history.at(-1)!, 120_000);
    const later = clock + 24 * 60 * MINUTE;
    expect(idleView([...history, userTurn("hi")], history.length, later)).toBeUndefined();
  });

  it.each(["small prompt", "warm cache"] as const)(
    "keeps a same-model history with a %s without classifying its earlier answers",
    (reason) => {
      const history = session();
      if (reason === "small prompt") {
        large(history.at(-1)!, 120_000);
      }
      let contentReads = 0;
      const recorded = history.map((message) =>
        message.role === "assistant"
          ? {
              ...message,
              get content() {
                contentReads++;
                return message.content;
              },
            }
          : message,
      );
      const now = clock + 30 * MINUTE;
      expect(
        selectView({
          messages: [...history, userTurn("quick follow-up")],
          recorded,
          pendingStart: history.length,
          route: A,
          maxBytes: 20_000,
          now,
          cacheLifetimeMs: lifetime,
          entryId: () => undefined,
          pointer: () => ({ sessionKey: "agent:main:idle", historyTool: true }),
          idleReturn: {
            minPromptTokens: 150_000,
            cacheExpiresAt: reason === "warm cache" ? now + MINUTE : undefined,
          },
        }),
      ).toBeUndefined();
      expect(contentReads).toBe(0);
    },
  );

  it("keeps the full history when the last turn waits on its tools", () => {
    const history = [...session(), userTurn("spawn the workers")];
    history.push(large(reply(A, "spawning", "call-1")));
    history.push(toolResult("call-1", "spawned"));
    const later = clock + 24 * 60 * MINUTE;
    expect(idleView([...history, userTurn("done?")], history.length, later)).toBeUndefined();
  });

  it("repeats the decision on the request's later tool rounds", () => {
    const history = session();
    const returning = userTurn("back");
    const first = idleView([...history, returning], history.length, clock + 24 * 60 * MINUTE)!;
    // The first round ran a tool, which warmed the cache again; the next round keeps the view.
    const round = [
      withContextHandoff(reply(A, "checking", "call-1"), first.record!),
      toolResult("call-1", "ok"),
    ];
    const next = idleView([...history, returning, ...round], history.length, clock)!;
    expect(next.idle).toBe(true);
    expect(next.messages).toEqual([...first.messages, ...round]);
  });

  // The open view and the turns since it, after another large reply and a cold cache.
  const returnTo = (growth: number, size = 3_000) => {
    const history = session();
    const returning = userTurn("back after a day");
    const cold = clock + 24 * 60 * MINUTE;
    const first = idleView([...history, returning], history.length, cold)!;
    const grown = [
      ...history,
      returning,
      withContextHandoff(reply(A, "welcome back"), first.record!),
      ...Array.from({ length: growth }, (_, index) => exchange(A, 200 + index, size)).flat(),
    ];
    large(grown.at(-1)!);
    const again = idleView([...grown, userTurn("back again")], grown.length, cold + 60 * MINUTE);
    return { first, again };
  };

  it("replays the open view when a new one would save only the growth since it", () => {
    const { first, again } = returnTo(1, 500);
    expect(again?.idle).toBeUndefined();
    expect(again?.record).toBeUndefined();
    expect(again?.messages.slice(0, first.messages.length)).toEqual(first.messages);
  });

  it("opens a new view once the growth since the last one is worth cutting", () => {
    const { first, again } = returnTo(12);
    expect(again).toMatchObject({ idle: true, switched: false });
    expect(again?.messages[0]).not.toEqual(first.messages[0]);
  });

  it("keeps the whole history when a view would cut little of it", () => {
    // Just over the cap: the view would drop only the old exchange, about 9% of the history.
    const history = [
      userTurn("GOAL: keep the session cheap"),
      ...exchange(A, 0, 1_500),
      ...Array.from({ length: 23 }, (_, index) => exchange(A, 1 + index, 500)).flat(),
    ];
    large(history.at(-1)!);
    const later = clock + 24 * 60 * MINUTE;
    expect(idleView([...history, userTurn("back")], history.length, later)).toBeUndefined();
  });

  it.each([128_000, 200_000, 1_000_000, 2_000_000])(
    "never opens a view that saves less than 15% of the replayed history (%i-token window)",
    (contextTokens) => {
      const maxBytes = resolveHandoffMaxBytes({ contextTokens });
      const exchangeBytes = Math.ceil(maxBytes / 40);
      const bytes = (sent: readonly AgentMessage[]) => JSON.stringify(sent).length;
      for (const growthShare of [0.05, 0.2, 0.6]) {
        let now = clock + 24 * 60 * MINUTE;
        const history: AgentMessage[] = [
          userTurn("GOAL: keep the session cheap"),
          ...Array.from({ length: 120 }, (_, index) => exchange(A, index, exchangeBytes)).flat(),
        ];
        let opened = 0;
        let lastOpened = -2;
        for (let cycle = 0; cycle < 8; cycle++) {
          large(history.at(-1)!);
          const returning = userTurn(`return ${cycle}`);
          const params = {
            messages: [...history, returning],
            pendingStart: history.length,
            route: A,
            maxBytes,
            now,
            cacheLifetimeMs: lifetime,
            pointer: () => ({ sessionKey: "agent:main:idle", historyTool: true }),
            entryId: (message: AgentMessage) => `id-${Reflect.get(message, "timestamp")}`,
          };
          const view = selectView({ ...params, idleReturn: { minPromptTokens: 150_000 } });
          if (view?.idle) {
            const replay = selectView(params)?.messages ?? params.messages;
            expect(bytes(view.messages) * 100).toBeLessThanOrEqual(
              bytes(replay) * 85 + 100 * 4_096,
            );
            // Growth well below the 15% bar between two cold returns never pays for a new view.
            if (growthShare < 0.1) {
              expect(cycle - lastOpened).toBeGreaterThan(1);
            }
            opened++;
            lastOpened = cycle;
          }
          history.push(
            returning,
            view?.record
              ? withContextHandoff(reply(A, `answer ${cycle}`), view.record)
              : reply(A, `answer ${cycle}`),
          );
          const growth = Math.ceil((growthShare * maxBytes) / exchangeBytes);
          for (let index = 0; index < growth; index++) {
            history.push(...exchange(A, 1_000 + cycle * 100 + index, exchangeBytes));
          }
          now += 24 * 60 * MINUTE;
        }
        expect(opened).toBeGreaterThan(0);
      }
    },
  );
});

it("never gives a quoted scheduler notice the latest user pin under a tight cap", () => {
  const mirror = {
    ...reply("openclaw/delivery-mirror", "PAUSED_FLEET_JOB was paused."),
    openclawDeliveryMirror: { kind: "plugin-notice", pluginId: "cron", type: "system-notice" },
  };
  const history = [
    ...projectTranscriptForModel(
      [
        userTurn("GOAL: keep the fleet healthy"),
        ...Array.from({ length: 4 }, (_, index) => [
          userTurn(`filler ${index} ${"f".repeat(5_000)}`),
          reply("openai/gpt-5", `filler answer ${index} ${"g".repeat(5_000)}`),
        ]).flat(),
        userTurn(`LATEST REQUEST ${"r".repeat(3_000)}`),
        reply("openai/gpt-5", `LATEST ANSWER ${"a".repeat(8_000)}`),
        mirror,
      ],
      userTurn("Fix it"),
    ),
  ];
  const text = (messages: readonly AgentMessage[]) => JSON.stringify(messages);
  expect(text(history)).toContain("Scheduler notice shown to the user");
  const switched = selectNativeSwitchHistory({
    messages: history,
    route: "google/gemini-3",
    sessionKey: "agent:main:test",
    historyTool: true,
    contextTokens: 1_000_000,
    config: { agents: { defaults: { contextHandoff: { maxBytes: "10kb" } } } },
  });
  expect(switched?.record?.omitted).toBeGreaterThan(0);
  const kept = text(switched?.messages ?? []);
  expect(kept).toContain("GOAL: keep the fleet healthy");
  expect(kept).toContain("LATEST REQUEST");
});

it.each([
  ["subagent-completion", true],
  ["sessions-send-child-message", true],
  ["openclaw.system-note", true],
  ["cloud-workspace-recovery-failed", true],
  ["example-plugin.unknown-row", true],
  ["openclaw:turn-aborted", false],
  ["openclaw.sessions_yield", false],
  ["openclaw:shell-approval-outcome", false],
])("keeps a saved %s row without the oversized reply before it: %s", (customType, kept) => {
  const messages = [
    userTurn("start"),
    reply("openai/gpt-5", `OVERSIZED ${"a".repeat(30_000)}`),
    customRow(customType, "ROW TEXT"),
    userTurn("what happened?"),
  ];
  const sent = JSON.stringify(viewOf(messages, "google/gemini-3", 3)?.messages);
  expect(sent).not.toContain("OVERSIZED");
  expect(sent.includes("ROW TEXT")).toBe(kept);
});

it("keeps rows waiting for an answer when the reply before them fits only alone", () => {
  const messages = [
    userTurn("start"),
    reply("openai/gpt-5", `LONG REPLY ${"a".repeat(13_000)}`),
    customRow("subagent-completion", `FIRST REPORT ${"r".repeat(3_500)}`),
    customRow("subagent-completion", `SECOND REPORT ${"r".repeat(3_500)}`),
    userTurn("what happened?"),
  ];
  const sent = JSON.stringify(viewOf(messages, "google/gemini-3", 4)?.messages);
  expect(sent).toContain("FIRST REPORT");
  expect(sent).toContain("SECOND REPORT");
  expect(sent).not.toContain("LONG REPLY");
});

it("keeps a saved row without the oversized user message before it", () => {
  const messages = [
    userTurn("start"),
    reply("openai/gpt-5", "started"),
    userTurn(`OVERSIZED ${"q".repeat(30_000)}`),
    customRow("openclaw.runtime-context", "OVERSIZED CONTEXT"),
    customRow("subagent-completion", "REPORT"),
    userTurn("what happened?"),
  ];
  const sent = JSON.stringify(viewOf(messages, "google/gemini-3", 5)?.messages);
  expect(sent).not.toContain("OVERSIZED");
  expect(sent).toContain("REPORT");
});

it.each([
  ["between a scheduler notice and its answer", true],
  ["after an unanswered scheduler notice", false],
])("keeps a saved row %s", (_place, answered) => {
  const long = reply("openai/gpt-5", `LONG REPLY ${"a".repeat(16_000)}`);
  const notice = {
    ...reply("openclaw/delivery-mirror", `PAUSED JOB ${"n".repeat(4_000)}`),
    openclawDeliveryMirror: { kind: "plugin-notice", pluginId: "cron", type: "system-notice" },
  };
  const rows = [notice, customRow("subagent-completion", `REPORT ${"r".repeat(3_500)}`)];
  const history = [
    ...projectTranscriptForModel(
      [
        userTurn("start"),
        ...(answered ? [reply("openai/gpt-5", "started"), ...rows] : [long, ...rows]),
        ...(answered ? [userTurn("Fix it"), long] : []),
      ],
      userTurn("next"),
    ),
  ];
  const sent = JSON.stringify(viewOf(history, "google/gemini-3")?.messages);
  expect(sent).toContain("Scheduler notice shown to the user");
  expect(sent).toContain("REPORT");
  expect(sent.includes("Fix it")).toBe(answered);
  expect(sent).not.toContain("LONG REPLY");
});

it("keeps the latest reply ahead of a row it already answered", () => {
  const messages = [
    userTurn("start"),
    reply("openai/gpt-5", "started"),
    customRow("subagent-completion", `REPORT ${"r".repeat(7_500)}`),
    userTurn("what happened?"),
    reply("openai/gpt-5", `LONG REPLY ${"a".repeat(13_000)}`),
    userTurn("next"),
  ];
  const sent = JSON.stringify(viewOf(messages, "google/gemini-3", 5)?.messages);
  expect(sent).toContain("LONG REPLY");
  expect(sent).not.toContain("REPORT");
});

it("keeps a normal message's saved context in that message's group", () => {
  const messages = [
    userTurn("first"),
    reply("openai/gpt-5", "short"),
    userTurn(`EARLIER ${"q".repeat(30_000)}`),
    customRow("openclaw.runtime-context", "EARLIER CONTEXT"),
    reply("openai/gpt-5", "done"),
    userTurn("latest"),
    customRow("openclaw.runtime-context", "LATEST CONTEXT"),
    reply("openai/gpt-5", "done again"),
    userTurn("next"),
  ];
  const sent = JSON.stringify(viewOf(messages, "google/gemini-3", 8)?.messages);
  expect(sent).not.toContain("EARLIER");
  expect(sent).toContain("LATEST CONTEXT");
});

it("sends a mid-turn message together with the context saved just before it", () => {
  const messages = [
    userTurn("start"),
    reply("openai/gpt-5", `OVERSIZED ${"a".repeat(30_000)}`),
    customRow("openclaw.runtime-context", "STEERING CONTEXT"),
    userTurn("STEERED MESSAGE"),
    reply("openai/gpt-5", "done"),
    userTurn("next"),
  ];
  const sent = JSON.stringify(viewOf(messages, "google/gemini-3", 5)?.messages);
  expect(sent).toContain("STEERED MESSAGE");
  expect(sent).toContain("STEERING CONTEXT");
});
