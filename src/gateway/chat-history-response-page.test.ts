import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import type {
  ChatHistoryPage,
  ChatHistoryPageParams,
} from "../config/sessions/session-history-types.js";
import { isSavedChatAnswer } from "../shared/chat-message-content.js";
import {
  encodeChatHistoryResponsePage,
  prepareChatHistoryResponsePage,
} from "./chat-history-response-page.js";
import { readChatHistoryMessageSeq } from "./session-history-tail.js";

it("keeps no-flag native history rows complete and chronological", () => {
  const rows = ["one", "two", "three"].map((id, index) => {
    const role = index % 2 ? "assistant" : "user";
    const content = [{ type: "text", text: id.repeat(4000) }];
    return { role, content, __openclaw: { id, seq: index + 1 } };
  });
  const page = { messages: rows, pagination: { offset: 0, totalMessages: 3, rawPageMessages: 3 } };
  const opts = { entry: undefined, maxHistoryBytes: 256 * 1024, messageId: undefined };
  const { messages, hasMore } = prepareChatHistoryResponsePage(structuredClone(page), opts);
  expect({ messages, hasMore }).toEqual({ messages: rows, hasMore: false });
});

const entry = (seq: number) => ({
  id: `row-${seq}`,
  seq,
  transcriptPosition: { source: "history", rawSeq: seq },
});
const answer = {
  role: "assistant",
  content: [{ type: "text", text: "a".repeat(6144) }],
  __openclaw: entry(1),
};
const bounded = {
  entry: undefined,
  maxHistoryBytes: 8192,
  boundedTail: true,
  messageId: undefined,
};
const answerReference = { __openclaw: { id: "row-1", reason: "oversized", truncated: true } };
const deliveryMirror = { provider: "openclaw", model: "delivery-mirror" };
const idempotencyKey = "restart-sentinel-notice:example:1";
const skillNoticeKey = "skill-workshop-notice:example";
const proposalKey = "skill-workshop-proposal:example";
const fallback = { kind: "model-fallback", runId: "example", fromModel: "a", toModel: "b" };
const automationResult = { provider: "openclaw", model: "automation-result" };
const failureKey = "cron-failure-alert:example:1";
const completionKey = "cron-current-completion:example:1";
const missedRun = (reason: string) =>
  `Automation "Report" did not start: ${reason} Check automation history, resolve the cause, then run it again.`;
const skipped = missedRun("The run was skipped.");
const failed = missedRun("Model unavailable.".padEnd(8192, "x"));
const renewal = [
  'Automation "Report" did not start.',
  "OpenClaw doesn't know which chat channel this automation belongs to.",
  "In the chat where you created it, ask the agent to save this automation's tools again.",
].join("\n");
const refused =
  'Automation "Report" did not start: The owner no longer has access. Restore their access, or have an administrator take it over on the Automations page.';
const missedAutomation = {
  ...automationResult,
  idempotencyKey: completionKey,
  openclawAutomation: { kind: "cron", jobId: "example", runId: "cron:example:1" },
};
const publication = { provider: "openclaw", responseId: "github-publication:example" };
const openingPrompt = { role: "user", content: "p".repeat(4096), __openclaw: entry(2) };

it.each([
  ["reasoning", 32],
  ["reasoning", 9216],
  ["aborted", 32],
  ["aborted", 9216],
  ["recorded abort", 9216],
  ["error", 32],
  ["error", 9216],
  ["restart notice", 32, { ...deliveryMirror, idempotencyKey }],
  [
    "projected restart notice",
    9216,
    { ...deliveryMirror, __openclaw: { ...entry(3), idempotencyKey } },
  ],
  ["Skill Workshop notice", 32, { ...deliveryMirror, idempotencyKey: skillNoticeKey }],
  [
    "projected Skill Workshop notice",
    9216,
    { ...deliveryMirror, __openclaw: { ...entry(3), idempotencyKey: skillNoticeKey } },
  ],
  ["Skill Workshop proposal", 32, { ...deliveryMirror, idempotencyKey: proposalKey }],
  [
    "projected Skill Workshop proposal",
    9216,
    { ...deliveryMirror, __openclaw: { ...entry(3), idempotencyKey: proposalKey } },
  ],
  ["model fallback", 32, { ...deliveryMirror, openclawDeliveryMirror: fallback }],
  [
    "model restoration",
    9216,
    { ...deliveryMirror, openclawDeliveryMirror: { ...fallback, phase: "restored" } },
  ],
  [
    "model fallback retry",
    32,
    {
      ...deliveryMirror,
      idempotencyKey: "model-fallback:example",
      openclawDeliveryMirror: { kind: "model-fallback", runId: "example", phase: "retry" },
    },
  ],
  ["automation failure alert", 32, { ...automationResult, idempotencyKey: failureKey }],
  [
    "projected automation failure alert",
    9216,
    { ...automationResult, __openclaw: { ...entry(3), idempotencyKey: failureKey } },
  ],
  [
    "mirrored automation failure",
    32,
    {
      ...deliveryMirror,
      openclawDeliveryMirror: {
        kind: "plugin-notice",
        pluginId: "cron",
        type: "system-notice",
        data: {},
      },
    },
  ],
  [
    "skipped automation",
    skipped.length,
    { ...automationResult, idempotencyKey: completionKey, content: skipped },
  ],
  [
    "failed automation start",
    failed.length,
    {
      ...automationResult,
      __openclaw: { ...entry(3), idempotencyKey: completionKey },
      content: [{ type: "text", text: failed }],
    },
  ],
  [
    "channel renewal",
    renewal.length,
    { ...missedAutomation, excludeFromContext: true, content: renewal },
  ],
  ["refused automation", refused.length, { ...missedAutomation, content: refused }],
  [
    "published status",
    32,
    { ...publication, model: "gateway-publication", openclawGitHubPublicationStatus: "published" },
  ],
  [
    "failed publication during a run",
    9216,
    { ...publication, model: "automation-result", openclawGitHubPublicationStatus: "failed" },
  ],
] as const)("keeps the completed answer before %s (%i bytes)", (kind, size, fields?) => {
  const trailing = {
    role: "assistant",
    stopReason: kind === "aborted" || kind === "error" ? kind : "stop",
    ...(kind === "recorded abort" ? { openclawAbort: { aborted: true } } : {}),
    content:
      kind === "reasoning"
        ? [{ type: "thinking", thinking: "x".repeat(size) }]
        : [{ type: "text", text: "x".repeat(size) }],
    __openclaw: entry(3),
    ...fields,
  };
  const page = prepareChatHistoryResponsePage(
    { messages: [answer, openingPrompt, trailing] },
    bounded,
  );
  expect(Buffer.byteLength(JSON.stringify(page.messages))).toBeLessThanOrEqual(8192);
  expect(page.messages.findLast(isSavedChatAnswer)).toMatchObject(answerReference);
  expect(page.messages).toMatchObject([
    answerReference,
    openingPrompt,
    size < 8192 ? trailing : { phase: "commentary", __openclaw: { id: "row-3", truncated: true } },
  ]);
});

it.each([
  ["ordinary output", answer.content, undefined],
  [
    "a completed turn quoting a missed run",
    missedRun("x".repeat(6144)),
    { startedAtMs: 1, endedAtMs: 2 },
  ],
] as const)("retains %s as the automation answer", (_label, content, turn) => {
  const result = {
    ...answer,
    ...automationResult,
    stopReason: "stop",
    idempotencyKey: completionKey,
    content,
    ...(turn && { openclawAutomation: { ...missedAutomation.openclawAutomation, turn } }),
  };
  const page = prepareChatHistoryResponsePage({ messages: [result, openingPrompt] }, bounded);
  expect(page.messages).toMatchObject([answerReference, openingPrompt]);
  expect(page.messages.findLast(isSavedChatAnswer)).toMatchObject(answerReference);
});

it.each([8192, 2048])(
  "keeps the chat answer ahead of a voice transcript in %i bytes",
  (maxHistoryBytes) => {
    const voice = {
      role: "assistant",
      content: [{ type: "text", text: "v".repeat(4096) }],
      stopReason: "stop",
      __openclaw: { ...entry(2), voiceTranscript: "provider-owned" },
    };
    const prompt = { role: "user", content: "Continue", __openclaw: entry(3) };
    const page = prepareChatHistoryResponsePage(
      { messages: [answer, voice, prompt] },
      { ...bounded, maxHistoryBytes },
    );
    expect(page.messages.findLast(isSavedChatAnswer)).toMatchObject(answerReference);
    expect(page.messages).toMatchObject([
      answerReference,
      maxHistoryBytes === 8192
        ? voice
        : { phase: "commentary", __openclaw: { id: "row-2", truncated: true } },
      prompt,
    ]);
    expect(page.messagesBytes).toBeLessThanOrEqual(maxHistoryBytes);
  },
);

it("keeps progress and the stopped reply phase on a clipped older page", () => {
  const note = { ...answer, content: "Checking", openclawStreamFallback: { itemId: "progress" } };
  const stopped = { ...answer, stopReason: "timeout", content: "x".repeat(132_000) };
  const page = prepareChatHistoryResponsePage(
    { messages: [note, stopped] },
    {
      entry: undefined,
      maxHistoryBytes: 256 * 1024,
      includeAssistantPhase: true,
      messageId: undefined,
    },
  );
  expect(page.messages).toMatchObject([note, { ...answerReference, phase: "commentary" }]);
  expect(page.messagesBytes).toBe(Buffer.byteLength(JSON.stringify(page.messages)));
});

it("makes room for the answer by clipping the whole saved progress entry once", () => {
  const notes = ["first", "second"].map((itemId) => ({
    role: "assistant",
    content: itemId.padEnd(3800, "x"),
    openclawStreamFallback: { itemId },
    __openclaw: entry(2),
  }));
  const maxHistoryBytes = Buffer.byteLength(JSON.stringify(notes));
  const page = prepareChatHistoryResponsePage(
    { messages: [answer, ...notes] },
    { ...bounded, maxHistoryBytes },
  );
  expect(page.messages).toMatchObject([
    answerReference,
    { phase: "commentary", __openclaw: { id: "row-2", truncated: true } },
  ]);
  expect(page.messagesBytes).toBe(Buffer.byteLength(JSON.stringify(page.messages)));
  expect(page.messagesBytes).toBeLessThanOrEqual(maxHistoryBytes);
});

it("defers only native display pages and keeps their pagination until final encoding", () => {
  const params: ChatHistoryPageParams = {
    encodeResponse: true,
    offset: undefined,
    messageId: undefined,
    entry: undefined,
    provider: undefined,
    sessionId: "slack-proof",
    storePath: undefined,
    sessionAgentId: "main",
    canonicalKey: "agent:main:slack-proof",
    max: 10,
    maxHistoryBytes: 100_000,
    effectiveMaxChars: 20_000,
    toolResultMaxChars: 20_000,
  };
  const message = {
    role: "user",
    content: "<@U1111111111> (Slack Alice)",
    __openclaw: {
      id: "m1",
      seq: 3,
      transport: { channel: "slack", accountId: "work" },
    },
  };
  const page: ChatHistoryPage = {
    messages: [message],
    pagination: { offset: 0, totalMessages: 3, rawPageMessages: 1, messageSequences: { m1: 3 } },
  };
  const before = expectDefined(
    encodeChatHistoryResponsePage(page, params).encodedResponse,
    "encoded baseline",
  );
  expect(before.hasMore).toBe(true);
  const deferred = encodeChatHistoryResponsePage(page, {
    ...params,
    deferChannelUserDisplay: true,
  });
  expect(deferred).toBe(page);
  expect(deferred.pagination).toBe(page.pagination);
  const after = expectDefined(
    encodeChatHistoryResponsePage(
      { ...deferred, messages: [{ ...message, content: "@Gateway Alice" }] },
      params,
    ).encodedResponse,
    "encoded display page",
  );
  expect(new TextDecoder().decode(after.messages)).toContain("@Gateway Alice");
  expect(after.hasMore).toBe(before.hasMore);
  expect(after.nextOffset).toBe(before.nextOffset);
  expect(after.totalMessages).toBe(before.totalMessages);
  const ordinary = encodeChatHistoryResponsePage(
    {
      messages: [
        {
          ...message,
          __openclaw: {
            ...message["__openclaw"],
            transport: { channel: "webchat", accountId: "work" },
          },
        },
      ],
    },
    { ...params, deferChannelUserDisplay: true },
  );
  expect(ordinary.encodedResponse).toBeDefined();
  expect(ordinary.messages).toEqual([]);
});

it("indexes exactly the policy-sensitive top-level assistant tuples while encoding", () => {
  const hidden = { provider: "example", model: "hidden" };
  const rows = [
    { role: "user", ...hidden, content: "雪🦞" },
    { role: "toolResult", ...hidden },
    { role: "assistant", __openclaw: { nested: hidden } },
    { role: "assistant", provider: null, model: null },
    { role: "assistant", provider: "openclaw", model: "delivery-mirror" },
    { role: "assistant", provider: "example", model: "allowed" },
    { role: "assistant", ...hidden },
    { role: "assistant", model: 42 },
    { role: "assistant", provider: null, model: "hidden" },
    { role: "assistant", provider: "example" },
  ];
  const page = encodeChatHistoryResponsePage(
    { messages: rows },
    {
      encodeResponse: true,
      entry: undefined,
      provider: undefined,
      sessionId: "indexed",
      storePath: undefined,
      sessionAgentId: "main",
      canonicalKey: "agent:main:indexed",
      max: 200,
      maxHistoryBytes: 512 * 1024,
      effectiveMaxChars: 20_000,
      offset: undefined,
      messageId: undefined,
    },
  );
  const bytes = expectDefined(page.encodedResponse, "encoded page").messages;
  const index = expectDefined(page.messageModelIndex, "model row index");
  expect(index.rowCount).toBe(10);
  expect(index.byteLength).toBe(bytes.byteLength);
  const indexed = [];
  for (let i = 0; i < index.ranges.length; i += 2) {
    indexed.push(
      JSON.parse(new TextDecoder().decode(bytes.subarray(index.ranges[i], index.ranges[i + 1]))),
    );
  }
  expect(indexed).toEqual(rows.slice(5));
  expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(rows);
});

it("uses the same group bounds and cost for an anchor and its page edges", () => {
  const messages = Array.from({ length: 52 }, (_, index) => ({
    role: "toolResult",
    content: [{ type: "text", text: "result 🦞".repeat(index === 51 ? 10 : 1) }],
    __openclaw: { id: `message-${index}`, seq: index === 0 ? 1 : index === 51 ? 3 : 2 },
  }));
  const olderAndAnchor = messages.slice(0, -1);
  const activity = [{ messageId: "message-0", items: [] }];
  const activityBytes = Buffer.byteLength(JSON.stringify({ activity })) - 1;
  const exactBytes = Buffer.byteLength(JSON.stringify(olderAndAnchor)) + activityBytes;
  for (const [maxHistoryBytes, expected] of [
    [exactBytes, olderAndAnchor],
    [exactBytes - 1, messages.slice(1, -1)],
  ] as const) {
    let sequenceReads = 0;
    const page = prepareChatHistoryResponsePage(
      { messages, activity },
      { entry: undefined, maxHistoryBytes, messageId: "message-25" },
      (message) => {
        sequenceReads++;
        return readChatHistoryMessageSeq(message);
      },
    );
    expect(page.messages).toEqual(expected);
    const keepsOlder = expected === olderAndAnchor;
    expect(page.activity).toEqual(keepsOlder ? activity : undefined);
    expect(page.messagesBytes).toBe(
      Buffer.byteLength(JSON.stringify(expected)) + (keepsOlder ? activityBytes : 0),
    );
    expect(sequenceReads).toBeLessThan(60);
  }
});

it("stops sizing an oversized group once it exceeds the page budget", () => {
  const messages = Array.from({ length: 50 }, (_, index) => ({
    role: "toolResult",
    timestamp: index,
    content: [{ type: "text", text: "x".repeat(8_000) }],
    __openclaw: { id: `message-${index}`, seq: 1 },
  }));
  const measured = new Set();
  const page = prepareChatHistoryResponsePage(
    { messages },
    { entry: undefined, maxHistoryBytes: 6_144, messageId: undefined },
    undefined,
    (value) => {
      measured.add(value);
      return Buffer.byteLength(JSON.stringify(value));
    },
  );
  expect(page.messages).toMatchObject([{ __openclaw: { id: "message-49", truncated: true } }]);
  expect(measured).toEqual(new Set([messages.at(-1), page.messages[0]]));
  expect(page.messagesBytes).toBe(Buffer.byteLength(JSON.stringify(page.messages)));
});

it("keeps the siblings of an oversized single message within a fitting group", () => {
  const messages = ["small before", "x".repeat(132_000), "small after"].map((content, index) => ({
    role: "toolResult",
    content,
    timestamp: index,
    __openclaw: { id: `message-${index}`, seq: 1 },
  }));
  const page = prepareChatHistoryResponsePage(
    { messages },
    { entry: undefined, maxHistoryBytes: 143_360, messageId: "message-1" },
  );
  expect(page.messages).toEqual([
    messages[0],
    expect.objectContaining({
      __openclaw: { id: "message-1", seq: 1, truncated: true, reason: "oversized" },
    }),
    messages[2],
  ]);
  expect(page.messagesBytes).toBe(Buffer.byteLength(JSON.stringify(page.messages)));
});
