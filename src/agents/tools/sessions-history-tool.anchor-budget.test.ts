import "../../test-utils/prepare-compiled-subprocesses.js";
import { expect, it } from "vitest";
import { ConversationScribeWork } from "../knowledge-conversation-scribe.js";
import { createSessionsHistoryTool } from "./sessions-history-tool.js";
import {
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

// Shrinking the requested limit preserves the Gateway's centered window. An
// asymmetric page can continue in either direction; it is not a second local
// older-first selector. Exercise whole rows and the anchor, not an array budget.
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
      // A later terminal page must not cover the unread gap.
      await read("main", 2, 1);
      expect(() => work.publicationWindow("main", 1003)).toThrow("No complete read");
      expect(work.check()).toContain("agent:main:readable");
    }
    await read("agent:main:readable", 0);
    expect(work.publicationWindow("agent:main:readable", 2000)).toBe(2046);
    if (kind !== "narrowed") {
      // The publisher's terminal result is external I/O to this run-local guard.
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
