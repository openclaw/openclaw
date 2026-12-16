import { describe, expect, it } from "vitest";
import {
  buildSessionContext,
  projectSessionEntryMessage,
} from "../../../packages/agent-core/src/harness/session/session.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { filterHeartbeatTranscriptArtifacts } from "../../auto-reply/heartbeat-filter.js";
import { isIndexedSessionEntry } from "../../config/sessions/session-entry-codec.js";
import { projectSessionModelContext } from "../../config/sessions/session-model-context-read.js";
import type { ContextEntry } from "../../config/sessions/session-model-context-window.js";
import { normalizeAssistantReplayContent } from "../embedded-agent-runner/replay-history-sanitization.js";
import { estimateLlmBoundaryTokenPressure } from "../embedded-agent-runner/run/preemptive-compaction.js";
import { resolveEmbeddedSessionContextLimits } from "../embedded-agent-runner/run/session-context-limits.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import {
  type ContextHandoffRecord,
  handoffMaxBytes,
  mayUseSwitchView,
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

it("keeps the same handoff when a bounded branch reload moves past the pinned goal", () => {
  const goal = userTurn("original goal");
  const entries: ContextEntry[] = [];
  const push = (message: AgentMessage) => {
    const seq = entries.length;
    entries.push({
      type: "message",
      seq,
      id: `id-${Reflect.get(message, "timestamp")}`,
      parentId: entries.at(-1)?.id ?? null,
      timestamp: new Date(clock).toISOString(),
      message,
    });
  };
  push(goal);
  entries.push({
    type: "custom_message",
    seq: 1,
    id: `id-${clock}`,
    parentId: entries[0]!.id,
    timestamp: new Date(clock++).toISOString(),
    customType: "openclaw.runtime-context",
    content: "original context",
    display: false,
  });
  push(Object.assign(userTurn("late attachment"), { __openclaw: { lateMedia: true } }));
  for (let i = 0; i < 30; i++) {
    exchange(A, i).forEach(push);
  }
  const reload = (branch: ContextEntry[]) => {
    const context = projectSessionModelContext(
      {
        header: { type: "session", id: "handoff", version: 4 },
        entries: structuredClone(branch),
        version: { generation: null, rawSeq: branch.length, updatedAt: clock },
        readModelEntries: (requests) => new Map(requests.map(({ entry }) => [entry, entry])),
        readModelEntrySizes: (requests) => new Map(requests.map(({ entry }) => [entry, 100])),
      },
      { maxBytes: 6400, maxEvents: 100, handoffRoute: B },
    );
    return context.events
      .filter(isIndexedSessionEntry)
      .flatMap((entry) => projectSessionEntryMessage(entry) ?? []);
  };
  const original = viewOf(reload(entries), B)!;
  expect(JSON.stringify(original.messages[1])).toContain("original goal");
  expect(JSON.stringify(original.messages[2])).toContain("original context");
  expect(JSON.stringify(original.messages[3])).toContain("late attachment");
  push(userTurn("switch"));
  push(withContextHandoff(reply(B, "answer"), original.record!));
  for (let i = 0; i < 10; i++) {
    exchange(B, i).forEach(push);
    const replay = viewOf(reload(entries), B)!;
    expect(replay.messages.slice(0, original.messages.length)).toEqual(original.messages);
  }
  const rewind = entries.slice();
  push(withContextHandoff(reply(B, "after idle"), { idle: true, omitted: 10 }));
  expect(reload(entries)).not.toContainEqual(goal);
  entries.pop();
  for (const skipped of [
    Object.assign(reply(A, ""), { stopReason: "error", content: [] }),
    Object.assign(reply(A, "NO_REPLY"), { stopReason: "aborted" }),
    Object.assign(reply(A, ""), {
      stopReason: "length",
      content: [{ type: "thinking", thinking: "no visible result" }],
    }),
  ]) {
    push(skipped);
    expect(reload(entries)).toContainEqual(goal);
    entries.pop();
  }
  push(Object.assign(reply(A, "visible partial answer"), { stopReason: "length" }));
  expect(reload(entries)).not.toContainEqual(goal);
  entries.pop();
  const firstKept = entries[0]!;
  entries.push({
    type: "compaction",
    seq: entries.length,
    id: "compact",
    parentId: entries.at(-1)!.id,
    timestamp: new Date(clock++).toISOString(),
    summary: "current summary",
    tokensBefore: 10000,
    firstKeptEntryId: firstKept.id,
  });
  expect(reload(entries)).not.toContainEqual(goal);
  expect(viewOf(reload(rewind), B)!.messages.slice(0, original.messages.length)).toEqual(
    original.messages,
  );
  expect(reload(rewind.slice(2))).not.toContainEqual(goal);
});

function projectWindow(
  branch: AgentMessage[],
  maxEvents: number,
  entryId = (message: AgentMessage) => `id-${Reflect.get(message, "timestamp")}`,
  route = B,
) {
  const entries: ContextEntry[] = branch.map((message, seq) => ({
    type: "message",
    message,
    seq,
    id: entryId(message),
    parentId: seq ? entryId(branch[seq - 1]!) : null,
    timestamp: new Date(clock).toISOString(),
  }));
  const context = projectSessionModelContext(
    {
      header: { type: "session", id: "cutoff", version: 4 },
      entries,
      version: { generation: null, rawSeq: entries.length - 1, updatedAt: clock },
      readModelEntries: (requests) => new Map(requests.map(({ entry }) => [entry, entry])),
      readModelEntrySizes: (requests) => new Map(requests.map(({ entry }) => [entry, 100])),
    },
    {
      ...resolveEmbeddedSessionContextLimits({
        provider: route.split("/")[0],
        modelId: route.split("/")[1],
      }),
      maxBytes: 6400,
      maxEvents,
    },
  );
  return context.events
    .filter(isIndexedSessionEntry)
    .flatMap((entry) => projectSessionEntryMessage(entry) ?? []);
}

it.each(["silent reply", "heartbeat"])(
  "keeps the last visible exchange before a filtered %s",
  (kind) => {
    const visible = exchange(A, 1, 20);
    if (kind === "heartbeat") {
      visible[0] = userTurn("R".repeat(80000));
    }
    const history = [
      userTurn("goal"),
      Object.assign(userTurn("attached"), { __openclaw: { lateMedia: true } }),
      reply(A, "older"),
      ...visible,
      Object.assign(
        userTurn(kind === "heartbeat" ? "[OpenClaw heartbeat poll]" : "R".repeat(80000)),
        { idempotencyKey: "large" },
      ),
      reply(A, kind === "heartbeat" ? "HEARTBEAT_OK" : "NO_REPLY"),
    ];
    const view = (recorded: AgentMessage[]) => {
      const messages = filterHeartbeatTranscriptArtifacts(
        normalizeAssistantReplayContent(recorded),
      );
      return selectView({
        messages,
        recorded,
        pendingStart: messages.length,
        route: B,
        maxBytes: 20000,
        now: clock,
        cacheLifetimeMs: lifetime,
        pointer: () => ({ sessionKey: "s", historyTool: false }),
        entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
      });
    };
    const original = view(history)!;
    const reloaded = projectWindow(
      [
        ...history,
        Object.assign(userTurn("switch"), { idempotencyKey: "next" }),
        withContextHandoff(reply(B, "answer"), original.record!),
      ],
      6,
    );
    expect(reloaded.slice(0, 2)).toEqual(visible);
    const sent = view(reloaded)?.messages;
    expect(JSON.stringify(sent?.[0])).toContain("[OpenClaw context handoff]");
    expect(JSON.stringify(sent)).not.toContain("R".repeat(80000));
  },
);

it("does not revive a handoff on a reply kept as reset history", () => {
  const entries: ContextEntry[] = [];
  const push = (message: AgentMessage) =>
    entries.push({
      type: "message",
      message,
      seq: entries.length,
      id: `id-${Reflect.get(message, "timestamp")}`,
      parentId: entries.at(-1)?.id ?? null,
      timestamp: new Date(clock).toISOString(),
    });
  push(userTurn("goal"));
  push(reply(A, "earlier"));
  push(userTurn("more"));
  entries.push({
    type: "custom_message",
    seq: 3,
    id: "context",
    parentId: entries.at(-1)!.id,
    timestamp: new Date(clock++).toISOString(),
    customType: "openclaw.runtime-context",
    content: "x".repeat(25000),
    display: false,
  });
  push(reply(A, "answer"));
  const original = viewOf(buildSessionContext(entries).messages, B)!;
  push(userTurn("switch"));
  push(withContextHandoff(reply(B, "after"), original.record!));
  entries.push({
    type: "reset",
    reason: "reset",
    seq: entries.length,
    id: "reset",
    parentId: entries.at(-1)!.id,
    firstKeptEntryId: entries[0]!.id,
    timestamp: new Date(clock++).toISOString(),
  });
  const retained = buildSessionContext(entries).messages;
  expect(retained.at(-1)).toMatchObject({ __openclaw: { contextHandoff: original.record } });
  expect(viewOf(retained, B)).toBeUndefined();
});

it("keeps the ordinary window when a warm model returns to a different model's handoff", () => {
  const history = [
    userTurn("goal"),
    reply(A, "x".repeat(25000)),
    ...exchange(A, 1, 20),
    ...exchange(A, 2, 20),
  ];
  const switched = viewOf(history, B)!;
  const branch = [
    ...history,
    userTurn("switch"),
    withContextHandoff(reply(B, "answer"), switched.record!),
  ];
  const warm = projectWindow(branch, 6, undefined, A);
  expect(viewOf(warm, A)).toBeUndefined();
  expect(warm).toEqual(branch.slice(-6));
  expect(projectWindow(branch, 6, undefined, B)[0]).toEqual(history[0]);
});

it("keeps both segments of the previous request when the goal would displace one", () => {
  const segments = [userTurn("first segment"), userTurn("second segment")];
  const history = [
    userTurn("goal"),
    reply(A, "x".repeat(25000)),
    ...segments,
    reply(A, "visible answer"),
  ];
  const handoff = viewOf(history, B)!;
  const reloaded = projectWindow(
    [...history, userTurn("switch"), withContextHandoff(reply(B, "answer"), handoff.record!)],
    5,
  );
  expect(reloaded.slice(0, 2)).toEqual(segments);
});

it("keeps the preceding exchange when a mixed fallback uses the last four slots", () => {
  const history = [
    userTurn("goal"),
    Object.assign(userTurn("attachment"), { __openclaw: { lateMedia: true } }),
    reply(A, "x".repeat(25000)),
    ...exchange(A, 1, 25000),
  ];
  const pending = [
    userTurn("fallback request"),
    reply(A, "work", "done"),
    toolResult("done", "ok"),
  ];
  const first = viewOf([...history, ...pending], B, history.length)!;
  const reloaded = projectWindow(
    [...history, ...pending, withContextHandoff(reply(B, "answer"), first.record!)],
    6,
  );
  expect(reloaded.slice(0, 2)).toEqual(history.slice(-2));
  expect(reloaded.slice(2, 5)).toEqual(pending);
  expect(JSON.stringify(viewOf(reloaded, B)?.messages[0])).toContain("[OpenClaw context handoff]");
});

it.each([
  [20000, 32000, 1],
  [32000, 20000, 3],
])("lists only omitted lookup IDs when the cap changes from %i to %i", (before, after, omitted) => {
  const entryId = (message: AgentMessage) => `id-${Reflect.get(message, "timestamp")}`;
  const history = [
    userTurn("goal"),
    reply(A, "x".repeat(50000)),
    ...exchange(A, 1, 25000),
    ...exchange(A, 2, 20),
  ];
  const view = (messages: AgentMessage[], maxBytes: number) =>
    selectView({
      messages,
      pendingStart: messages.length,
      route: B,
      now: clock,
      cacheLifetimeMs: lifetime,
      entryId,
      maxBytes,
      pointer: () => ({ sessionKey: "s", historyTool: true }),
    });
  const first = view(history, before)!;
  const reloaded = projectWindow(
    [...history, userTurn("switch"), withContextHandoff(reply(B, "answer"), first.record!)],
    7,
  );
  const replay = view(reloaded, after)!;
  expect(replay.omitted).toBe(omitted);
  expect(JSON.stringify(replay.messages[0])).toContain(
    `Newest omitted messageIds: ${history
      .slice(1, 1 + omitted)
      .map(entryId)
      .join(", ")}.`,
  );
});

it.each([false, true])(
  "keeps the newest eight omitted IDs when a lower cap drops the pinned goal (assistant first: %s)",
  (assistantFirst) => {
    const entryId = (message: AgentMessage) => `id-${Reflect.get(message, "timestamp")}`;
    const history = [
      ...(assistantFirst ? [reply(A, "leading")] : []),
      userTurn("G".repeat(25000)),
      reply(A, "old"),
      ...Array.from({ length: assistantFirst ? 3 : 4 }, (_, i) =>
        exchange(A, i, i === (assistantFirst ? 2 : 3) ? 50000 : 20),
      ).flat(),
      ...exchange(A, 4, 20),
    ];
    const view = (messages: AgentMessage[], maxBytes: number) =>
      selectView({
        messages,
        pendingStart: messages.length,
        route: B,
        now: clock,
        cacheLifetimeMs: lifetime,
        entryId,
        maxBytes,
        pointer: () => ({ sessionKey: "s", historyTool: true }),
      });
    const first = view(history, 32000)!;
    const reloaded = projectWindow(
      [...history, userTurn("switch"), withContextHandoff(reply(B, "answer"), first.record!)],
      5,
    );
    const replay = view(reloaded, 20000)!;
    expect(replay.omitted).toBe(history.length - 2);
    expect(JSON.stringify(replay.messages[0])).toContain(
      `Newest omitted messageIds: ${history.slice(-10, -2).map(entryId).join(", ")}.`,
    );
  },
);

it("lists formerly included messages when the event window loses an exchange", () => {
  const history = [
    userTurn("goal"),
    reply(A, "x".repeat(25000)),
    ...exchange(A, 1, 20),
    ...exchange(A, 2, 20),
  ];
  const first = viewOf(history, B)!;
  expect(first.omitted).toBe(1);
  const branch = projectWindow(
    [...history, userTurn("switch"), withContextHandoff(reply(B, "answer"), first.record!)],
    5,
  );
  const replay = viewOf(branch, B)!;
  expect(replay.omitted).toBe(3);
  const ids = history.slice(1, 4).map((message) => `id-${Reflect.get(message, "timestamp")}`);
  expect(JSON.stringify(replay.messages[0])).toContain(
    `Newest omitted messageIds: ${ids.join(", ")}.`,
  );
});

it("keeps the packing allowance when fewer lookup IDs are rendered than reserved", () => {
  const entryId = (message: AgentMessage) =>
    String(Reflect.get(message, "timestamp")).padStart(36, "0");
  const history = [
    userTurn("goal"),
    reply(A, "a".repeat(25000)),
    userTurn("middle"),
    reply(A, "a".repeat(18950)),
    userTurn("last"),
    reply(A, "a".repeat(20)),
  ];
  const view = (messages: AgentMessage[]) =>
    selectView({
      messages,
      pendingStart: messages.length,
      route: B,
      now: clock,
      cacheLifetimeMs: lifetime,
      entryId,
      maxBytes: 20000,
      pointer: () => ({ sessionKey: "s", historyTool: true }),
    });
  const first = view(history)!;
  expect(first.omitted).toBe(3);
  const reloaded = projectWindow(
    [...history, userTurn("switch"), withContextHandoff(reply(B, "answer"), first.record!)],
    7,
    entryId,
  );
  expect(view(reloaded)?.messages.slice(0, first.messages.length)).toEqual(first.messages);
});

it.each([true, false])(
  "keeps the original pointer after the remaining history fits the cap (lookup: %s)",
  (historyTool) => {
    const history = [userTurn("old goal"), reply(A, "x".repeat(25000)), ...exchange(A, 1, 20)];
    const view = (messages: AgentMessage[]) =>
      selectView({
        messages,
        pendingStart: messages.length,
        route: B,
        maxBytes: 20000,
        now: clock,
        cacheLifetimeMs: lifetime,
        pointer: () => ({ sessionKey: "agent:main:switch", historyTool }),
        entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
      });
    const first = view(history)!;
    const reloaded = projectWindow(
      [...history, userTurn("switch"), withContextHandoff(reply(B, "answer"), first.record!)],
      5,
    );
    expect(view(reloaded)?.messages.slice(0, first.messages.length)).toEqual(first.messages);
  },
);

it.each(["late media", "runtime context"])(
  "does not attach another request's %s to a recovered goal",
  (kind) => {
    const goal = userTurn("old goal");
    const caption = userTurn("caption");
    const attachment: AgentMessage =
      kind === "late media"
        ? Object.assign(userTurn("attached"), { __openclaw: { lateMedia: true } })
        : {
            role: "custom",
            customType: "openclaw.runtime-context",
            content: "attached",
            display: false,
            timestamp: clock++,
          };
    const history = [
      goal,
      reply(A, "x".repeat(25000)),
      caption,
      attachment,
      reply(A, "y".repeat(25000)),
      ...exchange(A, 1),
    ];
    const handoff = viewOf(history, B)!;
    const branch = [
      ...history,
      userTurn("switch"),
      withContextHandoff(reply(B, "answer"), handoff.record!),
    ];
    const messages = projectWindow(branch, 7);
    expect(viewOf(messages, B)?.messages.slice(1, 3)).toEqual([caption, attachment]);
  },
);

it("keeps private context IDs in the goal anchor but out of lookup guidance", () => {
  const context = (): AgentMessage => ({
    role: "custom",
    customType: "openclaw.runtime-context",
    content: "runtime",
    display: false,
    timestamp: clock++,
  });
  const goal = userTurn("goal");
  const carrier = context();
  const history = [
    goal,
    carrier,
    ...Array.from({ length: 20 }, (_, i) => [
      userTurn(`q${i}`),
      context(),
      reply(A, "x".repeat(3000)),
    ]).flat(),
  ];
  const view = selectView({
    messages: history,
    pendingStart: history.length,
    route: B,
    maxBytes: 20000,
    now: clock,
    cacheLifetimeMs: lifetime,
    pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
    entryId: (message) => `${message.role}-${Reflect.get(message, "timestamp")}`,
  });
  expect(view?.record?.anchor?.goalEntryIds).toEqual([
    `user-${Reflect.get(goal, "timestamp")}`,
    `custom-${Reflect.get(carrier, "timestamp")}`,
  ]);
  const pointer = JSON.stringify(view?.messages[0]);
  expect(pointer).toContain("Newest omitted messageIds");
  expect(pointer).not.toContain("custom-");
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
  for (const cap of [6, 7]) {
    const bounded = projectWindow(next, cap);
    expect(bounded).toEqual(next.slice(-cap));
    expect(viewOf(bounded, B)).toBeUndefined();
  }
  for (const cap of [8, 9, 10, 11, 12]) {
    const bounded = projectWindow(next, cap);
    expect(view(bounded).messages.slice(0, first.messages.length)).toEqual(first.messages);
    expect(viewOf(bounded, B)).toBeUndefined();
  }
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
    expect(first.record).toEqual({ omitted: first.omitted, idle: true });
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
});
