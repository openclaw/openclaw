import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import type {
  ChatHistoryPage,
  ChatHistoryPageParams,
} from "../config/sessions/session-history-types.js";
import { decodeChatHistoryPageCursor } from "./chat-history-page-cursor.js";
import { readChatHistoryPageKernel } from "./chat-history-page-kernel.js";
import {
  encodeChatHistoryResponsePage,
  prepareChatHistoryResponsePage,
} from "./chat-history-response-page.js";
import { readChatHistoryMessageSeq } from "./session-history-tail.js";
import * as sessionTranscriptReaders from "./session-transcript-readers.js";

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
  expect(before.rawWindow).toBe("offset");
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

it("does not certify overread rows dropped by the display limit", async () => {
  const params = {
    entry: undefined,
    provider: undefined,
    sessionId: "synthetic",
    storePath: "synthetic",
    sessionAgentId: "main",
    canonicalKey: "agent:main:synthetic",
    offset: 0,
    max: 1,
    maxHistoryBytes: 4096,
    effectiveMaxChars: 4000,
    messageId: undefined,
  };
  const page = await readChatHistoryPageKernel(params, {
    readers: {
      ...sessionTranscriptReaders,
      readRecentSessionMessagesWithStatsAsync: async () => ({
        displaySource: "synthetic",
        totalMessages: 3,
        messages: [1, 2, 3].map((seq) => ({
          role: "user",
          content: `row ${seq}`,
          __openclaw: { id: String(seq), seq },
        })),
      }),
    },
  });
  const response = prepareChatHistoryResponsePage(page, params);
  expect(response.messages).toHaveLength(1);
  expect(response.rawWindow).toMatchObject({ start: 2, end: 3 });
});

it("distinguishes a hidden final row from an omitted page boundary", () => {
  const tail = (hasNewer: boolean, maxHistoryBytes: number) =>
    prepareChatHistoryResponsePage(
      {
        anchor: {
          sessionId: "s",
          source: "db",
          hasOlder: true,
          hasNewer,
          newestMessageId: "hidden",
        },
        pagination: { offset: Number(hasNewer), totalMessages: 2001, rawPageMessages: 3 },
        messages: [1999, 2000].map((seq) => ({
          role: "user",
          content: "a".repeat(500),
          __openclaw: { seq, id: String(seq) },
        })),
      },
      { entry: undefined, messageId: undefined, maxHistoryBytes },
    ).rawWindow;
  expect(tail(false, 4096)).toMatchObject({ start: 1998, end: 2001 });
  const window = tail(true, 4096);
  expect(window).toMatchObject({ start: 1997, end: 2000 });
  expect(
    decodeChatHistoryPageCursor(window === "offset" ? undefined : window?.cursor)?.messageId,
  ).toBe("hidden");
  expect(tail(false, 800)).toMatchObject({ clipped: true });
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
