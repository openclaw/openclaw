import { createSessionProjection, reduceSessionProjection } from "@openclaw/gateway-client/browser";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { prepareChatHistorySegment } from "../../../ui/src/pages/chat/chat-history-window.ts";
import { makeChatHost } from "../../../ui/src/pages/chat/chat-host.test-support.ts";
import { admitChatHistoryPages } from "../../../ui/src/pages/chat/chat-pane-history-packets.runtime.ts";
import {
  getChatSessionProjection,
  publishChatSessionProjection,
} from "../../../ui/src/pages/chat/history-merge.ts";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { decodeChatHistoryPageCursor } from "../chat-history-page-cursor.js";
import { prepareChatHistoryResponsePage } from "../chat-history-response-page.js";
import { serializeGatewayFrame } from "../serialized-json.js";
import { readChatHistoryMessageId } from "../session-history-tail.js";
import {
  expectHistoryError,
  historyPayload,
  historyRpc,
  seedHistorySession,
  seedHistoryTranscript,
  withHistoryState,
  withCliHistory,
} from "./chat-history-fixture.test-support.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";

it("restores a loaded range from fresh merged positions without widening on hidden or lost IDs", () =>
  withCliHistory(async ({ scope: target, native, append, write, timestamp }) => {
    await upsertSessionEntryCore(target, { sessionStartedAt: timestamp - 1 });
    await append("user", "Earlier", timestamp, {}, "earlier");
    await append("user", "Worker update", timestamp + 1, {
      __openclaw: { idempotencyKey: "worker-run:user" },
      provenance: { kind: "inter_session", sourceTool: "sessions_send", sourceRole: "subagent" },
    });
    await append(
      "assistant",
      "Worker acknowledgement",
      timestamp + 2,
      {
        __openclaw: { runId: "worker-run" },
      },
      "hidden",
    );
    await append(
      "assistant",
      "First loaded".repeat(40),
      timestamp + 3,
      {
        __openclaw: { runId: "visible-run" },
      },
      "start",
    );
    await append("user", "Newest", timestamp + 9, {}, "end");
    const imports = ["a", "b", "c"].map((id, i) =>
      native(id, "user", id.repeat(300), timestamp + 4 + i),
    );
    await write([
      native("native-prompt", "user", "Worker update", timestamp + 1),
      native(
        "native-hidden",
        "assistant",
        "Private native acknowledgement",
        timestamp + 2,
        "native-prompt",
      ),
      ...imports,
    ]);
    const rpc = historyRpc(await createHistoryReadContext(), target.sessionKey);
    const read = async (params: Record<string, unknown>, acceptsSerializedJson = true) => {
      const payload = historyPayload(await rpc("chat.history", params, { acceptsSerializedJson }));
      return JSON.parse(serializeGatewayFrame({ type: "res", payload }).toString())
        .payload as Record<string, unknown>;
    };
    expect(messageIds(await read({ limit: 20 }))).toEqual([
      "earlier",
      "start",
      "a",
      "b",
      "c",
      "end",
    ]);
    const { olderCursor: cursor } = await read({ limit: 1 });
    const restore = (startMessageId: string, limit = 6, maxBytes?: number) => ({
      cursor,
      limit,
      maxBytes,
      restoreRange: { startMessageId, fallbackLimit: 2 },
    });
    const full = await read(restore("start"));
    expect(messageIds(full)).toEqual(["start", "a", "b", "c"]);
    expect(full).not.toHaveProperty("restoreRangeContinues");
    expect(messageIds(await read({ cursor: full.olderCursor, limit: 4 }))).toEqual(["earlier"]);
    const expectFallback = (page: Record<string, unknown>, ordinary: Record<string, unknown>) => {
      expect(page).toMatchObject({
        messages: ordinary.messages,
        olderCursor: ordinary.olderCursor,
        newerCursor: ordinary.newerCursor,
      });
      expect(page).not.toHaveProperty("restoreRangeContinues");
    };
    const fallback = await read({ cursor, limit: 2 });
    expect(messageIds(fallback)).toEqual(["b", "c"]);
    for (const params of [
      restore("start", 3),
      restore("hidden", 8),
      restore("native-hidden", 8),
      restore("a"),
      restore("missing"),
      restore("end"),
    ]) {
      expectFallback(await read(params), fallback);
    }
    const maxBytes = Math.max(
      1024,
      Buffer.byteLength(JSON.stringify((await read({ cursor, limit: 3 })).messages)),
    );
    const clipped = await read({ cursor, limit: 4, maxBytes });
    expect(messageIds(clipped)).toEqual(["a", "b", "c"]);
    for (const encoded of [true, false]) {
      const partial = await read(restore("start", 6, maxBytes), encoded);
      expect(partial).toMatchObject({
        messages: clipped.messages,
        olderCursor: clipped.olderCursor,
        restoreRangeContinues: true,
      });
      const last = await read(
        {
          cursor: partial.olderCursor,
          limit: 6,
          maxBytes,
          restoreRange: { startMessageId: "start", fallbackLimit: 1 },
        },
        encoded,
      );
      expect(messageIds(last)).toEqual(["start"]);
      expect(last).not.toHaveProperty("restoreRangeContinues");
    }
    for (const id of ["hidden", "native-hidden", "missing"]) {
      expectFallback(await read(restore(id, 8, maxBytes)), fallback);
    }
    const sameCount = await read({
      cursor,
      limit: 6,
      maxBytes,
      restoreRange: { startMessageId: "start", fallbackLimit: 3 },
    });
    expect(sameCount).toMatchObject({
      messages: clipped.messages,
      olderCursor: clipped.olderCursor,
      restoreRangeContinues: true,
    });
    await write([
      native("earlier", "assistant", "A colliding cutoff", timestamp + 4),
      ...imports.slice(1),
      native("hidden", "user", "Different visible row, same ID", timestamp + 7),
    ]);
    const stale = await read({ cursor, limit: 2 });
    expect(stale.windowReset).toBe(true);
    expect(await read(restore("start"))).toMatchObject({
      messages: stale.messages,
      windowReset: true,
    });
    const fresh = (await read({ limit: 1 })).olderCursor;
    const next = await read({ cursor: fresh, limit: 2 });
    expect(messageIds(next)).toEqual(["c", "hidden"]);
    const four = await read({ cursor: fresh, limit: 4 });
    expect(messageIds(four)).toEqual(["earlier", "b", "c", "hidden"]);
    const ambiguousCut = await read({
      ...restore("start", 6, Buffer.byteLength(JSON.stringify(four.messages))),
      cursor: fresh,
    });
    expectFallback(ambiguousCut, next);
    for (const id of ["start", "a", "hidden"]) {
      expectFallback(await read({ ...restore(id), cursor: fresh }), next);
    }
  }));

it("fills an older range with previews of large stored replies in one response", () =>
  withCliHistory(async ({ scope, native, append, write, timestamp }) => {
    await append("user", "Unread", timestamp, {}, "unread");
    await append("user", "First loaded", timestamp + 1, {}, "start");
    const ids = Array.from({ length: 9 }, (_, i) => `reply-${i}`);
    const blocks = Array.from({ length: 160 }, () => ({ type: "text", text: "x".repeat(5_000) }));
    await write(
      ids.map((id, i) =>
        native(
          id,
          "assistant",
          i === ids.length - 1 ? blocks : id + "x".repeat(800_000),
          timestamp + 2 + i,
        ),
      ),
    );
    await append("user", "Latest", timestamp + 20, {}, "end");
    const request = historyRpc(await createHistoryReadContext(), scope.sessionKey);
    const read = async (params: Record<string, unknown>) =>
      historyPayload(await request("chat.history", params));
    const { olderCursor: cursor } = await read({ limit: 1 });
    const restored = await read({
      cursor,
      limit: 10,
      restoreRange: { startMessageId: "start", fallbackLimit: 9 },
    });
    expect(messageIds(restored)).toEqual(["start", ...ids]);
    expect(restored.messages).toHaveProperty(
      [String(ids.length), "__openclaw", "reason"],
      "oversized",
    );
    expect(messageIds(await read({ cursor: restored.olderCursor }))).toEqual(["unread"]);
  }));

const scope = {
  agentId: "main",
  sessionKey: "agent:main:anchored-page-cursor",
  sessionId: "anchored-page-cursor",
};
const makeMessage = (content: string, extra: Record<string, unknown> = {}) => ({
  role: "assistant",
  content,
  ...extra,
});

async function seedHistory(
  messages: Record<string, unknown>[],
  entryOptions: { sessionStartedAt?: number } = {},
) {
  await captureRuntimeConfigAsyncReader()();
  await seedHistorySession(scope.sessionId, entryOptions);
  await seedHistoryTranscript(
    scope,
    messages.map((message, index) => [`message-${index}`, message]),
  );
  const context = await createHistoryReadContext();
  const request = historyRpc(context, scope.sessionKey);
  const send = (params: Record<string, unknown>) =>
    request("chat.history", params, { acceptsSerializedJson: true });
  const read = async (params: Record<string, unknown>) => {
    const response = await request("chat.history", params, { acceptsSerializedJson: true });
    const payload = historyPayload(response);
    const frame = serializeGatewayFrame({ type: "res", payload }).toString();
    expect(Buffer.byteLength(frame)).toBeLessThan(1_000_000);
    return expectDefined(asOptionalRecord(JSON.parse(frame).payload), "history response");
  };
  return { send, read };
}

function messageIds(page: Record<string, unknown>) {
  expect(Array.isArray(page.messages)).toBe(true);
  return (page.messages as unknown[]).map(readChatHistoryMessageId);
}

async function walkPages(
  initial: Record<string, unknown>,
  direction: "olderCursor" | "newerCursor",
  read: Awaited<ReturnType<typeof seedHistory>>["read"],
  params: Record<string, unknown>,
  maxPages: number,
) {
  const used = new Set<string>();
  const ids: Array<string | undefined> = [];
  let emptyPages = 0;
  let page = initial;
  while (typeof page[direction] === "string") {
    const cursor = page[direction];
    expect(used.has(cursor)).toBe(false);
    used.add(cursor);
    expect(used.size).toBeLessThan(maxPages);
    page = await read({ cursor, ...params });
    const next = messageIds(page);
    emptyPages += Number(next.length === 0);
    ids.push(...next);
  }
  return { ids, emptyPages };
}

it("keeps every source fragment when a one-message tail is followed by older history", async () => {
  await withHistoryState(async () => {
    const segment = (id: string, text: string, phase: string) => ({
      type: "text",
      text,
      textSignature: JSON.stringify({ v: 1, id, phase }),
    });
    const { read } = await seedHistory([
      { role: "user", content: "Earlier question" },
      {
        role: "assistant",
        content: [
          segment("fragment-a", "Commentary A", "commentary"),
          segment("fragment-b", "Commentary B", "commentary"),
          segment("final", "Final answer", "final_answer"),
        ],
      },
    ]);
    const tail = await read({ limit: 1 });
    expect(tail.nextOffset).toBe(1);
    const older = await read({ offset: tail.nextOffset, limit: 1 });
    expect(tail.messages).toMatchObject([
      {
        role: "assistant",
        content: [{ type: "text", text: "Commentary A" }],
        openclawStreamFallback: { itemId: "fragment-a" },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Commentary B" }],
        openclawStreamFallback: { itemId: "fragment-b" },
      },
      { role: "assistant", content: [{ type: "text", text: "Final answer" }] },
    ]);
    expect(older.messages).toMatchObject([{ role: "user", content: "Earlier question" }]);
    expect(older.hasMore).toBe(false);
  });
});

it.each(["olderCursor", "newerCursor"] as const)(
  "refines the same %s from eighty raw sources to one complete projected source",
  async (direction) => {
    await withHistoryState(async () => {
      const fragments = Array.from({ length: 401 }, (_, index) => ({
        type: "text",
        text: `Fragment ${index}`,
        textSignature: JSON.stringify({ v: 1, id: `fragment-${index}`, phase: "commentary" }),
      }));
      const { read } = await seedHistory([
        makeMessage("Before", { role: "user" }),
        { role: "assistant", content: fragments },
        makeMessage("After", { role: "user" }),
      ]);
      const initial = await read({
        messageId: direction === "olderCursor" ? "message-2" : "message-0",
        limit: 1,
      });
      const cursor = expectDefined(initial[direction], "original opaque edge");
      const broad = await read({ cursor, limit: 80, maxBytes: 256 * 1024 });
      const refined = await read({ cursor, limit: 1, maxBytes: 256 * 1024 });
      expect(messageIds(broad)).toEqual(
        direction === "olderCursor"
          ? ["message-0", ...Array.from({ length: 401 }, () => "message-1")]
          : [...Array.from({ length: 401 }, () => "message-1"), "message-2"],
      );
      expect(messageIds(refined)).toEqual(Array.from({ length: 401 }, () => "message-1"));
      expect(refined.messages).toEqual(
        (broad.messages as unknown[]).filter(
          (message) => readChatHistoryMessageId(message) === "message-1",
        ),
      );
      const continuation = await read({
        cursor: expectDefined(refined[direction], "refined opaque continuation"),
        limit: 1,
      });
      expect(messageIds(continuation)).toEqual([
        direction === "olderCursor" ? "message-0" : "message-2",
      ]);
      const reverse = direction === "olderCursor" ? "newerCursor" : "olderCursor";
      expect(messageIds(await read({ cursor: continuation[reverse], limit: 1 }))).toEqual(
        messageIds(refined),
      );
    });
  },
);

it.each(["anchor", "tail", "offset"] as const)(
  "walks both sides of a byte-limited %s page without gaps and rejects replaced transcripts",
  async (selector) => {
    await withHistoryState(async () => {
      const { read, send } = await seedHistory(
        Array.from({ length: 13 }, (_, index) => ({
          role: index % 2 === 0 ? "user" : "assistant",
          content: `Message ${index}: ${"x".repeat(100_000)}`,
        })),
      );
      const before = await loadTranscriptEvents(scope);
      const initial = await read({
        ...(selector === "anchor"
          ? { messageId: "message-6" }
          : selector === "offset"
            ? { offset: 4 }
            : {}),
        limit: 13,
        maxChars: 200_000,
      });
      const initialIds = messageIds(initial);
      expect(initialIds.length).toBeGreaterThan(0);
      expect(initial.olderCursor).toEqual(expect.any(String));
      if (selector === "anchor") {
        expect(initialIds).toContain("message-6");
      }
      expect(Boolean(initial.newerCursor)).toBe(selector !== "tail");
      const seen = [...initialIds];
      for (const direction of ["olderCursor", "newerCursor"] as const) {
        const page = await walkPages(
          initial,
          direction,
          read,
          { limit: 13, maxChars: 200_000, maxBytes: 2_000_000 },
          13,
        );
        seen.push(...page.ids);
      }
      const expectedIds = Array.from({ length: 13 }, (_, index) => `message-${index}`);
      const compareIds = (a: string | undefined, b: string | undefined) =>
        String(a).localeCompare(String(b));
      expect(seen.toSorted(compareIds)).toEqual(expectedIds.toSorted(compareIds));
      expect(await loadTranscriptEvents(scope)).toEqual(before);

      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: "agent:main:unrelated" },
        { sessionId: "unrelated", updatedAt: 1 },
      );
      expectHistoryError(
        await send({
          sessionKey: "agent:main:unrelated",
          cursor: initial.olderCursor,
        }),
        {
          code: "INVALID_REQUEST",
          message: "sessionId does not belong to sessionKey",
        },
      );

      await seedHistoryTranscript(scope, [
        ["message-4", makeMessage("A different transcript generation", { role: "user" })],
      ]);
      expect(await read({ cursor: initial.olderCursor })).toMatchObject({
        messages: [],
        windowReset: true,
      });
    });
  },
);

it.each([undefined, 0])("pages across a dense silent gap from offset %s", async (offset) => {
  await withHistoryState(async () => {
    const { read } = await seedHistory([
      makeMessage("Older question", { role: "user" }),
      makeMessage("Older answer"),
      ...Array.from({ length: 80 }, () => makeMessage("NO_REPLY")),
      makeMessage("Latest answer"),
    ]);
    const first = await read({ limit: 1, offset, maxChars: 100 });
    expect(messageIds(first)).toEqual(["message-82"]);
    expect(first.hasMore).toBe(true);
    expect(first.nextOffset).toBe(1);
    expect(typeof first.olderCursor).toBe("string");
    expect(decodeChatHistoryPageCursor(String(first.olderCursor))).toMatchObject({
      messageId: "message-80",
      direction: "older",
    });
    expect(
      await walkPages(first, "olderCursor", read, { limit: 100, maxChars: 100 }, 3),
    ).toMatchObject({
      ids: ["message-0", "message-1"],
    });
    const older = await read({ limit: 2, offset: first.nextOffset, maxChars: 100 });
    expect(messageIds(older)).toEqual(["message-0", "message-1"]);
    expect(older.hasMore).toBe(false);
    expect(older.nextOffset).toBeUndefined();
  });
});

it.each([false, true])("terminates a hidden prefix with tool-only tail=%s", async (toolOnly) => {
  await withHistoryState(async () => {
    const { read } = await seedHistory([
      ...Array.from({ length: 50 }, () => makeMessage("Hidden", { display: false })),
      ...(toolOnly ? [makeMessage("Synthetic file contents", { role: "toolResult" })] : []),
    ]);
    for (const params of [{ limit: 2 }, { limit: 2, offset: 0 }]) {
      const tail = await read(params);
      expect(tail).toMatchObject({ hasMore: false });
      expect(tail.messages).toHaveLength(toolOnly ? 1 : 0);
      expect([tail.olderCursor, tail.newerCursor, tail.nextOffset]).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
    }
  });
});

it("consumes a sparse empty tail's raw cursor after an earlier live receipt is admitted", async () => {
  await withHistoryState(async () => {
    const { read } = await seedHistory([
      { role: "user", content: "Earlier question" },
      { role: "user", content: "Late user receipt" },
      makeMessage("Visible reply before the hidden suffix"),
      ...Array.from({ length: 300 }, () => makeMessage("x".repeat(1024), { display: false })),
    ]);
    const tail = await read({ limit: 1, maxBytes: 1024 });
    expect(tail).toMatchObject({ messages: [], hasMore: true });
    expect(tail.newerCursor).toBeUndefined();
    const cursor = expectDefined(
      typeof tail.olderCursor === "string" ? tail.olderCursor : undefined,
      "sparse raw older cursor",
    );
    const receiptPage = await read({ messageId: "message-1", limit: 1 });
    expect(messageIds(receiptPage)).toEqual(["message-1"]);
    const receipt = expectDefined(
      Array.isArray(receiptPage.messages) ? receiptPage.messages[0] : undefined,
      "durable user receipt",
    );
    const pagination = { hasMore: true as const, olderCursor: cursor };
    const live = reduceSessionProjection(createSessionProjection(), {
      type: "messagePersisted",
      message: receipt,
    });
    const host = makeChatHost({
      sessionKey: scope.sessionKey,
      currentSessionId: scope.sessionId,
      chatHistoryPagination: {
        ...pagination,
        segments: [prepareChatHistorySegment([], pagination)],
      },
    });
    publishChatSessionProjection(host, live);
    publishChatSessionProjection(host, getChatSessionProjection(host));
    expect(host.chatMessages).toEqual([receipt]);
    expect(host.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: cursor });
    expect(host.chatHistoryPagination.segments?.flatMap((segment) => segment.sources)).toEqual([
      "id:message-1",
    ]);

    const older = await read({ cursor, limit: 80, maxBytes: 256 * 1024 });
    expect(messageIds(older)).toEqual(["message-0", "message-1", "message-2"]);
    expect(older.olderCursor).toBeUndefined();
    const messages = expectDefined(
      Array.isArray(older.messages) ? older.messages : undefined,
      "older messages",
    );
    const result = {
      messages,
      newerCursor: typeof older.newerCursor === "string" ? older.newerCursor : undefined,
    };
    expect(admitChatHistoryPages(host, [result], "older")).toBe("messages");
    const expected = ["message-0", "message-1", "message-2"];
    expect(host.chatMessages.map(readChatHistoryMessageId)).toEqual(expected);
    expect(host.chatHistoryPagination.hasMore).toBe(false);
    expect(host.chatHistoryPagination.hasNewer).toBeUndefined();
    expect(host.chatHistoryPagination.segments?.[0]?.sources).toEqual(
      expected.map((id) => `id:${id}`),
    );
    expect(host.chatHistoryPagination.segments?.at(-1)).toMatchObject({
      sources: [],
      olderCursor: cursor,
      hasOlder: true,
      hasNewer: false,
    });
    expect(admitChatHistoryPages(host, [result], "older")).toBe(false);
    expect(host.chatMessages.map(readChatHistoryMessageId)).toEqual(expected);
    expect(host.chatHistoryPagination.hasMore).toBe(false);
    expect(host.chatHistoryPagination.hasNewer).toBeUndefined();
  });
});

it.each([undefined, 0, 4])(
  "issues append-stable, reversible cursors for an ordinary offset %s page",
  async (offset) => {
    await withHistoryState(async () => {
      const { read } = await seedHistory(
        Array.from({ length: 9 }, (_, index) =>
          makeMessage(`Message ${index}`, { role: index % 2 ? "assistant" : "user" }),
        ),
      );
      const end = 9 - (offset ?? 0);
      const initial = await read({ limit: 2, ...(offset === undefined ? {} : { offset }) });
      expect(messageIds(initial)).toEqual([`message-${end - 2}`, `message-${end - 1}`]);
      expect(initial.olderCursor).toEqual(expect.any(String));
      expect(Boolean(initial.newerCursor)).toBe((offset ?? 0) > 0);
      await appendTranscriptMessage(scope, {
        eventId: "appended-after-page",
        message: { role: "user", content: "Appended after opening the page" },
      });
      const older = await read({ cursor: initial.olderCursor, limit: 2 });
      expect(messageIds(older)).toEqual([`message-${end - 4}`, `message-${end - 3}`]);
      const reversed = await read({ cursor: older.newerCursor, limit: 2 });
      expect(messageIds(reversed)).toEqual(messageIds(initial));
      const walk = await walkPages(initial, "olderCursor", read, { limit: 2 }, 9);
      expect(walk.ids.toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual(
        Array.from({ length: end - 2 }, (_, index) => `message-${index}`).toSorted(),
      );
    });
  },
);

it.each([
  ["olderCursor", "display flags", false],
  ["olderCursor", "stale announce pairs", false],
  ["newerCursor", "display flags", false],
  ["newerCursor", "stale announce pairs", false],
  ["olderCursor", "display flags", true],
  ["olderCursor", "stale announce pairs", true],
  ["newerCursor", "display flags", true],
  ["newerCursor", "stale announce pairs", true],
] as const)(
  "%s advances through pages hidden by %s with a one-message limit (ordinary=%s)",
  async (direction, hiddenBy, ordinary) => {
    await withHistoryState(async () => {
      const announcePair = hiddenBy === "stale announce pairs";
      const { read } = await seedHistory(
        [
          makeMessage("First visible message", { role: "user" }),
          announcePair
            ? {
                role: "user",
                content: "Old worker announcement",
                timestamp: 1000,
                provenance: { kind: "inter_session", sourceTool: "subagent_announce" },
              }
            : makeMessage("Hidden one", { display: false }),
          announcePair
            ? makeMessage("Old paired reply", { timestamp: 1500 })
            : makeMessage("Hidden two", { display: false }),
          makeMessage("Last visible message", { timestamp: 3000 }),
        ],
        { sessionStartedAt: 2000 },
      );
      const older = direction === "olderCursor";
      const page = await read({
        ...(ordinary
          ? { offset: older ? 0 : 3 }
          : { messageId: older ? "message-3" : "message-0" }),
        limit: 1,
      });
      expect(messageIds(page)).toEqual([older ? "message-3" : "message-0"]);
      expect(await walkPages(page, direction, read, { limit: 1 }, 5)).toEqual({
        emptyPages: ordinary && older ? 0 : 2,
        ids: [older ? "message-0" : "message-3"],
      });
    });
  },
);

it("stays in the retained reset interval after the live session advances", async () => {
  await withHistoryState(async () => {
    const { read, send } = await seedHistory([
      makeMessage("Retained start", { role: "user" }),
      makeMessage("Retained anchor"),
      makeMessage("Retained end", { role: "user" }),
    ]);
    const ordinary = await read({ limit: 1 });
    const restoreRange = { startMessageId: "message-0", fallbackLimit: 1 };
    expect(
      messageIds(await read({ cursor: ordinary.olderCursor, limit: 3, restoreRange })),
    ).toEqual(["message-1"]);
    await appendTranscriptEvent(scope, {
      type: "reset",
      id: "closed-reset",
      parentId: "message-2",
      timestamp: "2026-09-30T00:00:00.000Z",
      reason: "new",
    });
    await appendTranscriptMessage(scope, {
      eventId: "fresh-message",
      message: { role: "user", content: "Outside the retained interval" },
    });
    const initial = await read({ messageId: "message-1", limit: 1 });
    for (const params of [
      { restoreRange, limit: 3 },
      { restoreRange, limit: 3, cursor: initial.newerCursor },
      { restoreRange, cursor: ordinary.olderCursor },
      {
        restoreRange: { ...restoreRange, fallbackLimit: 4 },
        limit: 3,
        cursor: ordinary.olderCursor,
      },
      {
        restoreRange: { ...restoreRange, startMessageId: "" },
        limit: 3,
        cursor: ordinary.olderCursor,
      },
    ]) {
      expectHistoryError(await send(params), { code: "INVALID_REQUEST" });
    }
    await upsertSessionEntryCore(scope, { sessionId: "new-live-session", updatedAt: 2 });
    expect(messageIds(await read({ cursor: ordinary.olderCursor, limit: 1 }))).toEqual([
      "message-1",
    ]);
    for (const [cursor, id] of [
      [initial.olderCursor, "message-0"],
      [initial.newerCursor, "message-2"],
    ]) {
      const page = await read({ cursor, limit: 1 });
      expect(page.sessionId).toBe(scope.sessionId);
      expect([messageIds(page), page.hasMore]).toEqual([[id], undefined]);
      if (id === "message-2") {
        const end = await read({ cursor: page.newerCursor, limit: 1 });
        expect(messageIds(end)).toEqual(["closed-reset"]);
        expect(end.newerCursor).toBeUndefined();
      }
    }
    for (const cursor of ["history-page:not-json", `history-page:${"x".repeat(4096)}`]) {
      expectHistoryError(await send({ cursor }), {
        code: "INVALID_REQUEST",
        message: "invalid history page cursor",
      });
    }
  });
});

it("keeps recovery context when an older cursor excludes the successful boundary reply", async () => {
  await withHistoryState(async () => {
    const { read } = await seedHistory([
      makeMessage("Question", { role: "user" }),
      {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "Temporary provider failure",
        __openclaw: { runId: "recovered-run" },
      },
      makeMessage("Recovered answer", {
        stopReason: "stop",
        __openclaw: { runId: "recovered-run" },
      }),
    ]);
    const initial = await read({ messageId: "message-2", limit: 1 });
    const recovered = await read({ cursor: initial.olderCursor, limit: 1 });
    expect(messageIds(recovered)).toEqual([]);
    expect(messageIds(await read({ cursor: recovered.olderCursor, limit: 1 }))).toEqual([
      "message-0",
    ]);
  });
});

it.each(["source ID", "tool identity"])(
  "publishes a bounded unavailable source with oversized %s in the resident transcript",
  (oversized) => {
    const messages = [1, 2, 3].map((seq) =>
      Object.assign(
        {
          role: "assistant",
          content: `Message ${seq}`,
          __openclaw: { id: `source-${seq}`, seq },
        },
        seq === 2
          ? oversized === "source ID"
            ? { __openclaw: { id: "z".repeat(4000), seq } }
            : { role: "toolResult", toolName: "z".repeat(4000), toolCallId: "call" }
          : {},
      ),
    );
    const page = prepareChatHistoryResponsePage(
      {
        messages,
        pagination: { offset: 0, totalMessages: 3, rawPageMessages: 3 },
      },
      { entry: undefined, maxHistoryBytes: 1024, messageId: undefined },
    );
    expect(page.messages).toHaveLength(3);
    expect(page.messages[1]).toMatchObject({
      content: [{ text: expect.stringContaining("chat.history unavailable") }],
    });
    expect(Buffer.byteLength(JSON.stringify(page.messages))).toBeLessThan(1024);
    const host = makeChatHost({ sessionKey: scope.sessionKey, currentSessionId: scope.sessionId });
    expect(admitChatHistoryPages(host, [page], "around")).toBe("messages");
    expect(host.chatMessages).toEqual(page.messages);
    expect(page.messages[1]).toHaveProperty("__openclaw", { seq: 2 });
    expect(host.chatHistoryPagination.segments?.flatMap((segment) => segment.sources)).toEqual([
      "id:source-1",
      "seq:2",
      "id:source-3",
    ]);
    publishChatSessionProjection(host, getChatSessionProjection(host));
    expect(host.chatMessages).toEqual(page.messages);
    expect(host.chatHistoryPagination.hasMore).toBe(false);
    expect(host.chatHistoryPagination.hasNewer).toBeUndefined();
  },
);
