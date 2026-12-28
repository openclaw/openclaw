// @vitest-environment node

import { beforeEach, expect, it } from "vitest";
import {
  localParticipantIdentityKey,
  sessionParticipantIdentityKey,
} from "../../lib/chat/sender-label.ts";
import { groupMessages } from "./chat-thread-grouping.ts";
import { createProps } from "./chat-thread.test-support.ts";
import { buildCachedChatItems, resetChatThreadState } from "./chat-thread.ts";
import { compileTranscriptSearch } from "./chat-transcript-query.ts";

type Props = Parameters<typeof buildCachedChatItems>[0];
type Fields = Record<string, unknown>;
function makeMessage(role: string, content: unknown, timestamp: number, fields: Fields) {
  return { role, content, timestamp, ...fields };
}
const userMessage = (content: string, timestamp: number, fields: Fields = {}) =>
  makeMessage("user", content, timestamp, fields);
const assistantMessage = (content: unknown, timestamp: number, fields: Fields = {}) =>
  makeMessage("assistant", content, timestamp, fields);
function namedPrompt(
  content: string,
  timestamp: number,
  id: string,
  name: string,
  metadata: Record<string, unknown> = {},
) {
  return userMessage(content, timestamp, {
    __openclaw: { senderId: id, senderName: name, ...metadata },
  });
}
function observedSender(accountId: string, reversed = false) {
  const identity = {
    type: "observation",
    pluginId: "slack",
    accountId,
    senderKind: "human",
    id: "alice",
  };
  const senderIdentity = reversed
    ? Object.fromEntries(Object.entries(identity).toReversed())
    : identity;
  return { senderId: "alice", senderIdentity };
}
function profilePrompt(...args: Parameters<typeof namedPrompt>) {
  const [content, timestamp, id, name, metadata] = args;
  return namedPrompt(content, timestamp, id, name, {
    senderIdentity: { type: "profile", id },
    ...metadata,
  });
}
function queuedPrompt(id: string, message: Record<string, unknown>, acceptedAt: number) {
  return { id, runId: id, acceptedAt, state: "queued" as const, message };
}
function boundary(label: string, searchOpen: boolean, fields: Fields, recipient?: string) {
  return {
    boundary: label,
    searchOpen,
    recipient,
    message: { role: "assistant", content: label, timestamp: searchOpen ? 1002 : 1006, ...fields },
  };
}
function sender(senderId = "alice", fields: Fields = {}) {
  return { senderId, senderName: senderId === "alice" ? "Alice" : "Bob", ...fields };
}
const profileKey = (id: string) => sessionParticipantIdentityKey({ type: "profile", id });
function senderCase(
  label: string,
  senders: Record<string, unknown>[],
  shared?: boolean,
  people: string[] = [],
) {
  return { case: label, senders, shared, people };
}
function messageGroups(props: Partial<Props>) {
  return buildCachedChatItems(createProps(props)).filter((item) => item.kind === "group");
}
const assistantGroups = (props: Partial<Props>) =>
  messageGroups(props).filter((group) => group.role === "assistant");
const forwarded = { provenance: { kind: "inter_session", sourceTool: "sessions_send" } };
const projected = { senderSession: { sessionKey: "agent:other:main", agentId: "other" } };
beforeEach(() => resetChatThreadState());
it("does not treat a search-hidden source as a displayed adjacent message", () => {
  const groups = assistantGroups({
    searchOpen: true,
    searchQuery: compileTranscriptSearch("matching answer"),
    messages: [
      userMessage("First request", 1000, { __openclaw: { id: "first-prompt" } }),
      assistantMessage("Earlier answer", 1001, { __openclaw: { id: "earlier-answer" } }),
      userMessage("Latest request", 1002, { __openclaw: { id: "latest-prompt" } }),
      assistantMessage("The matching answer", 1003, { __openclaw: { id: "matching-answer" } }),
    ],
  });
  expect(groups).toHaveLength(1);
  expect(groups[0]?.replyPreviousMessageId).toBeUndefined();
});
it.each([
  boundary("sender-less user", false, { role: "user" }),
  boundary("Ping", false, {
    role: "user",
    provenance: { kind: "internal_system", sourceTool: "hook" },
  }),
  boundary("Automation repair request", false, {
    role: "user",
    provenance: { kind: "internal_system", sourceTool: "cron_failure_repair" },
  }),
  boundary("[System] Scheduled report", false, {
    role: "user",
    provenance: { kind: "internal_system", sourceTool: "cron" },
    __openclaw: { idempotencyKey: "system-run:user" },
  }),
  boundary("forwarded input", false, {
    senderSession: { sessionKey: "agent:other:main" },
    ...forwarded,
  }),
  boundary("human prompt", true, { role: "user", __openclaw: sender("bob") }, "Bob"),
  boundary("forwarded input", true, {
    senderLabel: "Forwarded from main",
    ...forwarded,
  }),
  boundary("projected source", true, projected),
  boundary("cron delivery", true, {
    senderLabel: "Daily report",
    provenance: {
      kind: "internal_system",
      sourceTool: "cron",
      jobId: "daily",
      runId: "cron-run",
      sourceSessionKey: "agent:main:cron:daily",
    },
  }),
  boundary("projected turn", true, {
    __openclaw: { turnBoundary: true },
  }),
])("attributes $boundary prompts (search=$searchOpen)", ({ message, recipient, searchOpen }) => {
  const alice = namedPrompt("Alice asks", 1000, "alice", "Alice");
  const followUp = namedPrompt("Bob follows up", 1003, "bob", "Bob");
  const groups = messageGroups({
    searchOpen,
    searchQuery: compileTranscriptSearch("Rollout"),
    replyPeople: searchOpen ? ["alice", "bob"].map((id) => profileKey(id)) : undefined,
    messages: searchOpen
      ? [
          alice,
          assistantMessage("Rollout started", 1001),
          message,
          assistantMessage("Rollout done", 1003),
        ]
      : [
          alice,
          assistantMessage("For Alice", 1001),
          namedPrompt("Bob asks", 1002, "bob", "Bob"),
          followUp,
          assistantMessage("For Bob", 1004),
          message,
          assistantMessage("After boundary", 1007),
        ],
  });
  if (searchOpen) {
    expect(groups.map((group) => [group.messages.length, group.replyToSender?.name])).toEqual([
      [1, "Alice"],
      [1, recipient],
    ]);
  } else {
    const replies = groups.filter((group) => group.role === "assistant");
    expect(replies[0]).toMatchObject({
      replyToSender: { id: "alice", name: "Alice" },
      replyToMessage: { message: alice },
    });
    const bob = groups.find((group) => group.role === "user" && group.sender?.id === "bob");
    expect(bob?.messages).toHaveLength(2);
    expect(replies[1]).toMatchObject({
      replyToSender: { id: "bob", name: "Bob" },
      replyToMessage: { message: followUp, key: bob?.messages.at(-1)?.key },
    });
    const last = replies.at(-1);
    expect([last?.replyToSender, last?.replyToMessage]).toEqual([undefined, undefined]);
  }
});

it.each(["human", "forwarded", "projected source"] as const)(
  "keeps tool results across a hidden %s boundary",
  (kind) => {
    const narration = { type: "text", text: "Rollout started" };
    const call = { type: "tool_call", id: "reused", name: "custom", arguments: {} };
    const invocation = assistantMessage([narration, call], 1000);
    const separator =
      kind === "human"
        ? userMessage("New request", 1001)
        : assistantMessage("Forwarded request", 1001, kind === "forwarded" ? forwarded : projected);
    const result = makeMessage("toolResult", "Rollout result", 1002, {
      toolCallId: "reused",
      toolName: "custom",
    });
    const sources = messageGroups({
      messages: [invocation, separator, result],
      searchOpen: true,
      searchQuery: compileTranscriptSearch("Rollout"),
    }).flatMap((group) => group.messages);
    expect(sources.map((source) => source.message)).toEqual([
      { ...invocation, content: [narration] },
      { ...invocation, content: [call] },
      result,
    ]);
  },
);

it.each(["pending", "local"] as const)(
  "uses only live input custody across hidden %s prompts",
  (source) => {
    const local = source === "local";
    const prompt = namedPrompt("Please resume", 1002, "bob", "Bob", { id: "pending:bob" });
    const groups = messageGroups({
      searchOpen: true,
      searchQuery: compileTranscriptSearch("Rollout"),
      replyLocalPerson: local ? localParticipantIdentityKey("viewer") : undefined,
      messages: [
        namedPrompt("Rollout plan?", 1000, local ? "bob" : "alice", local ? "Bob" : "Alice"),
        assistantMessage("Rollout started", 1001),
        assistantMessage(
          "Rollout resumed",
          1003,
          local ? { __openclaw: { id: "recovered", seq: 3, runId: "local-run" } } : {},
        ),
      ],
      queue: local
        ? [
            {
              id: "local",
              text: "Please resume",
              createdAt: 1002,
              sendRunId: "local-run",
              sendState: "waiting-reconnect",
              sendAttempts: 1,
            },
          ]
        : [],
      pendingInputs: local
        ? undefined
        : [{ id: "bob", acceptedAt: 1002, state: "interrupted", message: prompt }],
    });
    const replies = groups.filter((group) => group.role === "assistant");
    expect(replies.map((group) => [group.messages.length, group.replyToSender?.name])).toEqual(
      local
        ? [
            [1, "Bob"],
            [1, undefined],
          ]
        : [[2, undefined]],
    );
    if (local) {
      expect(replies[1]).toMatchObject({
        replyShared: true,
        replyTurnSource: { key: "msg:send:local-run:0" },
      });
    } else {
      expect(replies[0]?.replyTurnSource?.message).not.toBe(prompt);
      expect(groups.some((group) => group.messages.some((entry) => entry.message === prompt))).toBe(
        false,
      );
    }
  },
);

it.each(["stream", "group"] as const)("does not borrow a human prompt for a wake %s", (kind) => {
  const messages = [
    namedPrompt("Status?", 1, "alice", "Alice", { idempotencyKey: "human:user" }),
    assistantMessage("Ready", 2, { __openclaw: { runId: "human" } }),
  ];
  const items = buildCachedChatItems(
    createProps({
      replyPeople: [profileKey("bob")],
      messages,
      ...(kind === "stream"
        ? { runId: "wake", stream: "Scheduled check", streamStartedAt: 3 }
        : { messages: [...messages, assistantMessage("Scheduled check", 3, { runId: "wake" })] }),
    }),
  );
  const wake = items.find((item) => item.kind === kind && item.runId === "wake");
  expect(wake).toBeDefined();
  expect(wake).not.toHaveProperty("replyToSender");
  expect(wake).not.toHaveProperty("replyToMessage");
});

it.each(["exec", "restart", "subagent"])(
  "keeps the human prompt for a %s continuation",
  (source) => {
    const prompt = namedPrompt("Status?", 1, "alice", "Alice", { idempotencyKey: "human:user" });
    const replies = assistantGroups({
      replyPeople: [profileKey("bob")],
      messages: [
        prompt,
        assistantMessage("Done", 2, { __openclaw: { runId: "resume", continuation: { source } } }),
        assistantMessage("Independent update", 3, { runId: "wake" }),
        namedPrompt("Next?", 4, "bob", "Bob", { idempotencyKey: "next:user" }),
        assistantMessage("Late update", 5, { runId: "resume" }),
      ],
    });
    expect(
      replies.map((reply) => [reply.replyToSender?.name, reply.replyToMessage?.message]),
    ).toEqual([
      ["Alice", prompt],
      [undefined, undefined],
      [undefined, undefined],
    ]);
  },
);

it.each(["exec", "restart"] as const)(
  "attributes a direct %s stream before persistence",
  (liveContinuation) => {
    const prompt = namedPrompt("Status?", 1, "alice", "Alice", { idempotencyKey: "ask:user" });
    const props = createProps({
      messages: [prompt, assistantMessage("Checking", 2, { runId: "ask" })],
      replyPeople: [profileKey("bob")],
      runId: "resume",
      stream: "Done",
      streamStartedAt: 3,
    });
    const stream = (input: Props) =>
      buildCachedChatItems(input).find((item) => item.kind === "stream");
    expect(stream(props)?.replyToSender).toBeUndefined();
    expect(stream({ ...props, liveContinuation })).toMatchObject({
      replyToSender: { name: "Alice" },
      replyToMessage: { message: prompt },
    });
  },
);

it("keeps the original prompt when the continuation is on hidden commentary", () => {
  const prompt = namedPrompt("Status?", 1, "alice", "Alice", { idempotencyKey: "ask:user" });
  const replies = assistantGroups({
    persistCommentary: false,
    replyPeople: [profileKey("bob")],
    messages: [
      prompt,
      assistantMessage("Checking", 2, {
        __openclaw: { runId: "resume", turnBoundary: true, continuation: { source: "exec" } },
        openclawStreamFallback: { source: "segment", itemId: "step", replacementText: "Checking" },
      }),
      assistantMessage("Done", 3, { runId: "resume" }),
    ],
  });
  expect(replies).toMatchObject([
    { replyToSender: { name: "Alice" }, replyToMessage: { message: prompt } },
  ]);
});

it("follows chained handoffs to the original prompt live and after reload", () => {
  const prompt = namedPrompt("Check?", 1, "alice", "Alice", { idempotencyKey: "ask:user" });
  const messages = [
    prompt,
    assistantMessage("Checking", 2, { __openclaw: { runId: "h1", handoffSourceRunId: "ask" } }),
    namedPrompt("Other question", 3, "bob", "Bob", { idempotencyKey: "other:user" }),
  ];
  const live = buildCachedChatItems(
    createProps({
      messages,
      runId: "h2",
      liveHandoffSourceRunId: "h1",
      stream: "Finishing",
      streamStartedAt: 4,
    }),
  ).find((item) => item.kind === "stream");
  const final = assistantGroups({
    messages: [
      ...messages,
      assistantMessage("Done", 4, { __openclaw: { runId: "h2", handoffSourceRunId: "h1" } }),
    ],
  }).at(-1);
  expect([live?.replyToMessage?.message, final?.replyToMessage?.message]).toEqual([prompt, prompt]);
});

it.each(["subagent", "exec", "restart"])(
  "keeps handoffs after %s within the original turn",
  (source) => {
    const prompt = namedPrompt("Check?", 1, "alice", "Alice", { idempotencyKey: "ask:user" });
    const resumed = assistantMessage("Checking", 2, {
      __openclaw: {
        runId: "settle",
        continuation: { source },
        turnBoundary: source !== "subagent",
      },
    });
    const other = namedPrompt("Next?", 3, "bob", "Bob", { idempotencyKey: "other:user" });
    const runId = "followup";
    const final = assistantMessage("Done", 4, {
      __openclaw: { runId, handoffSourceRunId: "settle" },
    });
    for (const messages of [
      [prompt, resumed],
      [prompt, resumed, other],
    ]) {
      const props = { messages, replyPeople: [profileKey("bob")] };
      const live = createProps({
        ...props,
        runId,
        liveHandoffSourceRunId: "settle",
        stream: "Finishing",
        streamStartedAt: 4,
      });
      const saved = createProps({ ...props, messages: [...messages, final] });
      for (const input of [live, saved]) {
        const items = buildCachedChatItems(input);
        expect(
          items.filter((item) => item.kind === "notice" && item.handoffBoundary),
        ).toMatchObject([{ timestamp: 2 }]);
        const reply = items.findLast((item) => item.kind === "stream" || item.kind === "group");
        expect(reply).toMatchObject({ kind: input === live ? "stream" : "group", runId });
        expect
          .soft([reply?.replyToSender?.name, reply?.replyToMessage?.message])
          .toEqual(messages.includes(other) ? [undefined, undefined] : ["Alice", prompt]);
      }
    }
  },
);

it.each([true, false])("keeps a resumed run's reply after activity (tools=%s)", (showToolCalls) => {
  const prompt = namedPrompt("Status?", 1, "alice", "Alice", { idempotencyKey: "human:user" });
  const runId = "resume";
  const messages = [
    prompt,
    assistantMessage("Checking", 2, { runId: "human", stopReason: "stop" }),
    assistantMessage([{ type: "toolCall", id: "check", name: "exec", arguments: {} }], 3, {
      stopReason: "toolUse",
      __openclaw: { runId, turnBoundary: true, continuation: { source: "exec" } },
    }),
    makeMessage("toolResult", "ok", 4, { runId, toolCallId: "check", toolName: "exec" }),
  ];
  const props = { messages, showToolCalls, replyPeople: [profileKey("bob")] };
  const live = buildCachedChatItems(
    createProps({ ...props, runId, stream: "Finishing", streamStartedAt: 5 }),
  ).find((item) => item.kind === "stream");
  const final = assistantGroups({
    ...props,
    messages: [...messages, assistantMessage("Done", 6, { runId, stopReason: "stop" })],
  }).at(-1);
  expect(final?.runId).toBe(runId);
  expect(live?.runId).toBe(runId);
  for (const reply of [final, live]) {
    expect.soft(reply?.replyToMessage?.message).toBe(prompt);
    expect.soft(reply?.replyToSender?.name).toBe("Alice");
  }
});

it.each([false, true])(
  "attributes a live settle after a hidden receipt (tools=%s)",
  (showToolCalls) => {
    const prompt = namedPrompt("Review?", 1, "alice", "Alice", { idempotencyKey: "ask:user" });
    const runId = "settle";
    const items = buildCachedChatItems(
      createProps({
        messages: [
          prompt,
          assistantMessage("Checking", 2, { runId: "ask" }),
          assistantMessage([{ type: "subagent_completion" }], 3, {
            phase: "commentary",
            subagentCompletions: showToolCalls
              ? []
              : [{ runId: "child", sessionKey: "agent:main:subagent:review" }],
            __openclaw: { runId, continuation: { source: "subagent" } },
          }),
        ],
        replyPeople: [profileKey("bob")],
        showToolCalls,
        runId,
        stream: "Reviewed",
        streamStartedAt: 4,
      }),
    );
    expect(items.find((item) => item.kind === "stream")).toMatchObject({
      runId,
      replyToSender: { name: "Alice" },
      replyToMessage: { message: prompt },
    });
  },
);

it("attributes the whole group when only a later row marks the continuation", () => {
  const messages = [
    namedPrompt("Review?", 1, "alice", "Alice", { idempotencyKey: "ask:user" }),
    assistantMessage("First", 2, { runId: "resume" }),
    assistantMessage("Second", 3, {
      __openclaw: { runId: "resume", continuation: { source: "subagent" } },
    }),
  ];
  const groups = groupMessages(
    messages.map((message, index) => ({ kind: "message", key: String(index), message })),
    { people: [profileKey("bob")] },
  );
  expect(groups[1]).toMatchObject({
    messages: [{ message: messages[1] }, { message: messages[2] }],
    replyToSender: { name: "Alice" },
  });
});

it.each([false, true])("attributes live output before future input (search=%s)", (searchOpen) => {
  const current = namedPrompt("Current prompt", 1000, "bob", "Bob", { id: "pending:current" });
  const future = namedPrompt("Rollout follow-up", 1001, "alice", "Alice", {
    id: "pending:future",
  });
  const items = buildCachedChatItems(
    createProps({
      searchOpen,
      searchQuery: compileTranscriptSearch("Rollout"),
      runId: "current",
      stream: "Rollout in progress",
      streamStartedAt: 1002,
      pendingInputs: [queuedPrompt("current", current, 1000), queuedPrompt("future", future, 1001)],
    }),
  );
  const streamIndex = items.findIndex((item) => item.kind === "stream");
  const futureIndex = items.findIndex(
    (item) => item.kind === "group" && item.messages.some((source) => source.message === future),
  );
  expect(streamIndex).toBeGreaterThanOrEqual(0);
  expect(streamIndex).toBeLessThan(futureIndex);
  const stream = items[streamIndex];
  expect(stream).toMatchObject({ replyToSender: { name: "Bob" } });
  expect(stream?.kind === "stream" && stream.replyToMessage?.message).toBe(current);
});

it.each([
  senderCase("listed legacy profile", [sender()], undefined, [profileKey("alice")]),
  senderCase("renamed untyped sender", [
    sender(),
    sender("alice", { senderName: "Alice Liddell", senderUsername: "al" }),
  ]),
  senderCase("typed after untyped profile", [
    sender(),
    { senderId: "alice", senderIdentity: { type: "profile", id: "alice" } },
  ]),
  senderCase("two untyped senders", [sender(), sender("bob")], true, [profileKey("alice")]),
  senderCase("observation field order", [observedSender("work"), observedSender("work", true)]),
  senderCase("distinct accounts", [observedSender("work"), observedSender("personal")], true),
])("counts people by stable sender id: $case", ({ people, senders, shared }) => {
  const groups = messageGroups({
    replyPeople: people,
    messages: senders.flatMap((metadata, index) => [
      userMessage(`Ask ${index}`, index * 2, { __openclaw: metadata }),
      assistantMessage(`Answer ${index}`, index * 2 + 1),
    ]),
  });
  expect(groups.map((group) => group.replyShared)).toEqual(groups.map(() => shared));
  expect(groups.map((group) => group.role)).toEqual(senders.flatMap(() => ["user", "assistant"]));
  const last = groups.at(-1);
  if (!shared) {
    expect([last?.replyToSender, last?.replyToMessage]).toEqual([undefined, undefined]);
  }
  expect(last?.replyTurnSource?.message).toMatchObject({ content: `Ask ${senders.length - 1}` });
});

it.each([
  { peer: "bob", shared: true },
  { peer: "viewer", shared: undefined },
])("counts the local viewer beside $peer", ({ peer, shared }) => {
  const viewer = localParticipantIdentityKey("viewer");
  const attributed = profilePrompt("Status?", 1002, peer, peer);
  const groups = messageGroups({
    replyPeople: [viewer],
    replyLocalPerson: viewer,
    messages: [
      userMessage("Deploy?", 1000),
      assistantMessage("Deploying", 1001),
      attributed,
      assistantMessage("Rollout done", 1003),
    ],
  });

  const [first, last] = groups.filter((group) => group.role === "assistant");
  expect(last?.replyShared).toBe(shared);
  expect(last?.replyToMessage?.message).toBe(shared ? attributed : undefined);
  expect(first?.replyToSender).toBeUndefined();
});

it.each([
  { first: null, second: "older", groups: 2 },
  { first: "older", second: "newer", groups: 2 },
  { first: "current", second: "older", groups: 2 },
  { first: "older", second: "older", groups: 1 },
])("keeps attribution boundaries from $first to $second", ({ first, second, groups }) => {
  const messages = [first, second].map((target, index) =>
    assistantMessage(
      `Reply ${index}`,
      index + 1,
      target === "current"
        ? { openclawDelivery: { replyToCurrent: true } }
        : target
          ? { __openclaw: { replyToId: target } }
          : {},
    ),
  );
  const items = groupMessages(
    messages.map((message, index) => ({ kind: "message", key: `reply:${index}`, message })),
  );
  expect(items).toHaveLength(groups);
  expect(
    items.filter((item) => item.kind === "group").map((group) => group.messages.length),
  ).toEqual(groups === 1 ? [2] : [1, 1]);
});

it.each([
  ["sender provenance", "second", "Bobby", "/api/users/bob/avatar?v=2"],
  ["prompt content", "updated prompt", "Bob", undefined],
] as const)(
  "%s refreshes attribution on an unchanged assistant reply",
  (_changed, text, name, avatar) => {
    const alice = profilePrompt("first", 1, "alice", "Alice");
    const bob = profilePrompt("second", 2, "bob", "Bob", { id: "bob-prompt" });
    const reply = assistantMessage("answer", 3);
    const input = createProps({ messages: [alice, bob, reply] });
    const original = assistantGroups(input)[0];
    const replacement = profilePrompt(text, 2, "bob", name, {
      id: "bob-prompt",
      ...(avatar ? { senderProfileAvatarUrl: avatar } : {}),
    });
    const updated = assistantGroups({ ...input, messages: [alice, replacement, reply] })[0];
    expect(updated).toMatchObject({
      replyToSender: { name, ...(avatar ? { profileAvatarUrl: avatar } : {}) },
    });
    expect(updated?.replyToMessage?.message).toBe(replacement);
    expect(updated?.replyToMessage?.key).toBe(original?.replyToMessage?.key);
  },
);
