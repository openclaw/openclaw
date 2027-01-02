import "../../test-utils/prepare-compiled-subprocesses.js";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { assert, expect, it } from "vitest";
import { ConversationScribeWork } from "../knowledge-conversation-scribe.js";
import { scheduledKnowledgeScribeBindings } from "../knowledge-scribe-scope.js";
import {
  resolveToolResultBudget,
  runWithToolResultDelivery,
  toolResultFitsBudget,
} from "../tool-result-limits.js";
import { createSessionsHistoryTool } from "./sessions-history-tool.js";
import { scribeHistory } from "./sessions-history-tool.scribe.test-support.js";
import {
  type CallGatewayRequest,
  historyFixture,
  readHistory,
  readHistoryDetails,
} from "./sessions-history-tool.test-support.js";

it("sessions_history preserves Unicode messages in an anchored window", async () => {
  const messages = Array.from({ length: 3 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `入口 🦊 "message ${index}"\n`,
    __openclaw: { id: `budget-${index}`, seq: index + 1 },
  }));
  const tool = createSessionsHistoryTool({
    config: {},
    callGateway: async <T>() => ({ messages, totalMessages: messages.length }) as T,
  });
  const stringify = JSON.stringify;
  const originalMessages = stringify(messages);
  const result = await tool.execute("anchored-budget", {
    sessionKey: "main",
    limit: messages.length,
    messageId: "budget-1",
  });

  expect(readHistoryDetails(result).messages).toEqual(messages);
  expect(stringify(messages)).toBe(originalMessages);
});

it.each([
  [10, 10, 10],
  [21, 0, 0],
  [0, 0, 0, 21, 0],
])("returns a complete anchored window for block sizes %j", async (...blocks) => {
  const anchorIndex = Math.floor(blocks.length / 2);
  const messages = blocks.map((count, index) => ({
    role: "assistant",
    content: Array.from({ length: count }, () => ({ type: "text", text: "x".repeat(4000) })),
    __openclaw: { id: String(index), seq: index + 1 },
  }));
  const { tool } = historyFixture((request) => {
    const { limit = messages.length } = request.params as { limit?: number };
    const start = Math.max(
      0,
      Math.min(messages.length - limit, anchorIndex - Math.floor(limit / 2)),
    );
    return { messages: messages.slice(start, start + limit), totalMessages: messages.length };
  });
  const details = await readHistory(tool, { messageId: String(anchorIndex) });
  const rows = details.messages as typeof messages;
  expect(rows).toContainEqual(messages[anchorIndex]);
  for (const row of rows) {
    expect(row).toEqual(messages[row["__openclaw"].seq - 1]);
  }
  expect(details.bytes).toBe(Buffer.byteLength(JSON.stringify(details)));
  expect(details.bytes).toBeLessThanOrEqual(80 * 1024);
});

it("narrows excess pending metadata without changing IDs or losing its continuation", async () => {
  const items = [1, 2, 3].map((i) => ({
    id: String(i).padEnd(1700, "x"),
    state: "cancelled",
    acceptedAt: i,
    message: null,
  }));
  const { tool } = historyFixture((request) => {
    const { limit = 3, pendingBefore = 4 } = request.params as {
      limit?: number;
      pendingBefore?: number;
    };
    const selected = items.filter((i) => i.acceptedAt < pendingBefore).slice(-limit);
    const first = selected[0]?.acceptedAt;
    return {
      messages: [],
      pendingInputs: {
        items: selected,
        total: 3,
        ...(first && first > 1 ? { nextBefore: first } : {}),
      },
    };
  });
  const firstPage = await readHistory(tool);
  expect(firstPage.droppedMessages).toBe(false);
  const first = firstPage.pendingInputs as {
    items: typeof items;
    nextBefore: number;
  };
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(4096);
  const second = (await readHistory(tool, { pendingBefore: first.nextBefore })).pendingInputs as {
    items: typeof items;
  };
  expect([...second.items, ...first.items].map((i) => i.id)).toEqual(items.map((i) => i.id));
  const single = historyFixture({
    messages: [],
    pendingInputs: { items: [{ ...items[0], id: "x".repeat(5000) }], total: 1 },
  });
  expect(await readHistory(single.tool)).toMatchObject({ status: "error" });
});

it("reopens only the saved conversation boundary when there are no newer messages", async () => {
  const boundary = { role: "assistant", timestamp: 1000, content: "decision" };
  const older = { role: "user", timestamp: 900, content: "earlier" };
  const read = (messages: unknown[], offset = 0) => {
    const { tool } = historyFixture(
      { messages, offset, hasMore: false },
      { historyAfter: () => 1000, recoverBoundary: (_, page) => page === 0 },
    );
    return readHistory(tool, { conversationOnly: true, offset });
  };

  expect(await read([older, boundary])).toMatchObject({
    messages: [boundary],
    hasMore: false,
    contentTruncated: false,
  });
  expect(await read([boundary, { ...older, timestamp: 1100 }])).toMatchObject({
    messages: [{ timestamp: 1100 }],
  });
  expect(await read([boundary], 1)).toMatchObject({ messages: [] });
  expect(await read([older])).toMatchObject({ messages: [] });
  expect(await read([{ ...boundary, role: "tool" }])).toMatchObject({ messages: [] });
  expect(await read([])).toMatchObject({ messages: [] });
  expect(await read([{ ...boundary, content: "x".repeat(70000) }])).toMatchObject({
    contentTruncated: true,
  });
});

it.each([
  { recover: true, first: "toolResult", expected: [1000], clipped: false },
  { recover: true, first: "toolResult", expected: [1000], clipped: true },
  { recover: true, first: "user", expected: [], clipped: false },
  { recover: false, first: "toolResult", expected: [], clipped: false },
])(
  "reads a saved boundary after a $first page (recover=$recover, clipped=$clipped)",
  async ({ recover, first, expected, clipped }) => {
    const content = clipped ? "x".repeat(5000) : "saved";
    const work = ConversationScribeWork.fromPrompt(
      "agent:main:scribe",
      "- Conversations: active only, from any time.\nUse knowledge_plan_conversations.",
    )!;
    const observe = (name: string, details: Record<string, unknown>) =>
      work.observe(name, { details }, false);
    observe("sessions_list", { sessions: [{ key: "main", updatedAt: 1200 }], hasMore: false });
    observe("knowledge_plan_conversations", {
      pending: ["main"],
      covered: [],
      previousCursors: [{ sessionKey: "main", through: 1000, recoverBoundary: recover }],
    });
    const { tool } = historyFixture(
      ({ params }) => {
        const { offset } = params as { offset: number };
        return offset === 0
          ? {
              messages: [{ role: first, timestamp: 1100, content: "later" }],
              offset,
              hasMore: true,
              nextOffset: 1,
            }
          : {
              messages: [{ role: "assistant", timestamp: 1000, content }],
              offset,
              hasMore: false,
            };
      },
      {
        historyAfter: (key) => work.historyAfter(key),
        recoverBoundary: (key: string, offset: number) => work.recoverBoundary(key, offset),
      },
    );
    const read = (offset: number) =>
      readHistory(tool, { conversationOnly: true, limit: 1, offset });
    expect((await read(1)).messages).toEqual([]);
    const start = await read(0);
    expect(start.messages).toHaveLength(first === "user" ? 1 : 0);
    observe("sessions_history", start);
    expect((await read(2)).messages).toEqual([]);
    if (clipped) {
      const partial = await read(1);
      expect(partial.contentTruncated).toBe(true);
      observe("sessions_history", partial);
      expect(() => work.publicationWindow("main", 1000)).toThrow("No complete read");
      expect((await read(2)).messages).toEqual([]);
    }
    const end = clipped
      ? await readHistory(tool, { conversationOnly: true, limit: 1, offset: 1, maxChars: 64000 })
      : await read(1);
    expect(end.contentTruncated).toBe(false);
    expect(end.messages).toEqual(
      expected.map((timestamp) => expect.objectContaining({ timestamp, content })),
    );
    observe("sessions_history", end);
    if (!recover) {
      expect(work.check()).toBeUndefined();
    } else {
      expect(work.publicationWindow("main", first === "user" ? 1100 : 1000)).toBe(1200);
    }
  },
);

it("skips a receiptless boundary instead of requesting a one-time publication", async () => {
  const { tool } = historyFixture(
    {
      messages: [{ role: "assistant", content: "saved", timestamp: 1000 }],
      offset: 0,
      hasMore: false,
    },
    { historyAfter: () => 1000, recoverBoundary: () => false },
  );
  expect(await readHistory(tool, { conversationOnly: true, offset: 0 })).toMatchObject({
    messages: [],
    hasMore: false,
  });
});

it("finishes the new window at the saved cursor even when older text was clipped", async () => {
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from any time.\nUse knowledge_plan_conversations.",
  )!;
  work.observe(
    "sessions_list",
    { details: { sessions: [{ key: "main", updatedAt: 1046 }], hasMore: false } },
    false,
  );
  work.observe(
    "knowledge_plan_conversations",
    {
      details: {
        pending: ["main"],
        covered: [],
        previousCursors: [{ sessionKey: "main", through: 900 }],
      },
    },
    false,
  );
  const { tool } = historyFixture(
    {
      messages: [
        { role: "user", timestamp: 900, content: "old".repeat(3000) },
        { role: "user", timestamp: 1000, content: "new decision" },
      ],
      offset: 0,
      nextOffset: 2,
      hasMore: true,
      totalMessages: 20,
    },
    { historyAfter: (key) => work.historyAfter(key) },
  );
  for (const view of ["exec", "files"]) {
    const activity = await tool.execute("activity-only", { sessionKey: "main", offset: 0, view });
    expect(activity.details).toMatchObject({
      view,
      messages: [],
      truncated: false,
      hasMore: false,
    });
    work.observe("sessions_history", activity, false);
    expect(() => work.publicationWindow("main", 900)).toThrow("No complete read");
  }

  const page = await tool.execute("after-checkpoint", { sessionKey: "main", offset: 0 });
  expect(page.details).toMatchObject({
    messages: [{ timestamp: 1000, content: "new decision" }],
    truncated: false,
    hasMore: false,
  });
  expect(page.details).not.toHaveProperty("nextOffset");
  work.observe("sessions_history", page, false);
  expect(work.publicationWindow("main", 1000)).toBe(1046);
});

it("continues a reset offset page from its replacement window, not the discarded one", async () => {
  const offsets: number[] = [];
  const { tool } = historyFixture((request) => {
    const { offset } = request.params as { offset: number };
    offsets.push(offset);
    return offsets.length === 1
      ? { windowReset: true, offset: 0, messages: [{ role: "user", content: "€".repeat(40_000) }] }
      : { offset: 0, messages: [{ role: "user", content: "fresh" }], hasMore: false };
  });
  expect(await readHistory(tool, { offset: 30, maxChars: 64_000 })).toMatchObject({
    windowReset: true,
    offset: 0,
    messages: [{ content: "fresh" }],
  });
  expect(offsets).toEqual([30, 0]);
});

it.each([{ offset: 0 }, { messageId: "boundary" }])(
  "charges exact UTF-8, links and pending bytes for %j",
  async (selector) => {
    const message = {
      role: "user",
      content: "€".repeat(10_000),
      timestamp: 1_700_000_000_000,
      __openclaw: {
        id: "boundary",
        seq: 1,
        transport: { channel: "a2a", messageId: "inbound-42" },
      },
    };
    const { tool } = historyFixture(
      {
        messages: [message],
        offset: 0,
        totalMessages: 1,
        hasMore: false,
        pendingInputs: { items: [], total: 0 },
      },
      { sessionLinkBase: "http://127.0.0.1:18789/control" },
    );
    const run = async () => {
      const result = await tool.execute("boundary", {
        sessionKey: "main",
        maxChars: 64_000,
        ...selector,
      });
      const details = readHistoryDetails(result);
      const content = result.content[0];
      if (content?.type !== "text") {
        throw new Error("missing history text");
      }
      expect(details.bytes).toBe(Buffer.byteLength(content.text));
      return details;
    };
    const limit = 80 * 1024;
    const baseline = Number((await run()).bytes);
    message.content += "x".repeat(
      limit - baseline - (String(limit).length - String(baseline).length),
    );
    expect(await run()).toMatchObject({
      bytes: limit,
      contentTruncated: false,
      droppedMessages: false,
      messages: [message],
    });
    message.content += "x";
    const oversized = await run();
    expect(oversized).toMatchObject({
      contentTruncated: true,
      droppedMessages: true,
      messages: [
        {
          role: "user",
          timestamp: message.timestamp,
          __openclaw: { ...message["__openclaw"], reason: "oversized" },
        },
      ],
    });
    expect(oversized.bytes).toBeLessThanOrEqual(limit);

    message["__openclaw"].transport.messageId = "界".repeat(30_000);
    const unbounded = await run();
    expect(unbounded.messages).toMatchObject([
      { timestamp: message.timestamp, __openclaw: { id: "boundary", seq: 1, reason: "oversized" } },
    ]);
    expect(unbounded.messages).not.toHaveProperty("0.__openclaw.transport");
    expect(unbounded.bytes).toBeLessThanOrEqual(limit);
  },
);

it.each(["narrowed", "clipped", "oversized"])(
  "keeps %s history separate from another planned conversation",
  async (kind) => {
    const work = ConversationScribeWork.fromPrompt(
      "agent:main:scribe",
      "- Conversations: active only, from any time.\nUse knowledge_plan_conversations.",
    )!;
    const observe = (name: string, details: Record<string, unknown>) =>
      work.observe(name, { details }, false);
    observe("sessions_list", {
      sessions: [
        { key: "main", updatedAt: 1046 },
        { key: "agent:main:readable", updatedAt: 2046 },
      ],
      hasMore: false,
    });
    observe("knowledge_plan_conversations", {
      pending: ["main", "agent:main:readable"],
      covered: [],
    });
    const messages = [1, 2, 3].map((seq) => ({
      role: "user",
      timestamp: 1000 + seq,
      content:
        kind === "narrowed"
          ? "x".repeat(40000)
          : kind === "clipped"
            ? "x".repeat(65000)
            : "🦊".repeat(30000),
      __openclaw: { id: `source-${seq}`, seq },
    }));
    const { tool } = historyFixture((request) => {
      const {
        offset = 0,
        limit = 3,
        sessionKey,
      } = request.params as {
        offset?: number;
        limit?: number;
        sessionKey?: string;
      };
      const source =
        sessionKey === "agent:main:readable"
          ? [{ role: "user", timestamp: 2000, content: "A separate decision." }]
          : messages;
      const start = Math.max(0, source.length - offset - limit);
      return {
        messages: source.slice(start, source.length - offset),
        offset,
        nextOffset: source.length - start,
        hasMore: start > 0,
        totalMessages: source.length,
      };
    });
    const read = async (sessionKey: string, offset: number, limit = 3) => {
      const result = await tool.execute("history", {
        sessionKey,
        offset,
        limit,
        maxChars: 64000,
        conversationOnly: true,
      });
      work.observe("sessions_history", result, false);
      return readHistoryDetails(result);
    };
    const first = await read("main", 0);
    expect(() => work.publicationWindow("main", 1003)).toThrow("No complete read");
    if (kind === "narrowed") {
      expect(first).toMatchObject({
        truncated: true,
        droppedMessages: true,
        contentTruncated: false,
      });
      const second = await read("main", first.nextOffset as number);
      expect(second.hasMore).toBe(false);
      expect(work.publicationWindow("main", 1003)).toBe(1046);
    } else {
      expect(first.contentTruncated).toBe(true);
      expect((await read("main", 0, 1)).contentTruncated).toBe(true);
      await read("main", 2, 1);
      expect(() => work.publicationWindow("main", 1003)).toThrow("No complete read");
      expect(work.check()).toContain("agent:main:readable");
    }
    await read("agent:main:readable", 0);
    expect(work.publicationWindow("agent:main:readable", 2000)).toBe(2046);
    if (kind !== "narrowed") {
      observe("knowledge_finish_conversation", {
        state: "published",
        sessionKey: "agent:main:readable",
        through: 2000,
        items: [{ key: "checkpoint" }],
      });
      expect(work.check()).toContain("Some planned histories are incomplete");
      if (kind === "clipped") {
        observe("sessions_history", { status: "error", error: "No session found: main" });
        expect(() => work.publicationWindow("main", 1003)).toThrow("No complete read");
      } else {
        observe("knowledge_plan_conversations", {
          pending: [],
          covered: [{ sessionKey: "main", updatedAt: 1046, through: 1003 }],
        });
      }
      expect(work.check()).toBeUndefined();
    }
  },
);

it.each([
  { reader: "a 1M model", modelContextWindowTokens: 1_000_000, text: "x" },
  { reader: "a 128K model", modelContextWindowTokens: 128_000, text: "x" },
  { reader: "Chinese text", modelContextWindowTokens: 1_000_000, text: "界" },
  { reader: "Codex", modelContextWindowTokens: 1_000_000, maxBytes: 16_000, text: "x" },
])(
  "pages a long chat to what $reader receives",
  async ({ modelContextWindowTokens, maxBytes, text }) => {
    const messages = Array.from({ length: 60 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      timestamp: index + 1,
      content: text.repeat(2_000),
      __openclaw: { id: `row-${index}`, seq: index + 1 },
    }));
    const { tool } = historyFixture(
      (request) => {
        const { offset = 0, limit = 200 } = request.params as { offset?: number; limit?: number };
        const start = Math.max(0, messages.length - offset - limit);
        return {
          messages: messages.slice(start, messages.length - offset),
          offset,
          hasMore: start > 0,
          ...(start > 0 ? { nextOffset: messages.length - start } : {}),
        };
      },
      {
        modelContextWindowTokens,
        ...(maxBytes ? { getToolResultMaxBytes: () => maxBytes } : {}),
      },
    );
    const budget = resolveToolResultBudget(modelContextWindowTokens);
    const received: unknown[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const result = await tool.execute("page", {
        sessionKey: "main",
        conversationOnly: true,
        offset,
      });
      const content = result.content[0];
      if (content?.type !== "text") {
        throw new Error("missing history text");
      }
      expect(toolResultFitsBudget(content.text, budget)).toBe(true);
      expect(Buffer.byteLength(content.text)).toBeLessThanOrEqual(maxBytes ?? 80 * 1024);
      const page = JSON.parse(content.text) as { messages: unknown[]; nextOffset?: number };
      received.unshift(...page.messages);
      offset = page.nextOffset;
    }
    expect(received).toEqual(messages);

    const value = await runWithToolResultDelivery("value", () =>
      tool.execute("value", { sessionKey: "main", limit: 12 }),
    );
    expect(readHistoryDetails(value).messages).toEqual(messages.slice(-12));
  },
);

it("keeps one message whole when only the model limit is exceeded", async () => {
  const message = { role: "user", timestamp: 1, content: "x".repeat(40_000) };
  const { tool } = historyFixture(
    { messages: [message], offset: 0, hasMore: false },
    { modelContextWindowTokens: 128_000 },
  );
  expect(await readHistory(tool, { offset: 0, maxChars: 64_000 })).toMatchObject({
    messages: [message],
    droppedMessages: false,
  });
});

type HistoryRow = { role: string; timestamp: number; content: string };

function pagedSource(source: HistoryRow[], defaultLimit: number) {
  return ({ params }: CallGatewayRequest) => {
    const { offset = 0, limit = defaultLimit } = params as { offset?: number; limit?: number };
    const end = Math.max(0, source.length - offset);
    const start = Math.max(0, end - limit);
    return {
      readWindow: { source: JSON.stringify(source), latestResetRawSeq: null },
      messages: source.slice(start, end),
      offset,
      ...(start > 0 ? { nextOffset: source.length - start } : {}),
      hasMore: start > 0,
      totalMessages: source.length,
    };
  };
}

function resumedHistory(work: ConversationScribeWork, source: HistoryRow[]) {
  return historyFixture(pagedSource(source, 2), {
    historyAfter: (sessionKey, result) => work.historyAfter(sessionKey, result),
    historySkipWindow: (sessionKey) => work.historySkipWindow(sessionKey),
  });
}

it("ignores late replies after a restart and leaves a sibling chat publishable", async () => {
  const key = "agent:main:editing";
  const sibling = "agent:main:stable";
  const rows = [1, 2, 3].map((timestamp) => ({
    role: "user",
    timestamp,
    content: `row ${timestamp}`,
  }));
  const stable = pagedSource(rows.slice(), 1);
  const changing = pagedSource(rows, 1);
  const { work, read, request, observe } = scribeHistory(
    key,
    3,
    (call) =>
      asOptionalRecord(call.params)?.sessionKey === sibling ? stable(call) : changing(call),
    { sibling },
  );
  expect(await read(0, 1, 8000, sibling)).toMatchObject({ nextOffset: 1 });
  await read(0);
  const late = await request(1);
  expect(late.details).toMatchObject({ messages: [{ content: "row 2" }] });
  rows[2] = { role: "user", timestamp: 3, content: "edited" };
  const reset = await request(1);
  expect(observe(reset)).toMatchObject({ windowReset: true, messages: [] });
  expect(reset.content).toMatchObject([
    { text: expect.stringContaining("Reread this chat from offset 0") },
  ]);
  await read(0);
  observe(late);
  expect(await read(1)).toMatchObject({ nextOffset: 2 });
  expect(work.publicationWindow(key, 3, true)).toMatchObject({ partialBefore: 2 });
  rows[2] = { role: "user", timestamp: 3, content: "edited again" };
  const exhausted = await request(2);
  expect(observe(exhausted)).toMatchObject({ windowReset: true, messages: [] });
  expect(exhausted.content).toMatchObject([
    { text: expect.stringContaining("checkpoint unchanged and continue with other chats") },
  ]);
  expect(() => work.publicationWindow(key, 3, true)).toThrow("No contiguous unread pages");
  expect(await read(1, 2, 8000, sibling)).toMatchObject({ hasMore: false });
  expect(work.publicationWindow(sibling, 3)).toBe(3);
  expect(work.check()).not.toContain(key);
});

it.each([false, true])(
  "delivers every text field before completing a large message (blocks=%s)",
  async (blocks) => {
    const key = "agent:main:pieces";
    const text = '入口 🦊 "quoted"\n'.repeat(9000) + " END-CONTENT";
    const extra = "second field ".repeat(7000) + " END-TEXT";
    const message = {
      role: "user",
      timestamp: 3,
      content: blocks
        ? [
            { type: "text", text },
            { type: "text", text: extra },
          ]
        : text,
      text: extra,
      attachments: [{ name: "retained.txt" }],
      __openclaw: { id: "large" },
    };
    const readWindow = { source: "immutable", latestResetRawSeq: null };
    let appended = false;
    const { tool, work, observe } = scribeHistory(
      key,
      3,
      ({ method, params }) => {
        if (method === "chat.message.get") {
          expect(params).toMatchObject({ messageId: "large", expectedReadWindow: readWindow });
          return { ok: true, message, readWindow };
        }
        return {
          messages: [message],
          offset: 0,
          totalMessages: 1,
          hasMore: false,
          readWindow: appended ? { ...readWindow, source: "appended-prefix" } : readWindow,
        };
      },
      { maxBytes: blocks ? 16_384 : undefined },
    );
    const received: Record<string, unknown>[] = [];
    let result = await tool.execute("first", {
      sessionKey: key,
      offset: 0,
      limit: 1,
      conversationOnly: true,
    });
    const first = readHistoryDetails(result);
    expect(first.messagePiece).toBeDefined();
    const total = Number(asOptionalRecord(first.messagePiece)?.total);
    const forged = String(first.messageCursor).replace(/:\d+$/, `:${total - 1}`);
    expect(
      observe(
        await tool.execute("jump", {
          sessionKey: key,
          messageCursor: forged,
          conversationOnly: true,
        }),
      ),
    ).toMatchObject({ status: "error" });
    appended = blocks;
    const unread = await tool.execute("unobserved", {
      sessionKey: key,
      messageCursor: first.messageCursor,
      conversationOnly: true,
    });
    expect(readHistoryDetails(unread).messagePiece).toBeDefined();
    observe(unread);
    expect(() => work.publicationWindow(key, 3)).toThrow("No complete read");
    for (let count = 0; count < 100; count++) {
      const page = observe(result);
      expect(page.contentTruncated).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
        blocks ? 16_384 : 80 * 1024,
      );
      expect(Value.Check(tool.outputSchema!, page)).toBe(true);
      const row = asOptionalRecord((page.messages as unknown[])[0])!;
      received.push(row);
      expect(row.attachments).toEqual(message.attachments);
      if (typeof page.messageCursor !== "string") {
        expect(page.hasMore).toBe(false);
        break;
      }
      expect(() => work.publicationWindow(key, 3)).toThrow("No complete read");
      expect(() => work.publicationWindow(key, 3, true)).toThrow("No contiguous unread pages");
      expect(work.check()).toContain(page.messageCursor);
      result = await tool.execute("piece", {
        sessionKey: key,
        messageCursor: page.messageCursor,
        conversationOnly: true,
      });
    }
    expect(received.length).toBeGreaterThan(1);
    expect(received.map((row) => row.text).join("")).toBe(extra);
    if (blocks) {
      for (const [index, expected] of [text, extra].entries()) {
        expect(
          received.map((row) => asOptionalRecord((row.content as unknown[])[index])?.text).join(""),
        ).toBe(expected);
      }
    } else {
      expect(received.map((row) => row.content).join("")).toBe(text);
    }
    expect(work.publicationWindow(key, 3)).toBe(3);
  },
);

it("keeps an unfit metadata row incomplete instead of returning it as complete", async () => {
  const key = "agent:main:metadata-budget";
  const message = {
    role: "user",
    timestamp: 3,
    content: "Short text",
    attachments: [{ name: "x".repeat(20_000) }],
    __openclaw: { id: "metadata" },
  };
  const readWindow = { source: "metadata", latestResetRawSeq: null };
  const { work, read } = scribeHistory(
    key,
    3,
    ({ method }) =>
      method === "chat.message.get"
        ? { ok: true, message, readWindow }
        : { messages: [message], offset: 0, totalMessages: 1, hasMore: false, readWindow },
    { maxBytes: 16_384 },
  );
  const page = await read(0, 1, 64_000);
  expect(page).toMatchObject({ contentTruncated: true, messages: [] });
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(16_384);
  expect(() => work.publicationWindow(key, 3)).toThrow("No complete read");
});

it("restarts an unfinished message at its nonzero offset without losing prior pages", async () => {
  const key = "agent:main:piece-reread";
  const message = {
    role: "user",
    timestamp: 1,
    content: "x".repeat(100_000),
    __openclaw: { id: "older" },
  };
  const readWindow = { source: "retained", latestResetRawSeq: null };
  const { tool, work, read, observe } = scribeHistory(key, 2, ({ method, params }) => {
    if (method === "chat.message.get") {
      return { ok: true, message, readWindow };
    }
    const offset = Number(asOptionalRecord(params)?.offset ?? 0);
    return {
      messages: offset ? [message] : [{ role: "user", timestamp: 2, content: "Newest" }],
      offset,
      totalMessages: 2,
      hasMore: !offset,
      ...(offset ? {} : { nextOffset: 1 }),
      readWindow,
    };
  });
  await read(0);
  await read(1);
  let page = await read(1);
  expect(work.check()).toContain(page.messageCursor);
  while (typeof page.messageCursor === "string") {
    page = observe(
      await tool.execute("continue", {
        sessionKey: key,
        conversationOnly: true,
        messageCursor: page.messageCursor,
      }),
    );
  }
  expect(work.publicationWindow(key, 2)).toBe(2);
});

it("continues a first piece restarted at zero after an ordinary history page", async () => {
  const key = "agent:main:restart-first-piece";
  const message = {
    role: "user",
    timestamp: 3,
    content: "x".repeat(100_000),
    __openclaw: { id: "large" },
  };
  const readWindow = { source: "retained", latestResetRawSeq: null };
  let appended = false;
  const { tool, work, read, observe } = scribeHistory(key, 3, ({ method }) =>
    method === "chat.message.get"
      ? { ok: true, message, readWindow }
      : {
          messages: appended ? [message] : [{ role: "user", timestamp: 2, content: "short" }],
          offset: 0,
          totalMessages: appended ? 3 : 2,
          hasMore: true,
          nextOffset: 1,
          readWindow,
        },
  );
  await read(0);
  appended = true;
  let page = await read(0);
  let text = "";
  for (let count = 0; count < 10; count++) {
    expect(page.messagePiece).toBeDefined();
    assert(Array.isArray(page.messages));
    const content = asOptionalRecord(page.messages[0])?.content;
    assert(typeof content === "string");
    text += content;
    if (typeof page.messageCursor !== "string") {
      break;
    }
    page = observe(
      await tool.execute("continue", {
        sessionKey: key,
        conversationOnly: true,
        messageCursor: page.messageCursor,
      }),
    );
  }
  expect(text).toBe(message.content);
  expect(page).toMatchObject({ hasMore: true, nextOffset: 1 });
  expect(() => work.publicationWindow(key, 3)).toThrow("No complete read");
});

it("omits unusable piece timestamps and leaves checkpoint evidence incomplete", async () => {
  const key = "agent:main:undated-pieces";
  const message = { role: "user", content: "x".repeat(100_000), __openclaw: { id: "undated" } };
  const readWindow = { source: "undated", latestResetRawSeq: null };
  const { tool, work, read, observe } = scribeHistory(key, 3, ({ method }) =>
    method === "chat.message.get"
      ? { ok: true, message, readWindow }
      : { messages: [message], offset: 0, totalMessages: 1, hasMore: false, readWindow },
  );
  let page = await read(0);
  let text = "";
  for (let count = 0; count < 10; count++) {
    expect(Value.Check(tool.outputSchema!, page)).toBe(true);
    const serializedPage = JSON.stringify(page);
    expect(JSON.parse(serializedPage)).not.toHaveProperty("through");
    assert(Array.isArray(page.messages));
    const content = asOptionalRecord(page.messages[0])?.content;
    assert(typeof content === "string");
    text += content;
    if (typeof page.messageCursor !== "string") {
      break;
    }
    page = observe(
      await tool.execute("continue", {
        sessionKey: key,
        conversationOnly: true,
        messageCursor: page.messageCursor,
      }),
    );
  }
  expect(text).toBe(message.content);
  expect(() => work.publicationWindow(key, 3)).toThrow("No complete read");
});

it("probes a nonempty long source without hydrating it or crediting a read", async () => {
  const key = "agent:main:probe-pieces";
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from any time.\n- Each run: learn up to 2 pending conversations.\nUse knowledge_plan_conversations.",
  )!;
  work.observe(
    "sessions_list",
    { details: { sessions: [{ key, updatedAt: 3 }], hasMore: false } },
    false,
  );
  work.inventory();
  const message = {
    role: "user",
    timestamp: 3,
    content: "x".repeat(100_000),
    __openclaw: { id: "large" },
  };
  const readWindow = { source: "probe", latestResetRawSeq: null };
  let exactReads = 0;
  const { tool } = historyFixture(
    ({ method }) => {
      if (method === "chat.message.get") {
        exactReads++;
        return { ok: true, message, readWindow };
      }
      return { messages: [message], offset: 0, totalMessages: 1, hasMore: false, readWindow };
    },
    { agentSessionKey: key, historyAfter: work.historyAfter.bind(work) },
  );
  const plan = { pending: [key], covered: [], coveredCount: 0, remaining: 0 };
  expect(await work.confirmedEmpty(plan, tool)).toEqual([]);
  expect(exactReads).toBe(0);
  expect(() => work.publicationWindow(key, 3)).toThrow("No complete read");
  const first = await tool.execute("actual-read", {
    sessionKey: key,
    offset: 0,
    limit: 1,
    conversationOnly: true,
  });
  expect(readHistoryDetails(first).messagePiece).toBeDefined();
  expect(exactReads).toBe(1);
});

it.each(["not_visible", "oversized", "window_reset"])(
  "keeps %s hydration incomplete and leaves a sibling readable",
  async (reason) => {
    const key = "agent:main:unavailable-piece";
    const sibling = "agent:main:readable-piece";
    let source = "initial";
    const message = {
      role: "user",
      timestamp: 3,
      content: "x".repeat(90_000),
      __openclaw: { id: "large" },
    };
    const { tool, work, observe, read } = scribeHistory(
      key,
      3,
      ({ method, params }) => {
        const readWindow = { source, latestResetRawSeq: null };
        if (method === "chat.message.get") {
          return reason === "window_reset"
            ? { ok: true, message, readWindow }
            : { ok: false, unavailableReason: reason };
        }
        return {
          messages:
            asOptionalRecord(params)?.sessionKey === sibling
              ? [{ role: "user", timestamp: 3, content: "Intact sibling" }]
              : [message],
          offset: 0,
          totalMessages: 1,
          hasMore: false,
          readWindow,
        };
      },
      { sibling },
    );
    const first = await read(0, 1, 64_000);
    if (reason === "window_reset") {
      source = "replacement";
      const reset = await tool.execute("changed", {
        sessionKey: key,
        messageCursor: first.messageCursor,
        conversationOnly: true,
      });
      expect(observe(reset)).toMatchObject({ windowReset: true, messages: [] });
      expect(reset.content).toMatchObject([
        { text: expect.stringContaining("Discard all earlier pages") },
      ]);
      expect((await read(0)).messagePiece).toBeDefined();
    } else {
      expect(first).toMatchObject({
        messages: [],
        contentTruncated: true,
        incompleteReason: expect.stringContaining(reason),
      });
    }
    expect(() => work.publicationWindow(key, 3)).toThrow("No complete read");
    await read(0, 1, 8000, sibling);
    expect(work.publicationWindow(sibling, 3)).toBe(3);
  },
);

it.each([0, 4])(
  "keeps an oversized message incomplete when the full text cannot be recovered (batch=%i)",
  async (batch) => {
    const key = "agent:main:oversized";
    const prompt = [
      "- Conversations: active only, from any time.",
      ...(batch > 0 ? [`- Each run: learn up to ${batch} pending conversations.`] : []),
      "Use knowledge_plan_conversations.",
    ].join("\n");
    const work = ConversationScribeWork.fromPrompt("agent:main:scribe", prompt)!;
    work.observe(
      "sessions_list",
      { details: { sessions: [{ key, updatedAt: 3050 }], hasMore: false } },
      false,
    );
    if (batch > 0) {
      work.inventory();
    }
    work.observe(
      "knowledge_plan_conversations",
      {
        details: {
          pending: [key],
          covered: [],
          ...(batch > 0 ? { coveredCount: 0, remaining: 0 } : {}),
        },
      },
      false,
    );
    const messages = [
      { role: "user", timestamp: 1000, content: "older normal message" },
      { role: "assistant", timestamp: 2000, content: "🦊".repeat(30_000) },
      { role: "user", timestamp: 3000, content: "newest normal message" },
    ];
    const { tool } = historyFixture(pagedSource(messages, 10), {
      historyAfter: (sessionKey, result) => work.historyAfter(sessionKey, result),
      recoveryExhausted: (sessionKey, offset) => work.recoveryExhausted(sessionKey, offset),
    });

    const first = await tool.execute("p0", {
      sessionKey: key,
      conversationOnly: true,
      offset: 0,
      limit: 1,
    });
    work.observe("sessions_history", first, false);
    expect(readHistoryDetails(first)).toMatchObject({
      contentTruncated: false,
      hasMore: true,
      nextOffset: 1,
    });

    const clipped = await tool.execute("p1", {
      sessionKey: key,
      conversationOnly: true,
      offset: 1,
      limit: 2,
    });
    work.observe("sessions_history", clipped, false);
    expect(readHistoryDetails(clipped).contentTruncated).toBe(true);
    if (batch) {
      expect(() => work.finishWindow(key, 3000)).toThrow("limit: 1");
    }
    expect(work.check()).toContain("offset 1");
    expect(work.check()).toContain("maxChars: 64000");

    const retry = await tool.execute("p1-retry", {
      sessionKey: key,
      conversationOnly: true,
      offset: 1,
      limit: 1,
      maxChars: 64_000,
    });
    work.observe("sessions_history", retry, false);
    expect(readHistoryDetails(retry)).toMatchObject({
      contentTruncated: true,
      hasMore: true,
      nextOffset: 2,
    });

    const tail = await tool.execute("p2", {
      sessionKey: key,
      conversationOnly: true,
      offset: 2,
      limit: 1,
    });
    work.observe("sessions_history", tail, false);
    expect(readHistoryDetails(tail)).toMatchObject({
      contentTruncated: false,
      hasMore: false,
    });

    expect(() => work.publicationWindow(key, 3000)).toThrow("No complete read");
    if (batch > 0) {
      expect(work.formatReport("Scribe status: on — 0 learned, 0 remaining")).toBe(
        "Scribe status: needs attention — 0 learned, 0 skipped, 1 incomplete, 0 remaining",
      );
    }
  },
);

const scheduledTodayPrompt = [
  'Scheduled run of the Knowledge scribe "Learn from conversations".',
  "- Conversations: active only, from today on (new conversations only).",
  "Use knowledge_plan_conversations.",
].join("\n");

it("keeps yesterday's unfinished conversations eligible after midnight for scheduled from-today scribes", () => {
  const tz = "America/New_York";
  const now = Date.parse("2026-12-29T00:05:00-05:00");
  const yesterdayLate = Date.parse("2026-12-28T23:50:00-05:00");
  const twoDaysAgo = Date.parse("2026-12-27T23:50:00-05:00");
  const todayEarly = Date.parse("2026-12-29T00:01:00-05:00");

  const scheduled = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    scheduledTodayPrompt,
    tz,
    now,
  )!;
  scheduled.observe(
    "sessions_list",
    {
      details: {
        sessions: [
          { key: "agent:main:two-days", updatedAt: twoDaysAgo },
          { key: "agent:main:yesterday", updatedAt: yesterdayLate },
          { key: "agent:main:today", updatedAt: todayEarly },
        ],
        hasMore: false,
      },
    },
    false,
  );
  expect(scheduled.isListedAt("agent:main:two-days", twoDaysAgo)).toBe(false);
  expect(scheduled.isListedAt("agent:main:yesterday", yesterdayLate)).toBe(true);
  expect(scheduled.isListedAt("agent:main:today", todayEarly)).toBe(true);
  expect(scheduled.carryoverSources()).toEqual([
    { sessionKey: "agent:main:yesterday", updatedAt: yesterdayLate },
  ]);
  expect(
    scheduledKnowledgeScribeBindings({
      declarationKey: "knowledge:scribe:conversations",
      createdAtMs: Date.parse("2026-12-29T09:00:00-05:00"),
      payload: {
        kind: "agentTurn",
        message: "- Conversations: active only, from today on (new conversations only).",
      },
    }),
  ).toEqual({
    knowledge_scribe: "conversations",
    knowledge_scribe_started_at: Date.parse("2026-12-29T09:00:00-05:00"),
  });

  const startedToday = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    scheduledTodayPrompt,
    tz,
    Date.parse("2026-12-29T09:00:00-05:00"),
    Date.parse("2026-12-29T09:00:00-05:00"),
  )!;
  startedToday.observe(
    "sessions_list",
    {
      details: {
        sessions: [
          { key: "agent:main:yesterday", updatedAt: yesterdayLate },
          { key: "agent:main:today", updatedAt: todayEarly },
        ],
        hasMore: false,
      },
    },
    false,
  );
  expect(startedToday.isListedAt("agent:main:yesterday", yesterdayLate)).toBe(false);
  expect(startedToday.isListedAt("agent:main:today", todayEarly)).toBe(true);
  expect(startedToday.carryoverSources()).toEqual([]);

  const onceStart = Date.parse("2026-12-28T23:58:00-05:00");
  const once = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    [
      'Run the Knowledge scribe "Learn from conversations" once, in this conversation.',
      "- Runs once, now, in this turn. Nothing is scheduled.",
      "- Conversations: active only, from today on (new conversations only).",
      "Use knowledge_plan_conversations.",
    ].join("\n"),
    tz,
    onceStart,
  )!;
  once.observe(
    "sessions_list",
    {
      details: {
        sessions: [
          { key: "agent:main:two-days", updatedAt: twoDaysAgo },
          { key: "agent:main:yesterday", updatedAt: yesterdayLate },
          { key: "agent:main:next-day", updatedAt: todayEarly },
        ],
        hasMore: false,
      },
    },
    false,
  );
  expect(once.isListedAt("agent:main:two-days", twoDaysAgo)).toBe(false);
  expect(once.isListedAt("agent:main:yesterday", yesterdayLate)).toBe(true);
  expect(once.isListedAt("agent:main:next-day", todayEarly)).toBe(false);

  const newYearNow = Date.parse("2027-01-01T00:05:00-05:00");
  const newYearsEve = Date.parse("2026-12-31T23:55:00-05:00");
  const newYearScheduled = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    scheduledTodayPrompt,
    tz,
    newYearNow,
  )!;
  newYearScheduled.observe(
    "sessions_list",
    { details: { sessions: [{ key: "agent:main:nye", updatedAt: newYearsEve }], hasMore: false } },
    false,
  );
  expect(newYearScheduled.isListedAt("agent:main:nye", newYearsEve)).toBe(true);
});

it("filters invalid carryover sessionKeys without failing carryoverSources", () => {
  const tz = "America/New_York";
  const now = Date.parse("2026-12-29T00:05:00-05:00");
  const yesterdayLate = Date.parse("2026-12-28T23:50:00-05:00");
  const scheduled = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    scheduledTodayPrompt,
    tz,
    now,
  )!;
  scheduled.observe(
    "sessions_list",
    {
      details: {
        sessions: [
          { key: "agent:main:has space", updatedAt: yesterdayLate },
          { key: `agent:main:${"x".repeat(512)}`, updatedAt: yesterdayLate },
          { key: "", updatedAt: yesterdayLate },
          { key: "agent:main:yesterday-ok", updatedAt: yesterdayLate },
        ],
        hasMore: false,
      },
    },
    false,
  );
  expect(scheduled.carryoverSources()).toEqual([
    { sessionKey: "agent:main:yesterday-ok", updatedAt: yesterdayLate },
  ]);
});

it("bounds uncheckpointed from-today history reads to start of day and does not exit with unread pending sources", async () => {
  const now = Date.parse("2026-12-28T15:00:00-05:00");
  const startOfDay = Date.parse("2026-12-28T00:00:00-05:00");
  const key = "agent:main:long-active";
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from today on (new conversations only).\nUse knowledge_plan_conversations.",
    "America/New_York",
    now,
  )!;
  work.observe(
    "sessions_list",
    { details: { sessions: [{ key, updatedAt: now }], hasMore: false } },
    false,
  );
  work.observe("knowledge_plan_conversations", { details: { pending: [key], covered: [] } }, false);
  expect(work.check(true)).toContain(key);
  expect(work.historyAfter(key)).toBe(startOfDay - 1);
  const { tool } = historyFixture(
    {
      messages: [
        { role: "user", timestamp: startOfDay - 60_000, content: "old message from yesterday" },
        { role: "user", timestamp: startOfDay, content: "midnight boundary message" },
        { role: "assistant", timestamp: now - 1_000, content: "today reply" },
      ],
      offset: 0,
      nextOffset: 3,
      hasMore: true,
      totalMessages: 500,
    },
    { historyAfter: (sessionKey, result) => work.historyAfter(sessionKey, result) },
  );
  const page = await tool.execute("today-only", {
    sessionKey: key,
    conversationOnly: true,
    offset: 0,
  });
  expect(page.details).toMatchObject({
    messages: [
      { timestamp: startOfDay, content: "midnight boundary message" },
      { timestamp: now - 1_000, content: "today reply" },
    ],
    hasMore: false,
  });
});

it("only removes reader-confirmed empty chats from this plan, not later runs", async () => {
  const queued = "agent:main:queued",
    missing = "agent:main:missing";
  const pending = ["agent:main:new", "agent:main:busy", queued, missing];
  for (const arrived of [false, true]) {
    const work = ConversationScribeWork.fromPrompt(
      "agent:main:scribe",
      "- Conversations: active only, from any time.\n- Each run: learn up to 4 pending conversations.\nUse knowledge_plan_conversations.",
    )!;
    const sessions = pending.map((key) => ({ key, updatedAt: arrived ? 300 : 200 }));
    work.observe("sessions_list", { details: { sessions, hasMore: false } }, false);
    work.inventory();
    const { tool } = historyFixture(
      ({ params }) => {
        if (asOptionalRecord(params)?.sessionKey === queued) {
          return {
            messages: [],
            totalMessages: 0,
            hasMore: false,
            offset: 0,
            pendingInputs: { items: [], total: 0, queuedCount: 1 },
          };
        }
        const messages =
          !arrived && asOptionalRecord(params)?.sessionKey === pending[0]
            ? []
            : [{ role: "user", timestamp: 100, content: "new" }];
        return { messages, totalMessages: messages.length, hasMore: false, offset: 0 };
      },
      { historyAfter: (key, result) => work.historyAfter(key, result) },
    );
    const plan = { pending, covered: [], coveredCount: 0, remaining: 0 };
    const empty = await work.confirmedEmpty(plan, {
      ...tool,
      execute: async (...args) => {
        const result =
          asOptionalRecord(args[1])?.sessionKey === missing
            ? { content: [], details: { status: "error", error: `No session found: ${missing}` } }
            : await tool.execute(...args);
        work.observe("sessions_history", result, false);
        return result;
      },
    });
    expect.soft(empty).toEqual(arrived ? [] : [pending[0]]);
    work.observe(
      "knowledge_plan_conversations",
      { details: { ...plan, pending: pending.filter((key) => !empty.includes(key)) } },
      false,
    );
    expect.soft(work.inventory()?.batchLimit).toBe(arrived ? 0 : 1);
    expect(() => work.publicationWindow("agent:main:busy", 100)).toThrow();
    const retry = await tool.execute("retry", {
      sessionKey: missing,
      offset: 0,
      conversationOnly: true,
    });
    work.observe("sessions_history", retry, false);
    expect(() => work.publicationWindow(missing, 100)).not.toThrow();
  }
});

it("resumes a long uncheckpointed conversation from a partial checkpoint without skipping older or newer messages", async () => {
  const key = "agent:main:long-chat";
  const prompt =
    "- Conversations: active only, from any time.\n- Each run: learn up to 2 pending conversations.\nUse knowledge_plan_conversations.";
  const messages = [
    { role: "user", timestamp: 100, content: "oldest decision" },
    { role: "assistant", timestamp: 200, content: "tied older" },
    { role: "user", timestamp: 200, content: "tied newer" },
    { role: "assistant", timestamp: 300, content: "middle reply" },
    { role: "user", timestamp: 400, content: "newest before pause" },
  ];

  const run1 = ConversationScribeWork.fromPrompt("agent:main:scribe", prompt)!;
  run1.observe(
    "sessions_list",
    { details: { sessions: [{ key, updatedAt: 450 }], hasMore: false } },
    false,
  );
  run1.inventory();
  run1.observe(
    "knowledge_plan_conversations",
    { details: { pending: [key], covered: [], coveredCount: 0, remaining: 0 } },
    false,
  );
  const decision = { role: "user", timestamp: 300, content: "keep this decision" };
  const speaker = { senderName: "Kai", senderId: "42", senderUsername: "kai" };
  const media = [{ kind: "image", url: "media://inbound/sketch" }];
  const compact = historyFixture(
    {
      offset: 0,
      nextOffset: 3,
      hasMore: true,
      totalMessages: 4,
      messages: [
        { role: "user", timestamp: 250, content: [], __openclaw: { media } },
        { ...decision, __openclaw: { ...speaker, id: "wire-id" }, idempotencyKey: "wire-key" },
        { role: "assistant", timestamp: 400, content: [{ type: "toolCall", name: "read" }] },
      ],
    },
    { historyAfter: (session, result) => run1.historyAfter(session, result) },
  );
  const first = await compact.tool.execute("compact", {
    sessionKey: key,
    conversationOnly: true,
    offset: 0,
  });
  expect.soft(Value.Check(compact.tool.outputSchema!, first.details)).toBe(true);
  expect(readHistoryDetails(first).messages).toEqual([
    { role: "user", timestamp: 250, content: [], media },
    { ...decision, ...speaker },
  ]);
  expect(first.details).toMatchObject({ through: 400, nextOffset: 3 });
  expect(JSON.stringify(first.content)).not.toMatch(/wire-id|wire-key|toolCall/);
  run1.observe("sessions_history", first, false);
  expect(() => run1.publicationWindow(key, 400)).toThrow("No complete read");
  expect(() => run1.finishWindow(key, 399, true)).toThrow("through: 400");
  expect(run1.finishWindow(key, 400, true)).toEqual({ listedAt: 450, partialBefore: 250 });
  expect(run1.publicationWindow(key, 400, true)).toEqual({ listedAt: 450, partialBefore: 250 });
  const { tool: tool1 } = resumedHistory(run1, messages);
  const page0 = await tool1.execute("p0", {
    sessionKey: key,
    conversationOnly: true,
    offset: 0,
    limit: 2,
  });
  run1.observe("sessions_history", page0, false);
  const page1 = await tool1.execute("p1", {
    sessionKey: key,
    conversationOnly: true,
    offset: (page0.details as { nextOffset: number }).nextOffset,
    limit: 2,
  });
  run1.observe("sessions_history", page1, false);
  expect(() => run1.publicationWindow(key, 400)).toThrow("No complete read");
  const partialWindow = run1.publicationWindow(key, 400, true);
  expect(partialWindow).toEqual({ listedAt: 450, partialBefore: 200 });
  run1.observe(
    "knowledge_finish_conversation",
    {
      details: {
        state: "published",
        sessionKey: key,
        through: 400,
        partialBefore: 200,
        items: [{ key: "checkpoint" }],
      },
    },
    false,
  );
  expect(run1.check()).toBeUndefined();
  expect(run1.formatReport("Scribe status: on — 1 learned, 1 remaining")).toContain("1 remaining");

  const updatedMessages = [
    ...messages,
    { role: "assistant", timestamp: 400, content: "tied arrival at saved upper boundary" },
    { role: "user", timestamp: 500, content: "arrived between runs" },
    { role: "assistant", timestamp: 600, content: "newer reply before gap check" },
  ];
  const run2 = ConversationScribeWork.fromPrompt("agent:main:scribe", prompt)!;
  run2.observe(
    "sessions_list",
    { details: { sessions: [{ key, updatedAt: 650 }], hasMore: false } },
    false,
  );
  run2.inventory();
  run2.observe(
    "knowledge_plan_conversations",
    {
      details: {
        pending: [key],
        covered: [],
        coveredCount: 0,
        remaining: 0,
        previousCursors: [{ sessionKey: key, through: 400, partialBefore: 200 }],
      },
    },
    false,
  );
  const { tool: tool2 } = resumedHistory(run2, updatedMessages);
  const seenTexts: string[] = [];
  const seenStamps: number[] = [];
  let offset: number | undefined = 0;
  let checkedGapRejection = false;
  while (offset !== undefined) {
    const res = await tool2.execute("r2", {
      sessionKey: key,
      conversationOnly: true,
      offset,
      limit: 2,
    });
    run2.observe("sessions_history", res, false);
    const details = readHistoryDetails(res);
    for (const msg of details.messages as Array<{ timestamp: number; content: string }>) {
      seenStamps.push(msg.timestamp);
      seenTexts.push(msg.content);
    }
    if (!checkedGapRejection && details.hasMore) {
      checkedGapRejection = true;
      expect(() => run2.finishWindow(key, 600, true)).toThrow("offset: 2");
      expect(run2.checkReply("Scribe status: failed")).toContain("offset 2");
    }
    offset = details.hasMore ? (details.nextOffset as number) : undefined;
  }
  expect(checkedGapRejection).toBe(true);
  expect(seenStamps).not.toContain(300);
  expect(seenTexts).toContain("tied arrival at saved upper boundary");
  expect(seenTexts).toContain("arrived between runs");
  expect(seenTexts).toContain("newer reply before gap check");
  expect(seenTexts).toContain("tied older");
  expect(seenTexts).toContain("tied newer");
  expect(seenTexts).toContain("oldest decision");
  expect(run2.publicationWindow(key, 600)).toBe(650);

  const filteredOnlyMessages = [
    { role: "toolResult", timestamp: 100, content: "filtered old tool output" },
    { role: "user", timestamp: 300, content: "interior covered message" },
  ];
  const run3 = ConversationScribeWork.fromPrompt("agent:main:scribe", prompt)!;
  run3.observe(
    "sessions_list",
    { details: { sessions: [{ key, updatedAt: 450 }], hasMore: false } },
    false,
  );
  run3.inventory();
  run3.observe(
    "knowledge_plan_conversations",
    {
      details: {
        pending: [key],
        covered: [],
        coveredCount: 0,
        remaining: 0,
        previousCursors: [{ sessionKey: key, through: 400, partialBefore: 200 }],
      },
    },
    false,
  );
  const { tool: tool3 } = resumedHistory(run3, filteredOnlyMessages);
  const emptyResume = await tool3.execute("r3", {
    sessionKey: key,
    conversationOnly: true,
    offset: 0,
    limit: 2,
  });
  run3.observe("sessions_history", emptyResume, false);
  expect(run3.check()).toContain("through: 400");
  expect(run3.publicationWindow(key, 400)).toBe(450);

  const now = Date.parse("2026-12-28T12:00:00Z");
  const thirtyDaysAgo = now - 30 * 86_400_000;
  const scopedPrompt = [
    'Scheduled run of the Knowledge scribe "Learn from conversations".',
    "- Conversations: active only, from the last 30 days.",
    "- Each run: learn up to 8 pending conversations.",
    "Use knowledge_plan_conversations.",
  ].join("\n");
  const scopedMessages = [
    { role: "user", timestamp: thirtyDaysAgo - 86_400_000, content: "older than 30 days" },
    { role: "user", timestamp: now - 1_000, content: "recent message" },
  ];
  const scopedRun = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    scopedPrompt,
    "UTC",
    now,
  )!;
  scopedRun.observe(
    "sessions_list",
    { details: { sessions: [{ key, updatedAt: now }], hasMore: false } },
    false,
  );
  expect(scopedRun.inventory()).toMatchObject({ requiredAfter: thirtyDaysAgo - 1 });
  scopedRun.observe(
    "knowledge_plan_conversations",
    { details: { pending: [key], covered: [], coveredCount: 0, remaining: 0 } },
    false,
  );
  const { tool: scopedTool } = resumedHistory(scopedRun, scopedMessages);
  const scopedPage = await scopedTool.execute("s0", {
    sessionKey: key,
    conversationOnly: true,
    offset: 0,
    limit: 5,
  });
  scopedRun.observe("sessions_history", scopedPage, false);
  expect(scopedRun.publicationWindow(key, now - 1_000)).toEqual({
    listedAt: now,
    coveredFrom: thirtyDaysAgo - 1,
  });
  const corrected = { through: now - 1_000, coveredFrom: thirtyDaysAgo - 1 };
  expect(scopedRun.publicationWindow(key, now - 100)).toMatchObject(corrected);
  scopedRun.observe(
    "knowledge_finish_conversation",
    {
      details: {
        sessionKey: key,
        through: corrected.through,
        state: "published",
        items: [{ key: "checkpoint" }],
      },
    },
    false,
  );
  expect(scopedRun.publicationWindow(key, now - 100)).toEqual({ ...corrected, recoverOnly: true });

  const widenedRun = ConversationScribeWork.fromPrompt("agent:main:scribe", prompt, "UTC", now)!;
  widenedRun.observe(
    "sessions_list",
    { details: { sessions: [{ key, updatedAt: now }], hasMore: false } },
    false,
  );
  widenedRun.inventory();
  widenedRun.observe(
    "knowledge_plan_conversations",
    {
      details: {
        pending: [key],
        covered: [],
        coveredCount: 0,
        remaining: 0,
        previousCursors: [
          { sessionKey: key, through: now - 1_000, coveredFrom: thirtyDaysAgo - 1 },
        ],
      },
    },
    false,
  );
  const { tool: widenedTool } = resumedHistory(widenedRun, scopedMessages);
  const widenedPage = await widenedTool.execute("w0", {
    sessionKey: key,
    conversationOnly: true,
    offset: 0,
    limit: 5,
  });
  widenedRun.observe("sessions_history", widenedPage, false);
  expect(
    (readHistoryDetails(widenedPage).messages as Array<{ content: string }>).map((m) => m.content),
  ).toContain("older than 30 days");
  expect(widenedRun.publicationWindow(key, now - 1_000)).toBe(now);
});

it("aligns defaultAfter with earliestDay for midnight carryover and supports widening before and after partial reads", async () => {
  const tz = "America/New_York";
  const now = Date.parse("2026-12-29T00:05:00-05:00");
  const yesterdayStart = Date.parse("2026-12-28T00:00:00-05:00");
  const yesterdayMsgAt = Date.parse("2026-12-28T23:45:00-05:00");
  const yesterdayUpdatedAt = Date.parse("2026-12-28T23:50:00-05:00");
  const twoDaysAgoMsgAt = Date.parse("2026-12-27T23:00:00-05:00");
  const carryKey = "agent:main:yesterday-carry-bounded";

  const carryWork = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    [
      'Scheduled run of the Knowledge scribe "Learn from conversations".',
      "- Conversations: active only, from today on (new conversations only).",
      "- Each run: learn up to 8 pending conversations.",
      "Use knowledge_plan_conversations.",
    ].join("\n"),
    tz,
    now,
    Date.parse("2026-12-20T09:00:00-05:00"),
  )!;
  carryWork.observe(
    "sessions_list",
    { details: { sessions: [{ key: carryKey, updatedAt: yesterdayUpdatedAt }], hasMore: false } },
    false,
  );
  expect(carryWork.requiredAfter()).toBe(yesterdayStart - 1);
  expect(carryWork.carryoverSources()).toEqual([
    { sessionKey: carryKey, updatedAt: yesterdayUpdatedAt },
  ]);
  expect(carryWork.inventory()).toMatchObject({ requiredAfter: yesterdayStart - 1 });
  carryWork.observe(
    "knowledge_plan_conversations",
    { details: { pending: [carryKey], covered: [], coveredCount: 0, remaining: 0 } },
    false,
  );
  expect(carryWork.historyAfter(carryKey)).toBe(yesterdayStart - 1);
  const { tool: carryTool } = historyFixture(
    {
      messages: [
        { role: "user", timestamp: twoDaysAgoMsgAt, content: "too old message" },
        { role: "user", timestamp: yesterdayMsgAt, content: "yesterday carryover message" },
      ],
      offset: 0,
      nextOffset: 2,
      hasMore: true,
      totalMessages: 50,
    },
    { historyAfter: (sessionKey, result) => carryWork.historyAfter(sessionKey, result) },
  );
  const carryPage = await carryTool.execute("carry-0", {
    sessionKey: carryKey,
    conversationOnly: true,
    offset: 0,
  });
  carryWork.observe("sessions_history", carryPage, false);
  expect(readHistoryDetails(carryPage)).toMatchObject({
    messages: [{ timestamp: yesterdayMsgAt, content: "yesterday carryover message" }],
    hasMore: false,
  });
  expect(carryWork.publicationWindow(carryKey, yesterdayMsgAt)).toEqual({
    listedAt: yesterdayUpdatedAt,
    coveredFrom: yesterdayStart - 1,
  });

  const key = "agent:main:widen-partial-flow";
  const allTimePrompt = [
    'Scheduled run of the Knowledge scribe "Learn from conversations".',
    "- Conversations: active only, from any time.",
    "- Each run: learn up to 8 pending conversations.",
    "Use knowledge_plan_conversations.",
  ].join("\n");
  const historyMessages = [
    { role: "user", timestamp: 100, content: "ancient 1" },
    { role: "assistant", timestamp: 200, content: "ancient 2" },
    { role: "user", timestamp: 300, content: "older 3" },
    { role: "assistant", timestamp: 400, content: "older 4" },
    { role: "user", timestamp: 700, content: "scoped covered" },
    { role: "assistant", timestamp: 1000, content: "scoped end" },
    { role: "user", timestamp: 1050, content: "partial boundary" },
    { role: "assistant", timestamp: 1100, content: "newest arrival" },
  ];

  const partialThenWiden = ConversationScribeWork.fromPrompt("agent:main:scribe", allTimePrompt)!;
  partialThenWiden.observe(
    "sessions_list",
    { details: { sessions: [{ key, updatedAt: 1150 }], hasMore: false } },
    false,
  );
  partialThenWiden.inventory();
  partialThenWiden.observe(
    "knowledge_plan_conversations",
    {
      details: {
        pending: [key],
        covered: [],
        coveredCount: 0,
        remaining: 0,
        previousCursors: [
          {
            sessionKey: key,
            through: 1100,
            partialBefore: 1050,
            resumeAfter: 1000,
            coveredFrom: 500,
          },
        ],
      },
    },
    false,
  );
  expect(partialThenWiden.historyAfter(key)).toBeUndefined();
  const { tool: toolPtw } = resumedHistory(partialThenWiden, historyMessages);
  const ptwTexts: string[] = [];
  let ptwOffset: number | undefined = 0;
  while (ptwOffset !== undefined) {
    const res = await toolPtw.execute("ptw", {
      sessionKey: key,
      conversationOnly: true,
      offset: ptwOffset,
      limit: 2,
    });
    partialThenWiden.observe("sessions_history", res, false);
    const details = readHistoryDetails(res);
    for (const msg of details.messages as Array<{ content: string }>) {
      ptwTexts.push(msg.content);
    }
    ptwOffset = details.hasMore ? (details.nextOffset as number) : undefined;
  }
  expect(ptwTexts).toContain("ancient 1");
  expect(ptwTexts).toContain("older 4");
  expect(partialThenWiden.publicationWindow(key, 1100)).toBe(1150);

  const widenRun1 = ConversationScribeWork.fromPrompt("agent:main:scribe", allTimePrompt)!;
  widenRun1.observe(
    "sessions_list",
    { details: { sessions: [{ key, updatedAt: 1050 }], hasMore: false } },
    false,
  );
  widenRun1.inventory();
  widenRun1.observe(
    "knowledge_plan_conversations",
    {
      details: {
        pending: [key],
        covered: [],
        coveredCount: 0,
        remaining: 0,
        previousCursors: [{ sessionKey: key, through: 1000, coveredFrom: 500 }],
      },
    },
    false,
  );
  const { tool: toolW1 } = resumedHistory(widenRun1, historyMessages.slice(0, 6));
  const w1p0 = await toolW1.execute("w1-0", {
    sessionKey: key,
    conversationOnly: true,
    offset: 0,
    limit: 2,
  });
  widenRun1.observe("sessions_history", w1p0, false);
  const w1p1 = await toolW1.execute("w1-1", {
    sessionKey: key,
    conversationOnly: true,
    offset: readHistoryDetails(w1p0).nextOffset as number,
    limit: 2,
  });
  widenRun1.observe("sessions_history", w1p1, false);
  expect(widenRun1.publicationWindow(key, 1000, true)).toEqual({
    listedAt: 1050,
    partialBefore: 300,
  });

  const widenRun2 = ConversationScribeWork.fromPrompt("agent:main:scribe", allTimePrompt)!;
  widenRun2.observe(
    "sessions_list",
    { details: { sessions: [{ key, updatedAt: 1050 }], hasMore: false } },
    false,
  );
  widenRun2.inventory();
  widenRun2.observe(
    "knowledge_plan_conversations",
    {
      details: {
        pending: [key],
        covered: [],
        coveredCount: 0,
        remaining: 0,
        previousCursors: [{ sessionKey: key, through: 1000, partialBefore: 300, coveredFrom: 500 }],
      },
    },
    false,
  );
  const { tool: toolW2 } = resumedHistory(widenRun2, historyMessages.slice(0, 6));
  const w2Texts: string[] = [];
  let w2Offset: number | undefined = 0;
  while (w2Offset !== undefined) {
    const res = await toolW2.execute("w2", {
      sessionKey: key,
      conversationOnly: true,
      offset: w2Offset,
      limit: 2,
    });
    widenRun2.observe("sessions_history", res, false);
    const details = readHistoryDetails(res);
    for (const msg of details.messages as Array<{ content: string }>) {
      w2Texts.push(msg.content);
    }
    w2Offset = details.hasMore ? (details.nextOffset as number) : undefined;
  }
  expect(w2Texts).toContain("ancient 1");
  expect(w2Texts).toContain("ancient 2");
  expect(w2Texts).not.toContain("older 4");
  expect(w2Texts).not.toContain("scoped covered");
  expect(widenRun2.publicationWindow(key, 1000)).toBe(1050);
});

it("keeps readable rows ahead of a clipped row and defers only the refused source", async () => {
  const key = "agent:main:long";
  const other = "agent:main:other";
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from any time.\n- Each run: learn up to 2 pending conversations.\nUse knowledge_plan_conversations.",
  )!;
  work.observe(
    "sessions_list",
    {
      details: { sessions: [key, other].map((id) => ({ key: id, updatedAt: 10 })), hasMore: false },
    },
    false,
  );
  work.inventory();
  work.observe(
    "knowledge_plan_conversations",
    { details: { pending: [key, other], covered: [], coveredCount: 0, remaining: 0 } },
    false,
  );
  const { tool } = resumedHistory(
    work,
    ["x".repeat(65000), "first", "second"].map((content, i) => ({
      content,
      role: "user",
      timestamp: i + 1,
    })),
  );
  const read = async (offset: number, sessionKey = key, limit = 200) => {
    const page = await tool.execute("read", {
      sessionKey,
      offset,
      limit,
      maxChars: 64000,
      conversationOnly: true,
    });
    work.observe("sessions_history", page, false);
    return page.details;
  };
  expect(await read(0)).toMatchObject({
    contentTruncated: false,
    nextOffset: 2,
    messages: [{ content: "first" }, { content: "second" }],
  });
  expect(() => work.finishWindow(key, 3)).toThrow("offset: 2");
  expect(await read(2)).toMatchObject({ contentTruncated: true });
  expect(() => work.finishWindow(key, 3)).toThrow("limit: 1");
  expect(work.inventory()?.outstanding).toContain(key);
  expect(() => work.finishWindow(key, 3)).toThrow("Nothing was published");
  expect(work.inventory()?.outstanding).toEqual([other]);
  expect(work.checkReply("Scribe status: failed")).toContain(other);
  await read(0, other, 1);
  expect(work.finishWindow(other, 3, true)).toMatchObject({ partialBefore: 3 });
  work.observe("knowledge_finish_conversation", {}, true);
  expect(work.checkReply("Scribe status: failed")).toBeUndefined();
  expect(work.finishWindow(other, 3, true)).toMatchObject({ partialBefore: 3 });
  work.observe(
    "knowledge_finish_conversation",
    {
      details: {
        sessionKey: other,
        through: 3,
        partialBefore: 3,
        state: "published",
        items: [{ key: "checkpoint" }],
      },
    },
    false,
  );
  expect(work.checkReply("Scribe status: on")).toContain("Leave deferred checkpoints unchanged");
  work.observe("sessions_history", {}, true);
  expect(work.checkReply("Scribe status: failed")).toBeUndefined();
});
