import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { parseSidebarSnapshot } from "../../components/sidebar-snapshot-data.ts";
import { sidebarSnapshot } from "../../components/sidebar-snapshot.test-support.ts";
import { requestResult, transactionComplete } from "../../lib/chat/control-ui-database.runtime.ts";
import { assistantMessageIsInterrupted } from "./chat-assistant-reply.ts";
import { createState } from "./chat-gateway.test-support.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import type { ChatSessionSnapshot } from "./session-message-cache.ts";
import {
  CHAT_SNAPSHOT_METADATA_STORE_NAME,
  CHAT_SNAPSHOT_STORE_NAME,
  openSessionSnapshotDatabase,
  readStoredChatSnapshotRecord,
} from "./session-snapshot-database.ts";
import * as snapshotDatabase from "./session-snapshot-database.ts";
import {
  clearStoredChatSnapshots,
  deleteStoredChatSnapshot,
} from "./session-snapshot-invalidation.ts";
import { CHAT_SNAPSHOT_PROJECTION_VERSION } from "./session-snapshot-projection.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";
/* @vitest-environment jsdom */
import { writeSnapshotFixture } from "./session-snapshot.test-support.ts";
import {
  readLiveTerminalDisposition,
  readLiveTerminalRunId,
  rememberLiveTerminalRun,
} from "./terminal-message-identity.ts";

const sessionKey = 'scope:["wss://cache.example","account-a"]\u0000agent:main:escaped-"\\🦞';
function snapshot(): ChatSessionSnapshot {
  return {
    messages: [{ role: "assistant", content: "nested transcript" }],
    pagination: { hasMore: false },
    sessionId: "session-1",
  };
}

async function readMetadata() {
  const database = await openSessionSnapshotDatabase();
  if (!database) {
    throw new Error("expected snapshot database");
  }
  try {
    const transaction = database.transaction(CHAT_SNAPSHOT_METADATA_STORE_NAME, "readonly");
    const completed = transactionComplete(transaction);
    const value: unknown = await requestResult(
      transaction.objectStore(CHAT_SNAPSHOT_METADATA_STORE_NAME).get(sessionKey),
    );
    await completed;
    return value;
  } finally {
    database.close();
  }
}

function holdSnapshotCodec(fail = false) {
  const started = createDeferred();
  const ready = createDeferred();
  vi.doMock("./session-snapshot-record.ts", async (importOriginal) => {
    started.resolve();
    await ready.promise;
    if (fail) {
      throw new Error("Synthetic snapshot codec unavailable");
    }
    return importOriginal<typeof import("./session-snapshot-record.ts")>();
  });
  return { started, ready };
}

const scopePrefix = sessionKey.slice(0, sessionKey.indexOf("\u0000") + 1);

describe("snapshot write serialization and scheduling", () => {
  let store: SessionSnapshotStore;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.stubGlobal("indexedDB", new IDBFactory());
    store = new SessionSnapshotStore();
    store.connect();
  });
  afterEach(async () => {
    vi.doUnmock("./session-snapshot-record.ts");
    store.clearMemory();
    store.disconnect();
    await store.whenIdle();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    { hasMore: false as const, completeSnapshot: true as const, totalMessages: 1_100 },
    { hasMore: true as const, nextOffset: 1_100, totalMessages: 1_500 },
    { hasMore: true as const, boundedTail: true as const, nextOffset: 1_100, totalMessages: 1_500 },
  ])("persists a resumable first-screen tail from %j", async (pagination) => {
    const firstSeq = pagination.totalMessages - 1_100 + 1;
    const messages = Array.from({ length: 1_100 }, (_, index) => ({
      role: "assistant",
      content: [
        { type: "text", text: "Synthetic tool output. ".repeat(100) },
        {
          type: "toolCall",
          name: "example",
          arguments: { openclawResponsesInputReplay: "user-supplied argument" },
        },
      ],
      __openclaw: { id: `message-${index}`, seq: firstSeq + index },
      idempotencyKey: `turn-${index}`,
      toolCallId: `tool-${index}`,
      activity: [{ kind: "tool", status: "completed" }],
      usage: { input: 1_200, output: 400 },
      openclawResponsesInputReplay: { text: "Server replay only" },
    }));
    const reactions = [{ emoji: "👍", count: 1, identities: [{ id: "peer", label: "Peer" }] }];
    const row = {
      links: { source: { title: "Linked task" } },
      images: { source: { width: 480, height: 240, rendition: 480 as const } },
    };
    const value: ChatSessionSnapshot = {
      ...snapshot(),
      messages,
      pagination,
      deltaCursor: "latest-cursor",
      transcriptMetadata: { key: "agent:main:saved", kind: "direct", contextTokens: 200_000 },
      messageReactions: { "message-0": reactions, "message-1099": reactions, missing: reactions },
      rowDisplay: { "message-0": row, "message-1099": row, missing: row },
    };
    writeSnapshotFixture(store, sessionKey, value);
    await store.flush();
    const restored = await store.read(sessionKey);
    expect(restored?.messages).toEqual(
      messages.slice(-80).map(({ openclawResponsesInputReplay: _replay, ...message }) => message),
    );
    expect(restored?.pagination).toEqual({
      hasMore: true,
      needsBoundary: true,
      totalMessages: pagination.totalMessages,
    });
    expect(restored?.deltaCursor).toBe("latest-cursor");
    expect(restored?.messageReactions).toEqual({ "message-1099": reactions });
    expect(restored?.rowDisplay).toEqual({ "message-1099": row });
    expect(restored?.transcriptMetadata?.contextTokens).toBe(200_000);
    expect(value.messages).toHaveLength(1_100);
    expect(JSON.stringify(restored).length).toBeLessThan(220_000);
  });

  it.each(["aborted", "error", "timeout"] as const)(
    "keeps a live %s reply interrupted across snapshot reload without leaking cache fields",
    async (disposition) => {
      const live = rememberLiveTerminalRun(
        { role: "assistant", content: [{ type: "text", text: "Unsaved partial reply" }] },
        "run-1",
        disposition,
      );
      writeSnapshotFixture(store, sessionKey, {
        ...snapshot(),
        messages: [live],
      });
      await store.flush();

      const stored = await readStoredChatSnapshotRecord(sessionKey);
      expect(JSON.stringify(stored)).toContain("openclawLiveTerminal");
      const restored = await store.read(sessionKey);
      expect(JSON.stringify(restored)).not.toContain("openclawLiveTerminal");
      expect(restored?.messages).toHaveLength(1);
      expect(restored?.messages[0]).toEqual({
        role: "assistant",
        content: [{ type: "text", text: "Unsaved partial reply" }],
      });
      expect(readLiveTerminalRunId(restored?.messages[0])).toBe("run-1");
      expect(readLiveTerminalDisposition(restored?.messages[0])).toBe(disposition);
      expect(assistantMessageIsInterrupted(restored?.messages[0])).toBe(true);
    },
  );

  it("keeps an unsaved reply interrupted when a message-less chat error is reloaded", async () => {
    const state = createState({
      sessionKey: "main",
      chatRunId: "run-1",
      chatStream: "Partial answer before provider failure",
      chatStreamStartedAt: 100,
      chatStreamSegments: [],
    });
    handleChatGatewayEvent(state, {
      sessionKey: "main",
      runId: "run-1",
      state: "error",
      errorMessage: "provider stream failed",
    });
    writeSnapshotFixture(store, sessionKey, {
      ...snapshot(),
      messages: state.chatMessages,
    });
    await store.flush();

    const restored = await store.read(sessionKey);
    expect(restored?.messages).toHaveLength(1);
    expect(readLiveTerminalRunId(restored?.messages[0])).toBe("run-1");
    expect(readLiveTerminalDisposition(restored?.messages[0])).toBe("error");
    expect(assistantMessageIsInterrupted(restored?.messages[0])).toBe(true);
  });

  it.each(["session", "scope"] as const)(
    "keeps cached data, writes and %s deletion usable after a codec load failure",
    async (target) => {
      writeSnapshotFixture(store, sessionKey, snapshot());
      await store.flush();
      const saved = await readStoredChatSnapshotRecord(sessionKey);
      const savedAt = store.readSavedAt(sessionKey);
      const loading = holdSnapshotCodec(true);
      const replacement = { ...snapshot(), messages: ["newer reply"] };
      writeSnapshotFixture(store, sessionKey, replacement);
      const flushing = store.flush();
      try {
        await loading.started.promise;
        loading.ready.resolve();
        await expect(flushing).resolves.toBeUndefined();
        await expect(store.whenWritesIdle()).resolves.toBeUndefined();
        await expect(store.read(sessionKey)).resolves.toBeNull();
        await expect(store.loadSavedAtIndex()).resolves.toBeUndefined();
        expect(store.readSavedAt(sessionKey)).toBe(savedAt);
        expect(await readStoredChatSnapshotRecord(sessionKey)).toEqual(saved);
        const sidebarKey = `${scopePrefix}sidebar:null`;
        expect(await store.writeSidebar(sidebarKey, sidebarSnapshot, parseSidebarSnapshot)).toBe(
          true,
        );
        expect(await store.readSidebar(sidebarKey, parseSidebarSnapshot)).toEqual(sidebarSnapshot);
        await expect(
          target === "session"
            ? deleteStoredChatSnapshot(sessionKey)
            : clearStoredChatSnapshots(scopePrefix),
        ).resolves.toBeUndefined();
        expect(await readStoredChatSnapshotRecord(sessionKey)).toBeUndefined();
        expect(await readMetadata()).toBeUndefined();
        vi.doUnmock("./session-snapshot-record.ts");
        writeSnapshotFixture(store, sessionKey, replacement);
        await store.flush();
        expect(await store.read(sessionKey)).toEqual(replacement);
      } finally {
        loading.ready.resolve();
        await flushing;
      }
    },
  );

  it.each(
    (["codec", "database"] as const).flatMap((wait) =>
      (["session", "scope"] as const).map((target) => ({ wait, target })),
    ),
  )(
    "does not restore a cross-tab deleted $target after waiting for $wait",
    async ({ wait, target }) => {
      writeSnapshotFixture(store, sessionKey, snapshot());
      await store.flush();
      const otherKey = 'scope:["wss://cache.example","account-b"]\u0000agent:main:retained';
      const { started, ready } =
        wait === "codec"
          ? holdSnapshotCodec()
          : { started: createDeferred(), ready: createDeferred() };
      if (wait === "database") {
        const database = await openSessionSnapshotDatabase();
        vi.spyOn(snapshotDatabase, "openSessionSnapshotDatabase").mockImplementationOnce(() => {
          started.resolve();
          return ready.promise.then(() => database);
        });
      }
      const replacement = { ...snapshot(), messages: ["newer reply"] };
      writeSnapshotFixture(store, sessionKey, replacement);
      writeSnapshotFixture(store, otherKey, snapshot());
      const flushing = store.flush();
      try {
        await started.promise;
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: "openclaw.control.chatSnapshots.invalidate.v1",
            newValue: JSON.stringify(target === "session" ? { sessionKey } : { scopePrefix }),
          }),
        );
        await snapshotDatabase.deleteSessionSnapshotEntries(
          target === "session" ? sessionKey : scopePrefix,
          target === "session" ? "key" : "prefix",
        );
        expect(await readStoredChatSnapshotRecord(sessionKey)).toBeUndefined();
        ready.resolve();
        await flushing;
        expect(await readStoredChatSnapshotRecord(sessionKey)).toBeUndefined();
        expect(await readMetadata()).toBeUndefined();
        expect(await store.read(otherKey)).toEqual(snapshot());
      } finally {
        ready.resolve();
        await flushing;
      }
    },
  );

  it("keeps projected siblings at the tail boundary together", async () => {
    const messages = Array.from({ length: 100 }, (_, index) => ({
      role: "assistant",
      content: `Message ${index}`,
      __openclaw: { id: `message-${index}`, seq: Math.floor(index / 3) + 1 },
    }));
    writeSnapshotFixture(store, sessionKey, {
      ...snapshot(),
      messages,
      pagination: { hasMore: false, totalMessages: 34 },
    });
    await store.flush();
    const restored = await store.read(sessionKey);
    expect(restored?.messages).toEqual(messages.slice(18));
    expect(restored?.pagination).toEqual({ hasMore: true, needsBoundary: true, totalMessages: 34 });
  });

  it.each([false, true])(
    "bounds imported history and refills its Gateway window on upward scroll (mixed=%s)",
    async (mixed) => {
      const messages = Array.from({ length: 120 }, (_, index) => ({
        role: "assistant",
        content: `Imported message ${index}`,
        __openclaw:
          mixed && index % 2
            ? { id: `local-${index}`, seq: index + 1 }
            : { id: `imported-${index}`, importedFrom: "claude-cli" },
      }));
      const value = {
        ...snapshot(),
        messages,
        pagination: { hasMore: true as const, nextOffset: 120, totalMessages: 200 },
      };
      writeSnapshotFixture(store, sessionKey, value);
      await store.flush();
      expect(await store.read(sessionKey)).toEqual({
        ...value,
        messages: messages.slice(-80),
        pagination: { hasMore: true, needsBoundary: true, totalMessages: 200 },
      });
    },
  );

  it("keeps pairing QR credentials in memory without writing them to the browser cache", async () => {
    const content = [
      { type: "text", text: "Scan this QR code with the OpenClaw iOS app:" },
      {
        type: "openclaw_pairing_qr",
        image_url: "data:image/png;base64,cGFpcmluZy1xci1maXh0dXJl",
        terminalText: "synthetic pairing QR",
        sensitive: true,
        expiresAtMs: Date.now() + 60_000,
      },
      { type: "image", url: "https://example.com/photo.png" },
    ];
    const value = {
      ...snapshot(),
      messages: [{ role: "assistant", content, openclawDisplayContent: content }],
    };

    writeSnapshotFixture(store, sessionKey, value);
    await store.flush();

    const storedContent = [
      { type: "text", text: "Scan this QR code with the OpenClaw iOS app:" },
      { type: "image", url: "https://example.com/photo.png" },
    ];
    expect(await readStoredChatSnapshotRecord(sessionKey)).toMatchObject({
      snapshot: {
        ...snapshot(),
        messages: [
          { role: "assistant", content: storedContent, openclawDisplayContent: storedContent },
        ],
      },
    });
    expect(value.messages[0]?.content).toBe(content);
    expect(value.messages[0]?.openclawDisplayContent).toBe(content);
    expect(content).toHaveLength(3);
    expect(content[1]?.image_url).toBe("data:image/png;base64,cGFpcmluZy1xci1maXh0dXJl");
    expect(content[1]?.terminalText).toBe("synthetic pairing QR");
  });

  it.each([
    {
      name: "display facts and JSON value conversion",
      value: {
        ...snapshot(),
        deltaCursor: 'cursor-"\\🦞',
        displayedLeafEntryId: null,
        avatarSources: undefined,
        messages: [
          {
            content: [{ type: "text", text: "line\n🦞", omitted: undefined }],
            callback: () => true,
            symbol: Symbol("omitted"),
            date: new Date(0),
            nested: { values: [undefined, Number.NaN, Infinity, -0, () => true, Symbol("null")] },
          },
          { toJSON: () => ({ text: "converted", nested: [1, null] }) },
          undefined,
          null,
        ],
        pagination: { hasMore: true, nextOffset: 2.5, totalMessages: 10 },
        transcriptMetadata: {
          key: "agent:main:notes",
          kind: "direct",
          status: "done",
          lastRunId: "run-1",
          runtimeMs: 65000,
          participants: [{ identity: { type: "profile", id: "reader" }, label: "Reader" }],
        },
        progressCard: {
          sessionKey: "agent:main:notes",
          revision: 3,
          updatedAt: 100,
          markdown: "Reviewing results",
        },
      },
    },
    {
      name: "empty complete snapshot",
      value: {
        messages: [],
        pagination: { hasMore: false, completeSnapshot: true, totalMessages: 0 },
        sessionId: null,
      },
    },
  ] satisfies Array<{ name: string; value: ChatSessionSnapshot }>)(
    "preserves the stored record and previous metadata weight for $name",
    async ({ value }) => {
      // eslint-disable-next-line unicorn/prefer-structured-clone -- JSON omission/conversion is the persisted storage contract.
      const sanitized: ChatSessionSnapshot = JSON.parse(JSON.stringify(value));
      const envelope = {
        projectionVersion: CHAT_SNAPSHOT_PROJECTION_VERSION,
        savedAt: Date.now(),
        sessionId: value.sessionId,
        sessionKey,
      };
      const expectedWeight = JSON.stringify(sanitized).length + JSON.stringify(envelope).length;
      writeSnapshotFixture(store, sessionKey, value);
      const stringify = vi.spyOn(JSON, "stringify");
      await store.flush();
      expect(
        stringify.mock.calls.filter(([input]) => input !== null && typeof input === "object"),
      ).toHaveLength(2);
      expect(stringify.mock.calls[0]?.[0]).toBe(value);
      stringify.mockRestore();
      expect(await readStoredChatSnapshotRecord(sessionKey)).toEqual({
        ...envelope,
        snapshot: sanitized,
      });
      expect(await readMetadata()).toEqual({
        savedAt: envelope.savedAt,
        sessionKey,
        weight: expectedWeight,
        thumbnailCount: 0,
        thumbnailBytes: 0,
      });
    },
  );

  it.each([
    { name: "non-array messages", patch: { snapshot: { ...snapshot(), messages: {} } } },
    {
      name: "missing messages",
      patch: { snapshot: { pagination: { hasMore: false }, sessionId: "session-1" } },
    },
    { name: "extra snapshot key", patch: { snapshot: { ...snapshot(), extra: true } } },
    { name: "extra record key", patch: { extra: true } },
    { name: "mismatched session IDs", patch: { sessionId: "other" } },
    { name: "invalid session ID", patch: { sessionId: 42 } },
    { name: "negative timestamp", patch: { savedAt: -1 } },
    { name: "infinite timestamp", patch: { savedAt: Infinity } },
    {
      name: "invalid older cursor",
      patch: { snapshot: { ...snapshot(), pagination: { hasMore: true, olderCursor: 42 } } },
    },
    {
      name: "negative next offset",
      patch: { snapshot: { ...snapshot(), pagination: { hasMore: true, nextOffset: -1 } } },
    },
    {
      name: "infinite total",
      patch: {
        snapshot: { ...snapshot(), pagination: { hasMore: false, totalMessages: Infinity } },
      },
    },
    {
      name: "extra pagination key",
      patch: { snapshot: { ...snapshot(), pagination: { hasMore: false, nextOffset: 0 } } },
    },
    {
      name: "invalid complete flag",
      patch: {
        snapshot: { ...snapshot(), pagination: { hasMore: false, completeSnapshot: false } },
      },
    },
  ])("rejects stored records with $name", async ({ patch }) => {
    const database = await openSessionSnapshotDatabase();
    if (!database) {
      throw new Error("expected snapshot database");
    }
    try {
      const transaction = database.transaction(CHAT_SNAPSHOT_STORE_NAME, "readwrite");
      const completed = transactionComplete(transaction);
      transaction.objectStore(CHAT_SNAPSHOT_STORE_NAME).put({
        projectionVersion: CHAT_SNAPSHOT_PROJECTION_VERSION,
        savedAt: 1,
        sessionId: "session-1",
        sessionKey,
        snapshot: snapshot(),
        ...patch,
      });
      await completed;
    } finally {
      database.close();
    }
    expect(await store.read(sessionKey)).toBeNull();
    expect(await readStoredChatSnapshotRecord(sessionKey)).toBeUndefined();
  });

  function idleScheduler() {
    const request = vi.fn((callback: IdleRequestCallback, options?: IdleRequestOptions) =>
      window.setTimeout(
        () => callback({ didTimeout: true, timeRemaining: () => 0 }),
        options?.timeout,
      ),
    );
    const cancel = vi.fn((id: number) => window.clearTimeout(id));
    vi.stubGlobal("requestIdleCallback", request);
    vi.stubGlobal("cancelIdleCallback", cancel);
    return { request, cancel };
  }

  it("waits for idle time after debounce but bounds the idle wait", async () => {
    const idle = idleScheduler();
    const value = snapshot();
    const stringify = vi.spyOn(JSON, "stringify");
    writeSnapshotFixture(store, sessionKey, value);
    vi.advanceTimersByTime(500);
    expect(stringify).not.toHaveBeenCalled();
    expect(idle.request).toHaveBeenCalledOnce();
    expect(idle.request.mock.calls[0]?.[1]?.timeout).toBe(1000);
    vi.advanceTimersByTime(999);
    expect(stringify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(stringify.mock.calls[0]?.[0]).toBe(value);
    await store.whenIdle();
    expect(await store.read(sessionKey)).toEqual(value);
  });

  it.each([false, true])(
    "does not postpone writes during continuous updates (idle=%s)",
    async (idle) => {
      if (idle) {
        idleScheduler();
      } else {
        vi.stubGlobal("requestIdleCallback", undefined);
      }
      let latest = snapshot();
      writeSnapshotFixture(store, sessionKey, latest);
      const deadline = idle ? 1500 : 500;
      for (let elapsed = 100; elapsed < deadline; elapsed += 100) {
        vi.advanceTimersByTime(100);
        latest = { ...snapshot(), messages: [`revision-${elapsed}`] };
        writeSnapshotFixture(store, sessionKey, latest);
      }
      vi.advanceTimersByTime(100);
      await store.whenIdle();
      expect(await store.read(sessionKey)).toEqual(latest);
    },
  );

  it("coalesces repeated flushes and keeps whenIdle pending through the successor write", async () => {
    const firstDatabase = await openSessionSnapshotDatabase();
    const nextDatabase = await openSessionSnapshotDatabase();
    const firstOpening = createDeferred<IDBDatabase | null>();
    const nextOpening = createDeferred<IDBDatabase | null>();
    const opening = vi
      .spyOn(snapshotDatabase, "openSessionSnapshotDatabase")
      .mockReturnValueOnce(firstOpening.promise)
      .mockReturnValueOnce(nextOpening.promise);
    writeSnapshotFixture(store, sessionKey, snapshot());
    const first = store.flush();
    await vi.waitFor(() => expect(opening).toHaveBeenCalledOnce());
    let idleSettled = false;
    const idle = store.whenIdle().then(() => {
      idleSettled = true;
    });
    const values = Array.from({ length: 60 }, (_, index) => ({
      ...snapshot(),
      messages: [`revision-${index}`],
    }));
    const stringify = vi.spyOn(JSON, "stringify");
    const flushes = values.map((value) => {
      writeSnapshotFixture(store, sessionKey, value);
      return store.flush();
    });
    try {
      expect(
        stringify.mock.calls.filter(([value]) => values.includes(value as (typeof values)[number])),
      ).toHaveLength(0);
      firstOpening.resolve(firstDatabase);
      await vi.waitFor(() => expect(opening).toHaveBeenCalledTimes(2));
      expect(idleSettled).toBe(false);
      nextOpening.resolve(nextDatabase);
      await idle;
      expect(await store.read(sessionKey)).toEqual(values.at(-1));
    } finally {
      stringify.mockRestore();
      firstOpening.resolve(firstDatabase);
      nextOpening.resolve(nextDatabase);
      await Promise.all([first, ...flushes, idle]);
    }
  });

  it.each(["pagehide", "visibilitychange", "disconnect"])(
    "%s starts flushing synchronously and cancels the pending idle callback",
    async (event) => {
      const idle = idleScheduler();
      const value = snapshot();
      writeSnapshotFixture(store, sessionKey, value);
      vi.advanceTimersByTime(500);
      const stringify = vi.spyOn(JSON, "stringify");
      if (event === "visibilitychange") {
        vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        document.dispatchEvent(new Event(event));
      } else if (event === "disconnect") {
        store.disconnect();
      } else {
        window.dispatchEvent(new Event(event));
      }
      expect(stringify.mock.calls[0]?.[0]).toBe(value);
      expect(idle.cancel).toHaveBeenCalledOnce();
      await store.whenIdle();
      expect(await store.read(sessionKey)).toEqual(value);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("cancels idle work when the cache is cleared", async () => {
    const idle = idleScheduler();
    writeSnapshotFixture(store, sessionKey, snapshot());
    vi.advanceTimersByTime(500);
    store.clearMemory();
    expect(idle.cancel).toHaveBeenCalledOnce();
    vi.runAllTimers();
    await store.whenIdle();
    expect(await store.read(sessionKey)).toBeNull();
  });
});
