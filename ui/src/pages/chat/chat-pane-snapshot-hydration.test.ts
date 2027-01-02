import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { IDBFactory } from "fake-indexeddb";
/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { type GatewayBrowserClient, GatewayRequestError } from "../../api/gateway.ts";
import { loadSettings } from "../../app/settings.ts";
import { transactionComplete } from "../../lib/chat/control-ui-database.runtime.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createInitializationContext,
  createGatewayBrowserClientFixture,
} from "./chat-application-context.test-support.ts";
import { cacheChatBoardSnapshotAfterHydration } from "./chat-board-snapshot.ts";
import { boundedHistoryRow, pendingTailEntry } from "./chat-history-pagination.ts";
import {
  commitCurrentChatHistorySnapshot,
  type ChatHistoryResult,
} from "./chat-history-snapshot.ts";
import { chatHistoryRequests, retireChatHistoryRead } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { ChatPaneRuntime } from "./chat-pane-render.ts";
import {
  createPaneTestHost,
  getPaneTestRuntime,
  nativeHistoryMessage,
  type TestChatPane,
} from "./chat-pane.test-support.ts";
import { applyChatPendingInputs, getChatPendingInputs } from "./chat-pending-inputs.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { createTestTranscript } from "./chat-view.test-helpers.ts";
import { releaseChatMediaResourceOwner } from "./components/chat-message-media.ts";
import { mountChatThread } from "./components/chat-thread.test-support.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  threadProps,
} from "./components/chat-transcript.test-support.ts";
import {
  observeChatCache,
  cacheChatSessionSnapshot,
  readChatSessionSnapshot,
  readChatHistoryState,
  readChatHistoryCursor,
  type ChatMessageCache,
} from "./session-message-cache.ts";
import {
  CHAT_SNAPSHOT_STORE_NAME,
  openSessionSnapshotDatabase,
} from "./session-snapshot-database.ts";
import { clearStoredChatSnapshots } from "./session-snapshot-invalidation.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";
import { writeSnapshotFixture } from "./session-snapshot.test-support.ts";
import { buildInitialChatSubmission } from "./user-message-content.ts";
import "./chat-pane.tsx";

const transcriptOnlyHello = gatewayHelloForMethods(["chat.history"]);

describe("stored chat snapshot hydration", () => {
  afterEach(resetTranscriptTestDom);

  function createMountedPane(
    targetSessionKey: string,
    sharedMessages: ChatMessageCache,
    client?: GatewayBrowserClient,
  ) {
    // SAFETY: The fixture uses the real pane runtime and its forwarded test surface.
    const pane = createPaneTestHost(
      "openclaw-chat-runtime-test",
      ChatPaneRuntime,
    ) as unknown as TestChatPane;
    pane.sessionKey = targetSessionKey;
    pane.chatMessagesBySession = sharedMessages;
    pane.context = createInitializationContext(
      client ??
        createGatewayBrowserClientFixture({
          offlineRecoveryScope: "test-recovery-scope",
          recoveryScopeReady: false,
        }),
    );
    pane.context.gateway.snapshot.hello = transcriptOnlyHello;
    vi.spyOn(pane.context.sessions, "listBranches").mockResolvedValue([]);
    return pane;
  }

  function startPane(pane: TestChatPane, attach?: (state: ChatPageHost) => void) {
    const stopAfterAttach = new Error("stop after attach");
    let attachedState: ChatPageHost | undefined;
    vi.spyOn(pane.chatState, "attach").mockImplementation((state) => {
      attachedState = state;
      attach?.(state);
      throw stopAfterAttach;
    });
    expect(() => getPaneTestRuntime(pane).start()).toThrow(stopAfterAttach);
    return expectDefined(attachedState, "attached pane state");
  }

  function networkHydration(sessionKey: string, client: GatewayBrowserClient) {
    const memory: ChatMessageCache = new Map();
    const store = new SessionSnapshotStore(memory);
    store.connect();
    observeChatCache(memory, store);
    const pane = createMountedPane(sessionKey, memory, client);
    pane.sessionSnapshotStore = store;
    return {
      pane,
      start: () =>
        startPane(pane, (state) => {
          Object.assign(state, { client, connected: true, connectionEpoch: 1 });
          void loadChatHistory(state);
        }),
      dispose: async () => {
        pane.disconnectedCallback();
        store.disconnect();
        await store.whenIdle();
        await clearStoredChatSnapshots();
      },
    };
  }

  async function writeStoredSnapshot(
    targetSessionKey: string,
    messages: ReturnType<typeof nativeHistoryMessage>[],
  ) {
    const writer = new SessionSnapshotStore();
    writeSnapshotFixture(
      writer,
      resolveChatSnapshotKey(
        { settings: loadSettings(), client: { offlineRecoveryScope: "test-recovery-scope" } },
        { sessionKey: targetSessionKey },
      ),
      {
        messages,
        pagination: { hasMore: false, completeSnapshot: true },
        sessionId: "persistent-session",
      },
    );
    await writer.flush();
  }

  function row(seq: number, content?: string) {
    return {
      ...nativeHistoryMessage(seq, content),
      __openclaw: {
        id: "entry-" + seq,
        seq,
        transcriptPosition: { source: "history", rawSeq: seq },
      },
    };
  }

  it.each([20, 21])(
    "keeps a readable cache through bounded recovery after projection v%s",
    async (version) => {
      installTranscriptDomMocks();
      vi.stubGlobal("indexedDB", new IDBFactory());
      const target = "agent:main:recovered-cache";
      const sessionId = "saved-session";
      const savedRow = row(2, "Remembered answer");
      const full = row(3, "A newer complete reply");
      const sessionInfo = {
        key: target,
        kind: "direct" as const,
        sessionId,
        updatedAt: 1,
        activeLeafEntryId: "entry-2",
      };
      const pagination = {
        hasMore: true as const,
        olderCursor: "older-2",
        nextOffset: 1,
        totalMessages: 2,
      };
      const saved = {
        sessionId,
        messages: [savedRow],
        pagination,
        deltaCursor: "before",
        displayedLeafEntryId: "entry-2",
        historyState: { stateRevision: { sessionInfo: "old" }, sessionInfo },
      };
      const memory: ChatMessageCache = new Map();
      const store = new SessionSnapshotStore(memory);
      observeChatCache(memory, store);
      const first = createMountedPane(target, memory);
      first.sessionSnapshotStore = store;
      const snapshotKey = resolveChatSnapshotKey(
        { settings: loadSettings(), client: { offlineRecoveryScope: "test-recovery-scope" } },
        { sessionKey: target },
      );
      await writeStoredSnapshot(target, []);
      const db = expectDefined(await openSessionSnapshotDatabase(), "snapshot database");
      const tx = db.transaction(CHAT_SNAPSHOT_STORE_NAME, "readwrite");
      const written = transactionComplete(tx);
      tx.objectStore(CHAT_SNAPSHOT_STORE_NAME).put({
        sessionKey: snapshotKey,
        sessionId,
        savedAt: 1,
        projectionVersion: version,
        snapshot: saved,
      });
      await written;
      db.close();
      const preview = {
        ...full,
        content: "Preview",
        __openclaw: { ...full["__openclaw"], truncated: true, reason: "oversized" },
      };
      const page = {
        ...saved,
        messages: [preview],
        boundedTail: true as const,
        deltaCursor: "after",
        olderCursor: "older-3",
        hasMore: true,
        nextOffset: 1,
        totalMessages: 3,
        sessionInfo: {
          ...sessionInfo,
          activeLeafEntryId: "entry-3",
          displayName: "Refilled conversation",
          archived: true,
        },
      };
      const stale = createDeferred<ChatHistoryResult>();
      const fresh = createDeferred<ChatHistoryResult>();
      const lookup = vi.fn().mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
      const client = createGatewayBrowserClientFixture({
        request: (method, params) => {
          const query = asOptionalRecord(params);
          if (method === "chat.history" && query?.messageId) {
            return lookup();
          }
          if (query?.cursor === "after") {
            return { ...page, boundedTail: undefined, windowReset: true, messages: [full] };
          }
          return page;
        },
      });
      const panes = [first];
      try {
        const state = startPane(first);
        await chatHistoryRequests(state).initialSnapshotHydration?.promise;
        expect(state.chatMessages).toEqual(version === 21 ? [savedRow] : []);
        Object.assign(state, {
          client,
          connected: true,
          connectionEpoch: 1,
          chatHistoryCursor: undefined,
        });
        await loadChatHistory(state, { startup: true, deferBranches: true });
        await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
        expect(pendingTailEntry(state.chatMessages[0])).toBe(true);
        expect.soft(readChatHistoryState(state, "after")).toBeUndefined();
        state.connected = false;
        first.disconnectedCallback();
        const reopened = createMountedPane(target, memory);
        panes.push(reopened);
        reopened.sessionSnapshotStore = store;
        const restored = startPane(reopened);
        await chatHistoryRequests(restored).initialSnapshotHydration?.promise;
        expect.soft(restored.chatMessages).toEqual(version === 21 ? [savedRow] : []);
        expect.soft(readChatHistoryCursor(restored)).toBe(version === 21 ? "before" : undefined);
        stale.resolve({ sessionId, messages: [row(3, "Stale")] });
        Object.assign(restored, {
          client,
          connected: true,
          connectionEpoch: 2,
          chatHistoryCursor: undefined,
        });
        await loadChatHistory(restored, { startup: true, deferBranches: true });
        await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
        fresh.resolve({ sessionId, messages: [full], sessionInfo: page.sessionInfo });
        await vi.waitFor(() => expect(restored.chatMessages).toEqual([full]));
        if (version === 21) {
          commitCurrentChatHistorySnapshot(restored);
          await store.flush();
          expect.soft(await new SessionSnapshotStore().read(snapshotKey)).toMatchObject({
            messages: [savedRow],
            deltaCursor: "before",
            pagination,
          });
          await loadChatHistory(restored, { fresh: true, deferBranches: true });
        }
        const cached = readChatSessionSnapshot(memory, restored, { sessionKey: target });
        expect(cached).toMatchObject({
          messages: [full],
          deltaCursor: "after",
          pagination: { ...pagination, olderCursor: "older-3", totalMessages: 3 },
        });
        expect(cached?.historyState?.stateRevision.sessionInfo).not.toBe("old");
        expect(cached?.transcriptMetadata?.displayName).toBe("Refilled conversation");
        expect(cached?.sessionState?.archived).toBe(true);
        await store.flush();
        expect(await new SessionSnapshotStore().read(snapshotKey)).toMatchObject({
          messages: [full],
          deltaCursor: "after",
          pagination: { olderCursor: "older-3", nextOffset: 1, totalMessages: 3 },
        });
        restored.connected = false;
        reopened.disconnectedCallback();
        const offline = createMountedPane(target, memory);
        panes.push(offline);
        expect(startPane(offline).chatMessages).toEqual([full]);
        cacheChatSessionSnapshot(
          memory,
          offline.state,
          { sessionKey: target },
          {
            ...saved,
            sessionId: "replacement",
            messages: [boundedHistoryRow(preview)],
          },
        );
        expect(readChatSessionSnapshot(memory, offline.state, { sessionKey: target })).toBeNull();
        await vi.waitFor(async () =>
          expect(await new SessionSnapshotStore().read(snapshotKey)).toBeNull(),
        );
      } finally {
        stale.resolve({});
        fresh.resolve({});
        panes.forEach((pane) => pane.disconnectedCallback());
        await store.flush();
        await clearStoredChatSnapshots();
      }
    },
  );

  it.each(["repeated", "advanced", "incomplete", "reconnect", "retry"])(
    "keeps the readable offline page and both cursors until the gap joins (%s)",
    async (mode) => {
      installTranscriptDomMocks();
      vi.stubGlobal("indexedDB", new IDBFactory());
      const sessionKey = "agent:main:offline-gap";
      const sessionId = "saved-session";
      const messages = [row(2), row(3), row(4), row(5), row(6), row(7)];
      let latest = 5;
      const limits: unknown[] = [];
      const sessionInfo = () => ({
        key: sessionKey,
        kind: "direct",
        sessionId,
        updatedAt: 1,
        activeLeafEntryId: "entry-" + latest,
      });
      const pagination = {
        hasMore: true as const,
        olderCursor: "older-2",
        totalMessages: 2,
        nextOffset: 1,
      };
      const prior = { messages: messages.slice(0, 1), deltaCursor: "before", pagination };
      const held = createDeferred<ChatHistoryResult>();
      const client = createGatewayBrowserClientFixture({
        request: (method, params) => {
          const query = asOptionalRecord(params);
          if (query?.cursor === "after") {
            return {
              kind: "delta",
              deltaCursor: "reconnected",
              messages: [],
              sessionInfo: sessionInfo(),
            };
          }
          if (query?.cursor === "older-" + latest) {
            limits.push(query.limit);
            if (mode === "retry" && limits.length === 2) {
              throw new GatewayRequestError({
                code: "UNAVAILABLE",
                message: "Busy",
                retryable: true,
              });
            }
            if (mode === "incomplete" && limits.length === 1) {
              return { sessionId, messages: [row(4)], olderCursor: "older-4" };
            }
            return held.promise;
          }
          return method === "chat.startup"
            ? {
                sessionId,
                messages: [row(latest)],
                sessionInfo: sessionInfo(),
                boundedTail: true,
                deltaCursor: "after",
                hasMore: true,
                olderCursor: "older-" + latest,
                totalMessages: latest,
                nextOffset: 1,
              }
            : {
                sessionId,
                ...pagination,
                messages: prior.messages,
                deltaCursor: prior.deltaCursor,
              };
        },
      });
      const { pane, start, dispose } = networkHydration(sessionKey, client);
      const state = start();
      const store = expectDefined(pane.sessionSnapshotStore, "snapshot store");
      const key = resolveChatSnapshotKey(state, { sessionKey });
      const cached = () =>
        readChatSessionSnapshot(state.chatMessagesBySession, state, { sessionKey });
      try {
        await vi.waitFor(() => expect(cached()).toMatchObject(prior));
        state.chatHistoryCursor = undefined;
        await loadChatHistory(state, { startup: true, deferBranches: true });
        expect(state.chatMessages).toEqual([row(5)]);
        if (mode === "incomplete") {
          await vi.waitUntil(() => !chatHistoryRequests(state).historyRead);
        }
        expect.soft(cached()).toMatchObject(prior);
        if (mode === "advanced") {
          latest = 7;
        }
        if (mode === "reconnect") {
          state.connectionEpoch++;
        } else {
          state.chatHistoryCursor = undefined;
        }
        if (mode === "retry") {
          vi.useFakeTimers();
        }
        await loadChatHistory(state, { startup: true, deferBranches: true });
        if (mode === "retry") {
          await vi.advanceTimersByTimeAsync(499);
          expect(limits).toEqual([2, 2]);
          await vi.advanceTimersByTimeAsync(1);
          vi.useRealTimers();
        }
        commitCurrentChatHistorySnapshot(state);
        await store.flush();
        expect.soft(await new SessionSnapshotStore().read(key)).toMatchObject(prior);
        const offline = createMountedPane(sessionKey, state.chatMessagesBySession);
        try {
          const reopened = startPane(offline);
          expect
            .soft(reopened)
            .toMatchObject({ chatMessages: prior.messages, chatHistoryPagination: pagination });
          expect.soft(readChatHistoryCursor(reopened)).toBe("before");
        } finally {
          offline.disconnectedCallback();
        }
        expect(limits).toEqual(mode === "retry" ? [2, 2, 2] : [2, latest - 3]);
        held.resolve({
          sessionId,
          messages: messages.slice(1, latest - 2),
          olderCursor: "older-3",
        });
        await vi.waitUntil(() => !chatHistoryRequests(state).historyRead);
        const joined = {
          messages: messages.slice(0, latest - 1),
          deltaCursor: mode === "reconnect" ? "reconnected" : "after",
          pagination: { ...pagination, totalMessages: latest, nextOffset: latest - 1 },
        };
        expect.soft(cached()).toMatchObject(joined);
        await store.flush();
        expect(await new SessionSnapshotStore().read(key)).toMatchObject(joined);
      } finally {
        vi.useRealTimers();
        held.resolve({});
        await dispose();
      }
    },
  );

  const promptOpenings = [
    "absent",
    "empty",
    "drop",
    "twice",
    "whole",
    "regressed",
    "memory",
    "disk",
    "disk first",
    "manual",
    "echo",
  ];
  it.each(promptOpenings)(
    "reopens the readable prompt without skipping the missing answer (%s)",
    async (initial) => {
      installTranscriptDomMocks();
      vi.stubGlobal("indexedDB", new IDBFactory());
      const sessionKey = "agent:main:offline-prompt";
      const sessionId = "saved-session";
      const manual = initial === "manual" || initial === "echo";
      const replacement = initial === "memory" || initial === "disk" || initial === "disk first";
      const regressed = initial === "regressed";
      const twice = initial === "twice" || initial === "whole" || regressed;
      const interrupted = initial === "drop" || twice || manual || replacement;
      const prompt = {
        ...row(interrupted ? 3 : 2, "Readable prompt".padEnd(4096, "p")),
        role: "user",
      };
      const answer = {
        ...row(interrupted ? 2 : 3, "Saved answer".padEnd(6144, "a")),
        role: "assistant",
      };
      const warning = {
        ...answer,
        content: "Too large",
        __openclaw: { ...answer["__openclaw"], truncated: true, reason: "oversized" },
      };
      const page = {
        sessionId,
        hasMore: true,
        olderCursor: "older-2",
        nextOffset: 2,
        totalMessages: 3,
      };
      const opening = interrupted ? [warning, prompt] : [prompt, warning];
      const complete = interrupted ? [answer, prompt] : [prompt, answer];
      const held = createDeferred<ChatHistoryResult>();
      const resumed = createDeferred<ChatHistoryResult>();
      const newest = twice
        ? { ...row(4, "Second readable prompt"), role: "user" }
        : row(4, "A newer reply");
      const whole = regressed
        ? [row(1), warning]
        : initial === "whole"
          ? [row(1), ...opening, newest]
          : undefined;
      const later = Array.from({ length: 10 }, (_, i) => row(i + 4));
      let recovered = false;
      const lookup = vi.fn((_id: unknown) => (recovered ? resumed.promise : held.promise));
      const unavailable = createDeferred<{ ok: false; unavailableReason: string }>();
      const exact = vi.fn(() => unavailable.promise);
      const cursors: unknown[] = [];
      const client = createGatewayBrowserClientFixture({
        request: (method, params) => {
          if (method === "chat.message.get") {
            return exact();
          }
          if (asOptionalRecord(params)?.messageId) {
            return interrupted
              ? lookup(asOptionalRecord(params)?.messageId)
              : { sessionId, messages: [warning] };
          }
          const cursor = asOptionalRecord(params)?.cursor;
          if (manual && cursor === "older-13") {
            const prefix = initial === "echo" ? opening : [prompt];
            return {
              sessionId,
              messages: [...prefix, ...later.slice(0, -1)],
              olderCursor: initial === "echo" ? "older-2" : "older-3",
            };
          }
          if (manual && cursor === "older-2") {
            return { sessionId, messages: [row(1)], hasMore: false };
          }
          cursors.push(cursor);
          if (manual && recovered) {
            return {
              ...page,
              messages: later.slice(-1),
              nextOffset: 1,
              totalMessages: 13,
              olderCursor: "older-13",
              boundedTail: true,
              deltaCursor: "advanced",
            };
          }
          if (interrupted && recovered) {
            return {
              ...page,
              messages: whole ?? [prompt, newest],
              totalMessages: whole?.length ?? 4,
              hasMore: !whole,
              olderCursor: whole ? undefined : "older-3",
              boundedTail: true,
              deltaCursor: "advanced",
            };
          }
          return {
            ...page,
            messages: recovered ? complete : opening,
            boundedTail: true,
            deltaCursor: recovered ? "recovered" : "unresolved",
            stateRevision: { sessionInfo: "partial" },
          };
        },
      });
      const { pane, start, dispose } = networkHydration(sessionKey, client);
      const store = expectDefined(pane.sessionSnapshotStore, "snapshot store");
      const release = createDeferred();
      const board = { sessionKey, revision: 1, tabs: [], widgets: [] };
      if (replacement) {
        const old = {
          board: { snapshot: board, receivedAtMs: 10 },
          messages: [row(1, "Previous conversation")],
          sessionId: "previous",
          deltaCursor: "previous-cursor",
          pagination: { hasMore: false as const },
          displayedLeafEntryId: "previous-leaf",
        };
        const host = { settings: loadSettings(), client };
        const target = { sessionKey };
        const key = resolveChatSnapshotKey(host, target);
        writeSnapshotFixture(store, key, old);
        await store.flush();
        if (initial === "memory") {
          const memory = expectDefined(pane.chatMessagesBySession, "message cache");
          cacheChatSessionSnapshot(memory, host, target, { ...old, deltaCursor: undefined });
        } else {
          const saved = await store.read(key);
          vi.spyOn(store, "read").mockReturnValueOnce(release.promise.then(() => saved));
          if (initial === "disk first") {
            const write = store.write.bind(store);
            vi.spyOn(store, "write").mockImplementationOnce((...args) => {
              write(...args);
              release.resolve();
            });
          }
        }
      }
      const state = start();
      const hydration = chatHistoryRequests(state).initialSnapshotHydration?.promise;
      try {
        if (initial === "disk first") {
          cacheChatBoardSnapshotAfterHydration(state, { sessionKey }, board, 20, () => true);
          await hydration;
        }
        if (interrupted) {
          await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
          expect(state.chatMessages[1]).toEqual(prompt);
          state.connected = false;
          retireChatHistoryRead(state, true);
          store.disconnect();
          await store.whenIdle();
          release.resolve();
          await hydration;
        } else {
          await vi.waitFor(() => expect(exact).toHaveBeenCalledOnce());
        }
        if (initial === "empty") {
          cacheChatSessionSnapshot(
            state.chatMessagesBySession,
            state,
            { sessionKey },
            {
              sessionId,
              messages: [],
              pagination: { hasMore: false, totalMessages: 0 },
            },
          );
          await store.flush();
        }
        unavailable.resolve({ ok: false, unavailableReason: "oversized" });
        await vi.waitUntil(() => !chatHistoryRequests(state).historyRead);
        expect(pendingTailEntry(state.chatMessages[interrupted ? 0 : 1])).toBe(true);
        const cached = () =>
          readChatSessionSnapshot(state.chatMessagesBySession, state, { sessionKey });
        if (!interrupted) {
          await vi.waitFor(() => expect(cached()?.messages).toEqual(opening));
          await store.flush();
        }
        expect.soft(cached()?.messages).toEqual(opening);
        expect.soft(cached()?.sessionId).toBe(sessionId);
        expect(cached()?.deltaCursor).toBeUndefined();
        const saved = await new SessionSnapshotStore().read(
          resolveChatSnapshotKey(state, { sessionKey }),
        );
        expect(saved).toMatchObject({
          sessionId,
          messages: opening,
          pagination: { olderCursor: "older-2", nextOffset: 2 },
        });
        expect(saved?.displayedLeafEntryId).not.toBe("previous-leaf");
        if (initial === "disk first") {
          expect(saved?.board).toEqual({ snapshot: board, receivedAtMs: 20 });
        }
        expect(saved?.deltaCursor).toBeUndefined();
        expect(saved?.historyState).toBeUndefined();
        const memory: ChatMessageCache = new Map();
        const offline = createMountedPane(sessionKey, memory);
        const restoredStore = new SessionSnapshotStore(memory);
        offline.sessionSnapshotStore = restoredStore;
        observeChatCache(memory, restoredStore);
        try {
          const reopened = startPane(offline);
          await chatHistoryRequests(reopened).initialSnapshotHydration?.promise;
          expect(reopened.currentSessionId).toBe(sessionId);
          expect(reopened.chatMessages).toEqual(opening);
          expect(readChatHistoryCursor(reopened)).toBeUndefined();
          recovered = true;
          if (replacement) {
            expect(cursors).toEqual([undefined]);
            return;
          }
          Object.assign(reopened, { client, connected: true, connectionEpoch: 2 });
          await loadChatHistory(reopened, { startup: true, deferBranches: true });
          if (manual) {
            expect(lookup).toHaveBeenCalledOnce();
            expect(await offline.loadOlderMessages(true)).toBe(true);
            expect.soft(pendingTailEntry(reopened.chatMessages[0])).toBe(true);
          }
          if (interrupted) {
            await restoredStore.flush();
            const key = resolveChatSnapshotKey(reopened, { sessionKey });
            const read = () => new SessionSnapshotStore().read(key);
            const partial = await read();
            expect.soft(partial?.deltaCursor).toBeUndefined();
            if (manual) {
              expect(partial?.historyState).toBeUndefined();
              expect(partial).toMatchObject({
                messages: [...opening, ...later],
                pagination: { olderCursor: "older-2", nextOffset: 12, totalMessages: 13 },
              });
            }
            expect
              .soft(readChatSessionSnapshot(memory, reopened, { sessionKey })?.deltaCursor)
              .toBeUndefined();
            await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
            expect(lookup).toHaveBeenLastCalledWith("entry-2");
            if (twice) {
              if (!regressed) {
                expect(reopened.chatMessages.at(-1)).toEqual(newest);
              }
              reopened.connected = false;
              retireChatHistoryRead(reopened, true);
              restoredStore.disconnect();
              await restoredStore.whenIdle();
              const second = await read();
              expect(second?.deltaCursor).toBeUndefined();
              expect(second?.historyState).toBeUndefined();
              if (regressed) {
                expect(second).toEqual(saved);
                return;
              }
              expect(second).toMatchObject({
                messages: whole ?? [...opening, newest],
                pagination: whole
                  ? { hasMore: false, totalMessages: 4 }
                  : { olderCursor: "older-2", nextOffset: 3, totalMessages: 4 },
              });
              return;
            }
            resumed.resolve({ sessionId, messages: [answer] });
            await vi.waitUntil(() => !chatHistoryRequests(reopened).historyRead);
            await restoredStore.flush();
            expect(await read()).toMatchObject({
              messages: [...complete, ...(manual ? later : [newest])],
              deltaCursor: "advanced",
            });
          } else {
            expect(reopened.chatMessages).toEqual(complete);
          }
          expect(cursors).toEqual([undefined, undefined]);
        } finally {
          resumed.resolve({});
          offline.disconnectedCallback();
          await restoredStore.flush();
        }
      } finally {
        release.resolve();
        held.resolve({ sessionId, messages: [answer] });
        await dispose();
      }
    },
  );

  it.each(["overlap", "start of history"])(
    "keeps both cursors across a long gap until manual paging reaches %s",
    async (end) => {
      installTranscriptDomMocks();
      vi.stubGlobal("indexedDB", new IDBFactory());
      const sessionKey = "agent:main:manual-gap";
      const sessionId = "saved-session";
      const rows = Array.from({ length: 11 }, (_, i) => row(i + 2, String(i).padEnd(5120, "a")));
      const prior = {
        sessionId,
        messages: rows.slice(0, 1),
        deltaCursor: "before",
        pagination: { hasMore: true, olderCursor: "older-2", nextOffset: 1, totalMessages: 2 },
      };
      const replacement = row(2, "Replacement");
      const prefix =
        end === "overlap"
          ? rows.slice(0, 6)
          : [
              row(1),
              { ...replacement, __openclaw: { ...replacement["__openclaw"], id: "alternate-2" } },
              ...rows.slice(1, 6),
            ];
      const reads: unknown[] = [];
      const last = expectDefined(rows.at(-1), "newest reply");
      const clipped = {
        ...last,
        content: "Too large",
        __openclaw: { ...last["__openclaw"], truncated: true, reason: "oversized" },
      };
      const client = createGatewayBrowserClientFixture({
        request: (method, params) => {
          if (asOptionalRecord(params)?.messageId) {
            return { sessionId, messages: [last] };
          }
          const cursor = asOptionalRecord(params)?.cursor;
          if (cursor) {
            reads.push(cursor);
            return cursor === "older-12"
              ? { sessionId, messages: rows.slice(6, -1), olderCursor: "older-8" }
              : {
                  sessionId,
                  messages: prefix,
                  olderCursor: end === "overlap" ? "older-2" : undefined,
                };
          }
          return method === "chat.startup"
            ? {
                ...prior.pagination,
                sessionId,
                messages: end === "overlap" && reads.length ? [clipped] : [last],
                deltaCursor: "after",
                boundedTail: true,
                olderCursor: "older-12",
                totalMessages: 12,
              }
            : { ...prior, ...prior.pagination };
        },
      });
      const { pane, start, dispose } = networkHydration(sessionKey, client);
      const state = start();
      const store = expectDefined(pane.sessionSnapshotStore, "snapshot store");
      const key = resolveChatSnapshotKey(state, { sessionKey });
      const cached = () =>
        readChatSessionSnapshot(state.chatMessagesBySession, state, { sessionKey });
      try {
        await vi.waitFor(() => expect(cached()).toMatchObject(prior));
        for (let i = 0; i < 2; i++) {
          state.chatHistoryCursor = undefined;
          await loadChatHistory(state, { startup: true, deferBranches: true });
          expect(state.chatMessages).toEqual(rows.slice(-1));
          expect.soft(cached()?.deltaCursor).toBe("before");
        }
        expect(reads).toEqual([]);
        expect(await pane.loadOlderMessages(false)).toBe(true);
        expect(state.chatMessages).toEqual(rows.slice(6));
        state.chatHistoryCursor = undefined;
        await loadChatHistory(state, { startup: true, deferBranches: true });
        await vi.waitUntil(() => !chatHistoryRequests(state).historyRead);
        expect(state.chatMessages).toEqual(rows.slice(6));
        expect(state.chatHistoryPagination).toMatchObject({ olderCursor: "older-8" });
        await store.flush();
        expect.soft(cached()?.pagination).toEqual(prior.pagination);
        expect.soft(await new SessionSnapshotStore().read(key)).toMatchObject(prior);
        const offline = createMountedPane(sessionKey, new Map());
        offline.sessionSnapshotStore = new SessionSnapshotStore(offline.chatMessagesBySession);
        try {
          const reopened = startPane(offline);
          await chatHistoryRequests(reopened).initialSnapshotHydration?.promise;
          expect(reopened.chatMessages).toEqual(prior.messages);
          expect(reopened.chatHistoryPagination).toEqual(prior.pagination);
          expect(readChatHistoryCursor(reopened)).toBe("before");
        } finally {
          offline.disconnectedCallback();
        }
        expect(await pane.loadOlderMessages(false)).toBe(true);
        expect(reads).toEqual(["older-12", "older-8"]);
        const joined = {
          messages: [...prefix, ...rows.slice(6)],
          deltaCursor: "after",
          pagination: { hasMore: end === "overlap" },
        };
        expect(cached()).toMatchObject(joined);
        await store.flush();
        expect(await new SessionSnapshotStore().read(key)).toMatchObject(joined);
      } finally {
        await dispose();
      }
    },
  );

  it.each(["persistent-session", "replacement"])(
    "checks disk-only history before retaining a pending %s opening",
    async (sessionId) => {
      installTranscriptDomMocks();
      vi.stubGlobal("indexedDB", new IDBFactory());
      const target = "agent:main:disk-only-recovery";
      const saved = [nativeHistoryMessage(1, "Remembered answer")];
      await writeStoredSnapshot(target, saved);
      const pending = createDeferred<ChatHistoryResult>();
      const started = vi.fn();
      const client = createGatewayBrowserClientFixture({
        request: (_method, params) => {
          if (asOptionalRecord(params)?.messageId) {
            started();
            return pending.promise;
          }
          return {
            sessionId,
            boundedTail: true,
            messages: [
              {
                ...nativeHistoryMessage(2, "Preview"),
                __openclaw: {
                  id: "entry-2",
                  seq: 2,
                  transcriptPosition: { source: "history", rawSeq: 2 },
                  truncated: true,
                  reason: "oversized",
                },
              },
            ],
          };
        },
      });
      const { pane, start, dispose } = networkHydration(target, client);
      const store = expectDefined(pane.sessionSnapshotStore, "snapshot store");
      const read = store.read.bind(store);
      const held = createDeferred();
      vi.spyOn(store, "read").mockImplementationOnce(async (key) => {
        const result = await read(key);
        await held.promise;
        return result;
      });
      try {
        const state = start();
        await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
        expect(pendingTailEntry(state.chatMessages[0])).toBe(true);
        held.resolve();
        const key = resolveChatSnapshotKey(state, { sessionKey: target });
        await vi.waitFor(async () => {
          const restored = await new SessionSnapshotStore().read(key);
          expect(restored?.messages ?? null).toEqual(
            sessionId === "persistent-session" ? saved : null,
          );
        });
      } finally {
        held.resolve();
        pending.resolve({});
        await dispose();
      }
    },
  );

  it.each([
    { phase: "connecting", socketBlocked: false },
    { phase: "connected", socketBlocked: false },
    { phase: "connecting", socketBlocked: true },
  ] as const)(
    "adopts stored history without waiting for connection or paint ($phase, blocked=$socketBlocked)",
    async ({ phase, socketBlocked }) => {
      const client = createGatewayBrowserClientFixture();
      if (socketBlocked) {
        Object.defineProperty(client, "connectSent", { get: () => new Promise(() => {}) });
      }
      const pane = createMountedPane("agent:main:first-paint", new Map(), client);
      pane.context.gateway.snapshot.phase = phase;
      const snapshot = {
        messages: [nativeHistoryMessage(1, "cached first paint")],
        sessionId: "saved-session",
        pagination: { hasMore: false as const },
      };
      const read = createDeferred<typeof snapshot>();
      const store = new SessionSnapshotStore();
      vi.spyOn(store, "read").mockReturnValue(read.promise);
      pane.sessionSnapshotStore = store;
      try {
        const state = startPane(pane);
        read.resolve(snapshot);
        await chatHistoryRequests(state).initialSnapshotHydration?.promise;
        expect(state.chatMessages).toEqual(snapshot.messages);
        if (socketBlocked) {
          expect(state.connected).toBe(false);
        }
      } finally {
        pane.disconnectedCallback();
        store.disconnect();
      }
    },
  );

  it.each([
    { next: "agent:main:main:thread:$ab", accepts: false },
    { next: "AGENT:MAIN:MAIN:THREAD:$Ab", accepts: true },
  ])("fences a held opaque Matrix snapshot for $next", async ({ next, accepts }) => {
    const originalKey = "agent:main:main:thread:$Ab";
    const snapshot = {
      messages: [nativeHistoryMessage(1, "Original thread reply")],
      sessionId: "original-session",
      pagination: { hasMore: false as const },
    };
    const read = createDeferred<typeof snapshot>();
    const store = new SessionSnapshotStore();
    vi.spyOn(store, "read").mockReturnValue(read.promise);
    const pane = createMountedPane(originalKey, new Map());
    pane.sessionSnapshotStore = store;
    let pending: Promise<void> | undefined;
    try {
      const state = startPane(pane);
      pending = expectDefined(
        chatHistoryRequests(state).initialSnapshotHydration,
        "held snapshot hydration",
      ).promise;
      state.sessionKey = next;
      read.resolve(snapshot);
      await pending;
      expect(state.chatMessages).toEqual(accepts ? snapshot.messages : []);
    } finally {
      read.resolve(snapshot);
      await pending;
      pane.disconnectedCallback();
      store.disconnect();
    }
  });

  it.each(
    ["memory", "stored"].flatMap((cacheMode) =>
      ["Gateway Author", undefined].map((senderName) => ({ cacheMode, senderName })),
    ),
  )(
    "keeps one attributed initial source through $cacheMode remount, custody, and promotion ($senderName)",
    async ({ cacheMode, senderName }) => {
      installTranscriptDomMocks();
      vi.stubGlobal("indexedDB", new IDBFactory());
      const mediaResponse = createDeferred<Response>();
      vi.stubGlobal(
        "fetch",
        vi.fn(() => mediaResponse.promise),
      );
      const targetSessionKey = "agent:main:cached-initial";
      const runId = "cached-initial-send";
      const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
      const request = vi.fn().mockResolvedValue({
        messages: [],
        sessionId: "cached-initial-session",
        sessionInfo: {
          key: targetSessionKey,
          kind: "direct",
          updatedAt: 1,
          hasActiveRun: true,
          status: "running",
        },
      } satisfies ChatHistoryResult);
      const client = createGatewayBrowserClientFixture({ request });
      const context = createInitializationContext(client);
      context.gateway.snapshot.hello = transcriptOnlyHello;
      vi.spyOn(context.sessions, "listBranches").mockResolvedValue([]);
      context.chatSubmissions.retain(
        buildInitialChatSubmission(
          targetSessionKey,
          {
            text: "Keep the attributed initial image",
            createdAt: 1,
            sender: { id: "local-author", name: "Local Author" },
            attachments: [{ id: "cached-image", mimeType: "image/png", dataUrl }],
          },
          client,
          runId,
        ),
      );
      const sharedMessages: ChatMessageCache = new Map();
      const store = new SessionSnapshotStore(sharedMessages);
      observeChatCache(sharedMessages, store);
      const mount = (stored = false) => {
        const pane = createMountedPane(targetSessionKey, sharedMessages);
        pane.context = context;
        if (stored) {
          pane.sessionSnapshotStore = store;
        }
        startPane(pane, (state) => Object.assign(state, { client, connected: true }));
        return pane;
      };
      const first = mount();
      try {
        await loadChatHistory(first.state);
        const cached = readChatSessionSnapshot(sharedMessages, first.state, {
          sessionKey: targetSessionKey,
        });
        expect(cached?.messages).toEqual(first.state.chatMessages);
        expect(cached?.messages).toHaveLength(1);
        expect(cached?.messages[0]).toMatchObject({ __openclaw: { senderId: "local-author" } });
      } finally {
        first.disconnectedCallback();
      }
      await store.flush();
      if (cacheMode === "stored") {
        sharedMessages.clear();
      }
      const remounted = mount(cacheMode === "stored");
      const transcript = createTestTranscript();
      let view: ReturnType<typeof mountChatThread> | undefined;
      const renderPane = (): ReturnType<typeof mountChatThread> => {
        const props = {
          ...threadProps("cached-initial-pane", targetSessionKey, remounted.state.chatMessages),
          pendingInputs: getChatPendingInputs(remounted.state)?.page.items,
          assistantAttachmentAuthToken: "test-auth-token",
          connectionEpoch: 1,
          mediaOwner: renderPane,
        };
        if (view) {
          view.update(props);
        } else {
          view = mountChatThread(props, transcript);
        }
        transcript.update();
        return view;
      };
      try {
        await vi.waitFor(() =>
          expect(
            readChatSessionSnapshot(sharedMessages, remounted.state, {
              sessionKey: targetSessionKey,
            }),
          ).not.toBeNull(),
        );
        const { container } = renderPane();
        transcript.start();
        flush();
        await vi.dynamicImportSettled();
        const displayed = await waitForSolid(() =>
          expectDefined(
            container.querySelector<HTMLImageElement>(".chat-message-image"),
            "remounted initial image",
          ),
        );
        Object.defineProperty(displayed, "naturalWidth", { value: 1 });
        displayed.dispatchEvent(new Event("load"));
        const expectRenderedInput = (text: string, author: string | undefined) => {
          expect(container.querySelectorAll(".chat-bubble")).toHaveLength(1);
          expect(container.querySelectorAll(".chat-message-image")).toHaveLength(1);
          expect(container.querySelector(".chat-message-image")).toBe(displayed);
          expect(displayed.getAttribute("src")).toBe(dataUrl);
          expect(container.querySelector('[aria-busy="true"]')).toBeNull();
          expect(container.textContent).toContain(text);
          const sender = container.querySelector(".chat-sender-name");
          if (author === undefined) {
            expect(sender).toBeNull();
          } else {
            expect(sender?.textContent?.trim()).toBe(author);
          }
        };
        expectRenderedInput("Keep the attributed initial image", "Local Author");
        const metadata = {
          id: "pending:cached-input",
          ...(senderName ? { senderName } : {}),
          media: [{ url: "media://inbound/cached-image", contentType: "image/png" }],
          mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
        };
        const custodyMessage = {
          role: "user",
          content: "Gateway accepted the initial image",
          __openclaw: metadata,
        };
        applyChatPendingInputs(remounted.state, {
          total: 1,
          items: [
            { id: "cached-input", runId, acceptedAt: 1, state: "queued", message: custodyMessage },
          ],
        });
        renderPane();
        expect(remounted.state.chatMessages).toEqual([]);
        expect(
          getChatPendingInputs(remounted.state)?.page.items.map((item) => item.message),
        ).toEqual([custodyMessage]);
        expectRenderedInput(custodyMessage.content, senderName);
        expect(container.textContent).not.toContain("Keep the attributed initial image");
        expect(custodyMessage["__openclaw"]).toBe(metadata);
        const canonicalMessage = {
          ...custodyMessage,
          content: "Gateway persisted the initial image",
          __openclaw: {
            ...metadata,
            id: "cached-input",
            seq: 1,
            idempotencyKey: `${runId}:user`,
            runId: "execution-run",
          },
        };
        request.mockResolvedValue({
          sessionId: "cached-initial-session",
          messages: [canonicalMessage],
          pendingInputs: { items: [], total: 0 },
        });
        await loadChatHistory(remounted.state);
        renderPane();
        expect(remounted.state.chatMessages).toEqual([canonicalMessage]);
        expectRenderedInput(canonicalMessage.content, senderName);
        expect(container.textContent).not.toContain(custodyMessage.content);
        expect(request.mock.calls.every(([method]) => method === "chat.history")).toBe(true);
      } finally {
        view?.unmount();
        releaseChatMediaResourceOwner(renderPane);
        transcript.dispose();
        remounted.disconnectedCallback();
        await store.flush();
        await clearStoredChatSnapshots();
      }
    },
  );

  it.each(["delayed", "immediate"] as const)(
    "hydrates persistent history without overwriting its %s network refresh",
    async (timing) => {
      vi.stubGlobal("indexedDB", new IDBFactory());
      const targetSessionKey = "agent:main:persistent";
      const cachedMessages = [nativeHistoryMessage(1, "persistent history")];
      const networkMessages = [nativeHistoryMessage(1, "network history")];
      await writeStoredSnapshot(targetSessionKey, cachedMessages);
      const response = createDeferred<Record<string, unknown>>();
      const request = vi.fn(() => response.promise);
      const hydration = networkHydration(
        targetSessionKey,
        timing === "delayed"
          ? createGatewayBrowserClientFixture({ request })
          : ({ request } as unknown as GatewayBrowserClient),
      );
      if (timing === "immediate") {
        response.resolve({ messages: networkMessages, sessionId: "network-session" });
      }
      try {
        const state = hydration.start();
        if (timing === "delayed") {
          await vi.waitFor(() => expect(state.chatMessages).toEqual(cachedMessages));
          expect(request).toHaveBeenCalledWith(
            "chat.history",
            expect.objectContaining({ sessionKey: targetSessionKey }),
            { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
          );
          response.resolve({ messages: networkMessages, sessionId: "network-session" });
        }
        await vi.waitFor(() => expect(state.chatMessages).toEqual(networkMessages));
        if (timing === "immediate") {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
          expect(state.chatMessages).toEqual(networkMessages);
        }
      } finally {
        await hydration.dispose();
      }
    },
  );

  it("merges stored history with an admitted prompt when hydration resolves late", async () => {
    vi.useFakeTimers();
    const targetSessionKey = "agent:main:first-turn-retry";
    const client = {
      addEventListener: vi.fn(() => vi.fn()),
      request: vi.fn(),
    } as unknown as GatewayBrowserClient;
    const sharedMessages: ChatMessageCache = new Map();
    const pane = createMountedPane(targetSessionKey, sharedMessages);
    const context = pane.context;
    context.gateway.snapshot.client = client;
    let deliverStoredSnapshot: ((snapshot: unknown) => void) | undefined;
    pane.sessionSnapshotStore = {
      readReady: () => undefined,
      read: () =>
        new Promise((resolve) => {
          deliverStoredSnapshot = resolve;
        }),
    } as never;
    context.chatSubmissions.retain(
      buildInitialChatSubmission(
        targetSessionKey,
        { attachments: [], createdAt: 1, text: "retry the rejected prompt" },
        client,
        "initial-run",
      ),
    );
    try {
      const attachedState = startPane(pane);
      expect(attachedState?.chatMessages).toEqual([
        expect.objectContaining({
          role: "user",
          content: [expect.objectContaining({ type: "text", text: "retry the rejected prompt" })],
        }),
      ]);
      const storedMessage = nativeHistoryMessage(1, "stored transcript");
      const storedPagination = { hasMore: true as const, nextOffset: 1, totalMessages: 3 };
      deliverStoredSnapshot?.({
        deltaCursor: "stored-cursor",
        displayedLeafEntryId: "stored-leaf",
        messages: [storedMessage],
        pagination: storedPagination,
        sessionId: "stored-session",
      });
      await vi.advanceTimersByTimeAsync(0);
      vi.advanceTimersToNextFrame();
      await vi.advanceTimersByTimeAsync(1);
      expect(deliverStoredSnapshot).toBeDefined();
      expect(attachedState?.chatMessages).toEqual([
        storedMessage,
        expect.objectContaining({
          role: "user",
          content: [expect.objectContaining({ type: "text", text: "retry the rejected prompt" })],
        }),
      ]);
      expect(attachedState).toMatchObject({
        chatDisplayedLeafEntryId: "stored-leaf",
        chatHistoryPagination: storedPagination,
        currentSessionId: "stored-session",
      });
      expect(
        readChatSessionSnapshot(sharedMessages, pane.state, {
          sessionKey: targetSessionKey,
        }),
      ).toEqual({
        deltaCursor: "stored-cursor",
        displayedLeafEntryId: "stored-leaf",
        messages: attachedState?.chatMessages,
        pagination: storedPagination,
        sessionId: "stored-session",
      });
    } finally {
      pane.disconnectedCallback();
      vi.useRealTimers();
    }
  });
});
