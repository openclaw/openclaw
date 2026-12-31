import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";
import { MAX_CACHED_CHAT_SESSIONS } from "./session-cache.ts";
import {
  appendChatMessageToCache,
  cacheChatSessionSnapshot,
  clearChatMessagesFromCache,
  readChatSessionSnapshot,
  type ChatMessageCache,
  type ChatSessionSnapshot,
} from "./session-message-cache.ts";
import {
  createSessionPrefetchFixture,
  prefetchState,
  prefetchHistoryRequest as historyRequest,
  advanceSessionPrefetch as advancePrefetch,
  PREFETCH_TEST_NOW as NOW,
  prefetchSnapshotHost as snapshotHost,
  prefetchSessionRow as row,
  prefetchHistoryResult as historyResult,
  prefetchSessionKeyFromCall as sessionKeyFromCall,
  settleSessionPrefetch as settlePromises,
  type SessionPrefetchUpdate,
} from "./session-prefetch.test-support.ts";
import { clearStoredChatSnapshots } from "./session-snapshot-invalidation.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";
/* @vitest-environment jsdom */
import { writeSnapshotFixture } from "./session-snapshot.test-support.ts";

const cacheKey = (sessionKey: string) => resolveChatSnapshotKey(snapshotHost, { sessionKey });
function historySnapshot(message: string, sessionId = `session-${message}`): ChatSessionSnapshot {
  return {
    messages: [{ role: "assistant", content: message }],
    pagination: { hasMore: false, completeSnapshot: true },
    sessionId,
  };
}

describe("saved chat refresh", () => {
  let fixture: ReturnType<typeof createSessionPrefetchFixture>;
  let cache: ChatMessageCache;
  let store: SessionSnapshotStore;
  let host: ReturnType<typeof createSessionPrefetchFixture>["host"];
  let updatePrefetch: ReturnType<typeof createSessionPrefetchFixture>["updatePrefetch"];

  beforeEach(() => {
    fixture = createSessionPrefetchFixture();
    ({ cache, store, host, updatePrefetch } = fixture);
  });
  afterEach(async () => fixture.dispose());

  it("preserves prepared quiet activity in the prefetched snapshot", async () => {
    const sessionKey = "agent:main:quiet-activity";
    const result = {
      role: "toolResult",
      toolCallId: "wait",
      toolName: "sessions_yield",
      content: [{ type: "text", text: "Waiting finished" }],
      __openclaw: { id: "wait-result", seq: 3 },
    };
    const request = async () => ({
      ...historyResult(sessionKey),
      messages: [result],
      activity: [{ messageId: "wait-result", items: [] }],
    });
    updatePrefetch(prefetchState(request, [row(sessionKey, NOW - 1)]));
    await advancePrefetch();

    expect(readChatSessionSnapshot(cache, snapshotHost, { sessionKey })?.messages).toEqual([
      { ...result, activity: [] },
    ]);
    expect(result).not.toHaveProperty("activity");
  });

  it("keeps an unchanged refresh while another session becomes active", async () => {
    const key = "agent:main:report";
    const otherKey = "agent:main:active";
    const queuedKey = "agent:main:queued";
    const response = createDeferred<ReturnType<typeof historyResult>>();
    const request = vi.fn(() => response.promise);
    const unchanged = { ...row(key, NOW - 1), sessionId: `id:${key}` };
    const other = { ...row(otherKey, NOW), hasActiveRun: true };
    const queued = row(queuedKey, NOW - 2);
    const snapshot = prefetchState(request, [unchanged, queued, other], {
      openSessionKeys: [otherKey],
    });
    updatePrefetch(snapshot);
    await advancePrefetch();
    expect(request).toHaveBeenCalledOnce();

    updatePrefetch({
      ...snapshot,
      rows: [{ ...unchanged }, { ...queued, hasActiveRun: true }, { ...other, updatedAt: NOW + 1 }],
    });
    response.resolve(historyResult(key));
    await settlePromises();
    expect(readChatSessionSnapshot(cache, snapshotHost, { sessionKey: key })?.messages).toEqual(
      historyResult(key).messages,
    );
    expect(readChatSessionSnapshot(cache, snapshotHost, { sessionKey: queuedKey })).toBeNull();
    await store.flush();
    expect((await store.read(cacheKey(key)))?.messages).toEqual(historyResult(key).messages);
    await advancePrefetch(31_000);
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([
    "session removal before a list revision",
    "session replacement on a new revision",
    "archiving",
    "a new turn",
    "client replacement",
    "same-client reconnect",
    "session invalidation",
    "profile cache clear",
    "newer pane snapshot",
  ] as const)("rejects a held prefetch after %s", async (change) => {
    const key = "agent:main:owned";
    const response = createDeferred<ReturnType<typeof historyResult>>();
    const request = vi.fn(() => response.promise);
    const original =
      change === "session replacement on a new revision"
        ? { ...row(key, NOW - 1), sessionId: "original" }
        : row(key, NOW - 1);
    const snapshot = prefetchState(request, [original]);
    updatePrefetch(snapshot);
    await advancePrefetch();
    expect(request).toHaveBeenCalledOnce();

    let expected: ChatSessionSnapshot | null = null;
    if (change === "session removal before a list revision") {
      updatePrefetch({ ...snapshot, rows: [] });
    } else if (change === "session replacement on a new revision") {
      updatePrefetch({
        ...snapshot,
        rows: [{ ...original, sessionId: "replacement" }],
      });
    } else if (change === "archiving") {
      updatePrefetch({ ...snapshot, rows: [{ ...original, archived: true }] });
    } else if (change === "a new turn") {
      updatePrefetch({ ...snapshot, rows: [{ ...original, hasActiveRun: true }] });
    } else if (change === "client replacement") {
      updatePrefetch({ ...snapshot, client: createTestGatewayClient(request) });
    } else if (change === "same-client reconnect") {
      updatePrefetch({ ...snapshot, client: null });
      updatePrefetch(snapshot);
    } else if (change === "session invalidation") {
      clearChatMessagesFromCache(cache, snapshotHost, { sessionKey: key });
    } else if (change === "profile cache clear") {
      await clearStoredChatSnapshots();
    } else {
      expected = historySnapshot("Newer pane history");
      cacheChatSessionSnapshot(cache, snapshotHost, { sessionKey: key }, expected);
    }
    response.resolve(historyResult(key));
    await settlePromises();
    expect(readChatSessionSnapshot(cache, snapshotHost, { sessionKey: key })).toEqual(expected);
    await store.flush();
    expect(await store.read(cacheKey(key))).toEqual(expected);
  });

  it.each([false, true])(
    "hydrates persisted history and fences its cursor-reset reread (clear during reread: %s)",
    async (clearDuringReread) => {
      const key = "agent:main:persisted";
      cacheChatSessionSnapshot(
        cache,
        snapshotHost,
        { sessionKey: key },
        {
          ...historySnapshot("Stored history"),
          deltaCursor: "stored-cursor",
        },
      );
      await store.flush();
      cache.clear();
      const page = createDeferred<ReturnType<typeof historyResult>>();
      const request = vi.fn(async (_method: string, params: unknown) =>
        (params as { cursor?: string }).cursor
          ? { kind: "reset", reason: "stale-cursor" }
          : page.promise,
      );
      updatePrefetch(prefetchState(request, [row(key, NOW + 1)]));
      await advancePrefetch();
      expect(
        request.mock.calls.map(([, params]) => (params as { cursor?: string }).cursor),
      ).toEqual(["stored-cursor", undefined]);
      if (clearDuringReread) {
        await clearStoredChatSnapshots();
      }
      page.resolve(historyResult(key));
      await settlePromises();
      const snapshot = readChatSessionSnapshot(cache, snapshotHost, { sessionKey: key });
      expect(snapshot?.messages ?? null).toEqual(
        clearDuringReread ? null : historyResult(key).messages,
      );
      await store.flush();
      expect(await store.read(cacheKey(key))).toEqual(snapshot);
    },
  );

  it("refreshes recent chats one at a time, once per finished turn", async () => {
    const keys = ["agent:main:newest", "agent:main:older"] as const;
    const first = createDeferred<ReturnType<typeof historyResult>>();
    const request = historyRequest().mockReturnValueOnce(first.promise);
    const rows = [
      row(keys[1], NOW - 1),
      row(keys[0], NOW),
      { ...row("agent:main:running", NOW), hasActiveRun: true },
      { ...row("agent:main:archived", NOW), archived: true },
      row("agent:main:cron:nightly", NOW),
      row("agent:main:subagent:helper", NOW),
      row("agent:main:dashboard:incognito-private", NOW),
      { ...row("agent:main:marked-private", NOW), incognito: true as const },
    ];
    const state = prefetchState(request, rows);
    updatePrefetch(state);
    await advancePrefetch(10_000);
    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual([keys[0]]);

    first.resolve(historyResult(keys[0]));
    await settlePromises();
    await advancePrefetch(10_000);
    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual(keys);

    updatePrefetch({ ...state, rows: rows.map((entry) => ({ ...entry })) });
    await advancePrefetch(10_000);
    expect(request).toHaveBeenCalledTimes(2);

    updatePrefetch({ ...state, rows: [row("agent:main:running", NOW + 1), ...rows.slice(0, 2)] });
    await advancePrefetch(10_000);
    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual([...keys, "agent:main:running"]);
  });

  it("limits refreshes to the 20 most recent chats, open ones included", async () => {
    const request = historyRequest();
    const rows = Array.from({ length: 25 }, (_, index) =>
      row(`agent:main:recent-${index}`, NOW - index),
    );
    updatePrefetch(prefetchState(request, rows));
    const refreshed = rows.slice(0, 19).map(({ key }) => key);
    for (const key of refreshed) {
      await advancePrefetch();
      expect(request.mock.calls.map(sessionKeyFromCall).at(-1)).toBe(key);
    }
    await advancePrefetch();
    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual(refreshed);
  });

  it("checks a chat again when it returns to the recent list", async () => {
    const request = historyRequest();
    const state = prefetchState(request, []);
    for (const key of ["agent:main:first", "agent:main:second", "agent:main:first"]) {
      updatePrefetch({ ...state, rows: [row(key, NOW)] });
      await advancePrefetch();
    }
    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual([
      "agent:main:first",
      "agent:main:second",
      "agent:main:first",
    ]);
  });

  it("pauses while another page covers the chat page", async () => {
    const request = historyRequest();
    const state = prefetchState(request, [row("agent:main:recent", NOW)]);
    updatePrefetch({ ...state, pagePresented: false });
    await advancePrefetch(10_000);
    expect(request).not.toHaveBeenCalled();

    updatePrefetch(state);
    await advancePrefetch();
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([
    { opened: 1, saved: true },
    { opened: MAX_CACHED_CHAT_SESSIONS, saved: false },
  ])("keeps $opened opened chats when the saved copies are full", async ({ opened, saved }) => {
    const openedKeys = Array.from({ length: opened }, (_, index) => `agent:main:opened-${index}`);
    const backgroundKeys = Array.from(
      { length: MAX_CACHED_CHAT_SESSIONS - opened },
      (_, index) => `agent:main:background-${index}`,
    );
    for (const key of openedKeys) {
      writeSnapshotFixture(store, cacheKey(key), historySnapshot(key));
    }
    store.saveInBackground(() => {
      for (const key of backgroundKeys) {
        writeSnapshotFixture(store, cacheKey(key), historySnapshot(key));
      }
    });
    await store.flush();

    const latest = "agent:main:latest";
    const request = historyRequest();
    updatePrefetch(prefetchState(request, [row(latest, NOW)]));
    await advancePrefetch();
    await store.flush();

    expect(request).toHaveBeenCalledTimes(saved ? 1 : 0);
    expect((await store.read(cacheKey(latest))) !== null).toBe(saved);
    for (const key of openedKeys) {
      expect(await store.read(cacheKey(key))).not.toBeNull();
    }
  });

  it("refreshes only the newest chats when the browser asks to save data", async () => {
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: true },
    });
    try {
      const request = historyRequest();
      const rows = Array.from({ length: 8 }, (_, index) =>
        row(`agent:main:recent-${index}`, NOW - index),
      );
      updatePrefetch(prefetchState(request, rows));
      const refreshed = rows.slice(0, 4).map(({ key }) => key);
      for (const key of refreshed) {
        await advancePrefetch();
        expect(request.mock.calls.map(sessionKeyFromCall).at(-1)).toBe(key);
      }
      await advancePrefetch();
      expect(request.mock.calls.map(sessionKeyFromCall)).toEqual(refreshed);
    } finally {
      Reflect.deleteProperty(navigator, "connection");
    }
  });

  it.each(["presented alias", "fresh snapshot", "full presented cache"])(
    "does not refresh a chat covered by %s",
    async (owner) => {
      const sessionKey = "agent:main:main";
      const request = historyRequest();
      if (owner === "fresh snapshot") {
        const sessionInfo = row(sessionKey, NOW - 1);
        writeSnapshotFixture(store, cacheKey(sessionKey), {
          ...historySnapshot("fresh"),
          historyState: { stateRevision: {}, sessionInfo },
        });
        await store.flush();
      }
      updatePrefetch(
        prefetchState(request, [row(sessionKey, NOW - 1)], {
          openSessionKeys:
            owner === "presented alias"
              ? ["main"]
              : owner === "full presented cache"
                ? Array.from(
                    { length: MAX_CACHED_CHAT_SESSIONS },
                    (_, index) => `agent:main:presented-${index}`,
                  )
                : ["agent:main:foreground"],
        }),
      );
      await advancePrefetch();

      expect(request).not.toHaveBeenCalled();
    },
  );

  it("gives way when a presented transcript starts loading", async () => {
    const response = createDeferred<ReturnType<typeof historyResult>>();
    const request = historyRequest().mockReturnValueOnce(response.promise);
    const state = prefetchState(
      request,
      [
        row("agent:main:main", NOW - 1),
        row("agent:main:recent-1", NOW - 2),
        row("agent:main:recent-2", NOW - 3),
      ],
      { openSessionKeys: ["agent:main:main"] },
    );
    updatePrefetch(state);
    await advancePrefetch();
    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual(["agent:main:recent-1"]);

    updatePrefetch({ ...state, loadingSessionKeys: ["agent:main:main"] });
    response.resolve(historyResult("agent:main:recent-1"));
    await settlePromises();
    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual(["agent:main:recent-1"]);

    updatePrefetch({ ...state, loadingSessionKeys: [] });
    host.dispatchEvent(
      new CustomEvent("openclaw-chat-transcript-loading-changed", { bubbles: true }),
    );
    await advancePrefetch();
    await advancePrefetch();
    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual([
      "agent:main:recent-1",
      "agent:main:recent-1",
      "agent:main:recent-2",
    ]);
  });

  it("rechecks readiness after the persisted snapshot read before requesting history", async () => {
    const sessionKey = "agent:main:stored";
    const stored = historySnapshot("stored", "session-stored");
    writeSnapshotFixture(store, cacheKey(sessionKey), stored);
    await store.flush();
    cache.clear();
    const read = createDeferred<ChatSessionSnapshot | null>();
    const readSpy = vi.spyOn(store, "read").mockReturnValueOnce(read.promise);
    const request = historyRequest();
    const state: SessionPrefetchUpdate = prefetchState(
      request,
      [row("agent:main:main", NOW - 1), row(sessionKey, NOW + 1)],
      { openSessionKeys: ["agent:main:main"] },
    );
    updatePrefetch(state);
    await advancePrefetch();
    expect(readSpy).toHaveBeenCalledWith(cacheKey(sessionKey));
    expect(request).not.toHaveBeenCalled();

    const pane = host.firstElementChild as HTMLElement & { transcriptLoading: boolean };
    pane.transcriptLoading = true;
    pane.dispatchEvent(
      new CustomEvent("openclaw-chat-transcript-loading-changed", { bubbles: true }),
    );
    read.resolve(stored);
    await settlePromises();
    expect(request).not.toHaveBeenCalled();

    pane.transcriptLoading = false;
    pane.dispatchEvent(
      new CustomEvent("openclaw-chat-transcript-loading-changed", { bubbles: true }),
    );
    await advancePrefetch();
    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual([sessionKey]);
  });

  it("preserves presented snapshots while refreshing background sessions", async () => {
    const presentedSessionKey = "agent:main:presented";
    cacheChatSessionSnapshot(
      cache,
      snapshotHost,
      { sessionKey: presentedSessionKey },
      historySnapshot("presented"),
    );
    store.saveInBackground(() => {
      for (let index = 1; index < MAX_CACHED_CHAT_SESSIONS; index += 1) {
        cacheChatSessionSnapshot(
          cache,
          snapshotHost,
          { sessionKey: `agent:main:stale-${index}` },
          historySnapshot(`stale-${index}`),
        );
      }
    });
    await store.flush();

    const request = historyRequest();
    const client = createTestGatewayClient(request);
    const backgroundRows = Array.from({ length: 3 }, (_, index) =>
      row(`agent:main:background-${index}`, NOW - index - 1),
    );
    const rows = [row(presentedSessionKey, NOW), ...backgroundRows];

    updatePrefetch({ client, openSessionKeys: [presentedSessionKey], rows });
    for (const { key } of backgroundRows) {
      await advancePrefetch(1_000);
      await store.flush();
      expect(store.readSavedAt(cacheKey(key))).not.toBeNull();
    }

    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual(
      backgroundRows.map(({ key }) => key),
    );
    expect(
      readChatSessionSnapshot(cache, snapshotHost, { sessionKey: presentedSessionKey }),
    ).toEqual(historySnapshot("presented"));
    expect(store.readSavedAt(cacheKey(presentedSessionKey))).not.toBeNull();

    updatePrefetch({ client, openSessionKeys: [presentedSessionKey], rows });
    await advancePrefetch(31_000);
    await store.flush();
    expect(request).toHaveBeenCalledTimes(backgroundRows.length);
    expect(store.readSavedAt(cacheKey("agent:main:background-0"))).not.toBeNull();
  });

  it("rewarms complete stored history after an interleaved append miss", async () => {
    const sessionKey = "agent:main:delta";
    const priorMessages = Array.from({ length: 5 }, (_, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: `prior-${index + 1}`,
      __openclaw: { id: `prior-${index + 1}`, seq: index + 1 },
    }));
    cacheChatSessionSnapshot(
      cache,
      snapshotHost,
      { sessionKey },
      {
        deltaCursor: "cursor-1",
        messages: priorMessages,
        pagination: { hasMore: false, completeSnapshot: true },
        sessionId: "session-delta",
      },
    );
    await store.flush();
    const previousSavedAt = store.readSavedAt(cacheKey(sessionKey));
    cache.clear();
    const liveMessage = untimedMessage("user", "live broadcast", { id: "live-user", seq: 6 });
    const liveEvent = {
      sessionKey,
      message: liveMessage,
      messageId: "live-user",
      messageSeq: 6,
    };
    appendChatMessageToCache(cache, snapshotHost, { sessionKey }, liveMessage, liveEvent);
    const deltaMessage = untimedMessage(
      "assistant",
      [{ type: "toolCall", id: "wait", name: "sessions_yield", arguments: {} }],
      { id: "delta-assistant", seq: 7 },
    );
    const preparedDeltaMessage = { ...deltaMessage, activity: [] };
    const request = vi.fn(async () => ({
      kind: "delta",
      activity: [{ messageId: "delta-assistant", items: [] }],
      messages: [
        liveEvent,
        {
          sessionKey,
          message: deltaMessage,
          messageId: "delta-assistant",
          messageSeq: 7,
        },
      ],
      deltaCursor: "cursor-2",
      sessionInfo: { key: sessionKey, kind: "direct", sessionId: "session-delta", updatedAt: 2 },
    }));

    updatePrefetch(prefetchState(request, [row(sessionKey, NOW + 1)]));
    await advancePrefetch(2_000);

    expect(request).toHaveBeenCalledWith(
      "chat.history",
      expect.objectContaining({ cursor: "cursor-1", sessionKey }),
      { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
    );
    const expected = {
      deltaCursor: "cursor-2",
      transcriptMetadata: { key: sessionKey, kind: "direct", sessionId: "session-delta" },
      messages: [...priorMessages, liveMessage, preparedDeltaMessage],
      pagination: { hasMore: false, completeSnapshot: true },
      sessionId: "session-delta",
    };
    expect(readChatSessionSnapshot(cache, snapshotHost, { sessionKey })).toEqual(expected);
    expect(store.readSavedAt(cacheKey(sessionKey))).toBe(previousSavedAt);
    await store.flush();
    expect(await new SessionSnapshotStore().read(cacheKey(sessionKey))).toEqual(expected);
  });

  it("retains the prior cursor when a delta carries transient active-run replay", async () => {
    const sessionKey = "agent:main:active";
    cacheChatSessionSnapshot(
      cache,
      snapshotHost,
      { sessionKey },
      {
        deltaCursor: "cursor-1",
        messages: [{ role: "user", content: "cached" }],
        pagination: { hasMore: false, completeSnapshot: true },
        sessionId: "session-active",
      },
    );
    const request = vi.fn(async () => ({
      kind: "delta",
      messages: [],
      deltaCursor: "cursor-2",
      sessionInfo: {
        key: sessionKey,
        kind: "direct",
        sessionId: "session-active",
        updatedAt: 2,
        hasActiveRun: true,
      },
      inFlightRun: {
        runId: "run-active",
        events: [
          {
            runId: "run-active",
            seq: 1,
            stream: "item",
            ts: 1,
            sessionKey,
            data: { kind: "preamble", itemId: "progress", progressText: "Still working" },
          },
        ],
      },
    }));

    updatePrefetch(prefetchState(request, [row(sessionKey, NOW + 1)]));
    await advancePrefetch(2_000);

    expect(readChatSessionSnapshot(cache, snapshotHost, { sessionKey })?.deltaCursor).toBe(
      "cursor-1",
    );
  });

  it("pauses while hidden and resumes when the tab becomes visible", async () => {
    const request = historyRequest();
    updatePrefetch(prefetchState(request, [row("agent:main:hidden", NOW - 1)]));
    fixture.setVisibility("hidden");
    await advancePrefetch();

    expect(request).not.toHaveBeenCalled();
    fixture.setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await advancePrefetch();
    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual(["agent:main:hidden"]);
  });

  it("logs fetch errors without retrying or stopping later chats", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const request = vi.fn(async (_method: string, params: unknown) => {
      const sessionKey = (params as { sessionKey: string }).sessionKey;
      if (sessionKey.endsWith("failed")) {
        throw new Error("prefetch failed");
      }
      return historyResult(sessionKey);
    });
    updatePrefetch(
      prefetchState(request, [
        row("agent:main:failed", NOW - 1),
        row("agent:main:succeeded", NOW - 2),
      ]),
    );

    await advancePrefetch();
    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual(["agent:main:failed"]);
    await advancePrefetch();

    expect(request.mock.calls.map(sessionKeyFromCall)).toEqual([
      "agent:main:failed",
      "agent:main:succeeded",
    ]);
    expect(debug).toHaveBeenCalledWith(
      "[chat-session-prefetch] history fetch failed for agent:main:failed",
      expect.any(Error),
    );
    expect(
      readChatSessionSnapshot(cache, snapshotHost, { sessionKey: "agent:main:succeeded" }),
    ).not.toBeNull();
    await advancePrefetch(60_000);
    expect(
      request.mock.calls.filter((call) => sessionKeyFromCall(call).endsWith("failed")),
    ).toHaveLength(1);
  });
});
