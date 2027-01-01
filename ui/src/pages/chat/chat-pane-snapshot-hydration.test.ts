import { expectDefined } from "@openclaw/normalization-core";
import { IDBFactory } from "fake-indexeddb";
/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { loadSettings } from "../../app/settings.ts";
import type { BoardProvider } from "../../lib/board/provider.ts";
import { createBoardWidget } from "../../lib/board/widget.test-support.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createInitializationContext,
  createSessionContext,
  createGatewayBrowserClientFixture,
} from "./chat-application-context.test-support.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { loadChatHistory } from "./chat-history.ts";
import { ChatPaneRuntime } from "./chat-pane-render.ts";
import {
  createPaneTestHost,
  getPaneTestRuntime,
  nativeHistoryMessage,
  mountBoardPanel,
  type TestChatPane,
} from "./chat-pane.test-support.ts";
import { applyChatPendingInputs, getChatPendingInputs } from "./chat-pending-inputs.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { refreshPageChat } from "./chat-state-refresh.ts";
import "../../components/board/board-view.tsx";
import { createTestTranscript } from "./chat-view.test-helpers.ts";
import { releaseChatMediaResourceOwner } from "./components/chat-message-media.ts";
import { mountChatThread } from "./components/chat-thread.test-support.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  threadProps,
} from "./components/chat-transcript.test-support.ts";
import {
  cacheChatSessionSnapshot,
  observeChatCache,
  readChatSessionSnapshot,
  type ChatMessageCache,
} from "./session-message-cache.ts";
import { publishSnapshotInvalidation } from "./session-snapshot-invalidation-events.ts";
import { clearStoredChatSnapshots } from "./session-snapshot-invalidation.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";
import { writeSnapshotFixture } from "./session-snapshot.test-support.ts";
import { openSlot } from "./sidebar-layout.ts";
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
    pane.context = createInitializationContext(client ?? createGatewayBrowserClientFixture());
    pane.context.gateway.snapshot.selfUser = null;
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

  function observe(pane: TestChatPane, sessionId?: string) {
    const state = pane.state;
    state.connected = true;
    pane.synchronizeSessionObservation();
    const observation = expectDefined(pane.resourceSessionObservation(), "live observation");
    if (sessionId) {
      observation.captureReconcile()({
        key: state.sessionKey,
        kind: "direct",
        sessionId,
        updatedAt: 1,
      });
    }
    return observation;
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
          observe(pane, "persistent-session");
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

  it.each([
    "denied",
    "missing after older row",
    "newer grant",
    "temporary",
    "unrelated",
    "unsaved",
  ] as const)(
    "orders a mounted history reply with an unadopted session id (%s)",
    async (scenario) => {
      installTranscriptDomMocks();
      const key = "agent:main:history-denial";
      const row = { key, kind: "direct" as const, sessionId: "history-session", updatedAt: 1 };
      const history = createDeferred<ChatHistoryResult>();
      const fresh = createDeferred<ChatHistoryResult>();
      let currentHistory = history;
      const lookup = createDeferred<{ session: null }>();
      const listing = createDeferred<ReturnType<typeof sessionsResult>>();
      const listingStarted = createDeferred();
      const request = vi.fn((method: string) => {
        if (method === "chat.history") {
          return currentHistory.promise;
        }
        if (method === "sessions.list") {
          listingStarted.resolve();
          return listing.promise;
        }
        return new Promise(() => {});
      });
      const client = createGatewayBrowserClientFixture({ request });
      const pane = createMountedPane(key, new Map(), client);
      vi.spyOn(pane.context.sessions, "describe").mockReturnValueOnce(lookup.promise);
      const transcript = createTestTranscript();
      let view: ReturnType<typeof mountChatThread> | undefined;
      const render = (state: ChatPageHost) => {
        const props = threadProps("denial-thread", key, state.chatMessages);
        if (view) {
          view.update(props);
        } else {
          view = mountChatThread(props, transcript);
        }
        transcript.update();
        flush();
        return view.container;
      };
      try {
        const state = startPane(pane);
        state.chatMessage = "unfinished draft";
        const earlierRoster =
          scenario === "missing after older row"
            ? pane.context.sessions.refresh({ agentId: "main" })
            : null;
        if (earlierRoster) {
          await listingStarted.promise;
        }
        pane.presented = true;
        const observation = observe(pane);
        expect(observation.row).toBeNull();
        expect(render(state).textContent).not.toContain("old private message");
        const pending = refreshPageChat(state, { awaitHistory: true, scheduleScroll: false });
        await vi.waitFor(() =>
          expect(request.mock.calls.some(([method]) => method === "chat.history")).toBe(true),
        );
        const version = chatHistoryRequests(state).historyVersion;
        expect(state.currentSessionId).toBeFalsy();
        if (earlierRoster) {
          listing.resolve(sessionsResult([row]));
          await earlierRoster;
          expect(observation.row?.sessionId).toBe(row.sessionId);
          expect(state.currentSessionId).toBeFalsy();
        }
        if (scenario === "newer grant") {
          observation.captureReconcile()(row);
          expect(observation.row).toEqual(row);
        }
        if (scenario === "unrelated") {
          const unrelated = pane.context.sessions.observeRow(
            { key: "agent:main:other", agentId: "main" },
            () => {},
            { withdrawOnAbsence: true },
          );
          unrelated.captureReconcile()(undefined);
        }
        if (scenario === "denied" || scenario === "newer grant" || scenario === "temporary") {
          const error =
            scenario === "temporary"
              ? new GatewayRequestError({ code: "UNAVAILABLE", message: "Retry", retryable: true })
              : new GatewayRequestError({ code: "FORBIDDEN", message: "No access" });
          lookup.reject(error);
          await expect(lookup.promise).rejects.toBe(error);
        } else {
          lookup.resolve({ session: null });
          await lookup.promise;
        }
        const withheld = scenario === "denied" || scenario === "missing after older row";
        if (withheld) {
          await vi.waitFor(() => {
            expect(observation.hasObserved).toBe(true);
            expect(observation.row).toBeNull();
          });
        }
        expect(state.chatMessage).toBe("unfinished draft");
        history.resolve({
          sessionId: row.sessionId,
          sessionInfo: row,
          messages: [nativeHistoryMessage(1, "old private message")],
        });
        await pending;
        if (withheld) {
          expect(render(state).textContent).not.toContain("old private message");
          expect(state.chatMessages).toEqual([]);
          expect(chatHistoryRequests(state).historyVersion).toBeGreaterThan(version);
          currentHistory = fresh;
          observation.captureReconcile()(row);
          expect(observation.row).toEqual(row);
          const resumed = refreshPageChat(state, { awaitHistory: true, scheduleScroll: false });
          await vi.waitFor(() =>
            expect(request.mock.calls.filter(([method]) => method === "chat.history")).toHaveLength(
              2,
            ),
          );
          fresh.resolve({
            sessionId: row.sessionId,
            sessionInfo: row,
            messages: [nativeHistoryMessage(2, "fresh permitted message")],
          });
          await resumed;
          expect(render(state).textContent).toContain("fresh permitted message");
        } else {
          expect(render(state).textContent).toContain("old private message");
        }
        expect(state.chatMessage).toBe("unfinished draft");
        expect(request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(0);
      } finally {
        listing.resolve(sessionsResult([]));
        lookup.resolve({ session: null });
        history.resolve({ messages: [] });
        fresh.resolve({ messages: [] });
        view?.unmount();
        transcript.dispose();
        pane.disconnectedCallback();
      }
    },
  );

  it.each(["queued", "older absence", "replacement"] as const)(
    "accepts a fresh history retry without publishing an earlier read (%s)",
    async (scenario) => {
      const key = "agent:main:retry";
      const oldHistory = createDeferred<ChatHistoryResult>();
      const fresh = createDeferred<ChatHistoryResult>();
      const row = { key, kind: "direct" as const, sessionId: "new-session", updatedAt: 2 };
      let count = 0;
      const request = vi.fn((method: string) => {
        if (method !== "chat.history") {
          return new Promise(() => {});
        }
        count++;
        return count === 1 && scenario !== "older absence" ? oldHistory.promise : fresh.promise;
      });
      const pane = createMountedPane(
        key,
        new Map(),
        createGatewayBrowserClientFixture({ request }),
      );
      try {
        const state = startPane(pane);
        state.chatMessage = "unsent draft";
        const observation = observe(pane, scenario === "replacement" ? "old-session" : undefined);
        const previous = observation.captureReconcile();
        if (scenario === "older absence") {
          observation.captureReconcile()(undefined);
        }
        const refresh = () => refreshPageChat(state, { awaitHistory: true, scheduleScroll: false });
        const initial = refresh();
        await vi.waitFor(() => expect(count).toBe(1));
        let retry;
        if (scenario === "replacement") {
          expect(state.sessions.captureReconcile()(row, undefined, { resultAgentId: "main" })).toBe(
            true,
          );
          expect(pane.resourceSessionObservation()?.row?.sessionId).toBe(row.sessionId);
          oldHistory.resolve({
            sessionId: "old-session",
            messages: [nativeHistoryMessage(1, "old private message")],
          });
          await initial;
          expect(state.chatMessages).toEqual([]);
          retry = refresh();
        } else {
          if (scenario === "queued") {
            retry = loadChatHistory(state, { supersedeInFlight: true });
          }
          previous(undefined);
          oldHistory.resolve({ messages: [nativeHistoryMessage(1, "old private message")] });
        }
        await vi.waitFor(() => expect(count).toBe(scenario === "older absence" ? 1 : 2));
        expect(state.chatMessages).toEqual([]);
        fresh.resolve({
          sessionId: row.sessionId,
          sessionInfo: row,
          messages: [nativeHistoryMessage(2, "fresh permitted message")],
        });
        await Promise.all([initial, retry]);
        expect(state.chatMessages).toEqual([nativeHistoryMessage(2, "fresh permitted message")]);
        expect(state.chatMessage).toBe("unsent draft");
        expect(request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(0);
      } finally {
        oldHistory.resolve({ messages: [] });
        fresh.resolve({ messages: [] });
        pane.disconnectedCallback();
      }
    },
  );

  it.each(["shared", "previously withdrawn", "unrelated"] as const)(
    "withdraws mounted reads only for the denied conversation (%s)",
    async (scenario) => {
      const key = "agent:main:shared";
      const other = scenario === "unrelated" ? "agent:main:other" : key;
      const pending = createDeferred<ChatHistoryResult>();
      const independent = createDeferred<ChatHistoryResult>();
      const request = vi.fn((method: string, params: unknown) => {
        if (method !== "chat.history" || !params || typeof params !== "object") {
          return new Promise(() => {});
        }
        return "sessionKey" in params && params.sessionKey === key
          ? pending.promise
          : independent.promise;
      });
      const client = createGatewayBrowserClientFixture({ request });
      const first = createMountedPane(key, new Map(), client);
      const second = createMountedPane(other, new Map(), client);
      second.context = first.context;
      try {
        const a = startPane(first);
        const b = startPane(second);
        const known = scenario === "previously withdrawn" ? "shared-session" : undefined;
        const access = observe(first, known);
        observe(second, known);
        if (known) {
          access.captureReconcile()(undefined);
        }
        const refresh = (state: ChatPageHost) =>
          refreshPageChat(state, { awaitHistory: true, scheduleScroll: false });
        const reads = known ? [refresh(b)] : [refresh(a), refresh(b)];
        await vi.waitFor(() =>
          expect(request.mock.calls.filter(([method]) => method === "chat.history")).toHaveLength(
            scenario === "unrelated" ? 2 : 1,
          ),
        );
        access.captureReconcile()(undefined);
        pending.resolve({
          sessionId: "shared-session",
          sessionInfo: { key, kind: "direct", sessionId: "shared-session", updatedAt: 1 },
          messages: [nativeHistoryMessage(1, "old private message")],
        });
        independent.resolve({
          sessionId: "independent-session",
          sessionInfo: {
            key: other,
            kind: "direct",
            sessionId: "independent-session",
            updatedAt: 1,
          },
          messages: [nativeHistoryMessage(2, "independent message")],
        });
        await Promise.all(reads);
        expect(a.chatMessages).toEqual([]);
        expect(b.chatMessages).toEqual(
          scenario === "unrelated" ? [nativeHistoryMessage(2, "independent message")] : [],
        );
      } finally {
        pending.resolve({ messages: [] });
        independent.resolve({ messages: [] });
        first.disconnectedCallback();
        second.disconnectedCallback();
      }
    },
  );

  it.each([
    "admitted",
    "denied on reconnect",
    "missing on reconnect",
    "forbidden on lookup",
    "unadmitted",
    "unconfirmed",
    "access-lost",
    "retired",
    "changed-account",
    "changed-scope",
    "replaced",
    "withdrawn",
    "replaced-unmounted",
    "withdrawn-unmounted",
    "agent switch",
    "bounded roster",
    "withdrawn before switch",
    "denied before switch",
    "invalidated",
  ] as const)("restores only same-tab admitted memory while offline (%s)", async (scenario) => {
    const key = "agent:main:offline-return";
    let roster: ChatPageHost["sessionsResult"] = null;
    let holdRoster = false;
    const client = createGatewayBrowserClientFixture({
      recoveryScope: "test-recovery-scope",
      offlineRecoveryScope: "test-recovery-scope",
      recoveryScopeReady: true,
      request: (method) =>
        method === "sessions.list" && !holdRoster ? roster : new Promise(() => {}),
    });
    const memory: ChatMessageCache = new Map();
    const first = createMountedPane(key, memory, client);
    const context = createSessionContext(client);
    first.context = context;
    first.context.gateway.snapshot.selfUser =
      scenario === "unconfirmed" ? undefined : { id: "reader-a", name: "Reader A" };
    const state = startPane(first);
    state.selfUser = first.context.gateway.snapshot.selfUser ?? null;
    state.hello = first.context.gateway.snapshot.hello;
    first.presented = true;
    const messages = [nativeHistoryMessage(1, "Previously displayed message")];
    cacheChatSessionSnapshot(memory, state, state, {
      messages,
      sessionId: "admitted-session",
      pagination: { hasMore: false },
    });
    const observation = observe(first, "admitted-session");
    roster = expectDefined(state.sessionsResult, "live roster");
    await context.sessions.refresh();
    expect(context.sessions.presentation.result?.sessions[0]?.sessionId).toBe("admitted-session");
    first.retainChatSnapshotAdmission(observation);
    if (scenario === "unadmitted") {
      const saved = expectDefined(readChatSessionSnapshot(memory, state, state), "snapshot");
      memory.clear();
      cacheChatSessionSnapshot(memory, state, state, saved);
    } else if (scenario === "replaced") {
      cacheChatSessionSnapshot(memory, state, state, {
        messages,
        sessionId: "replacement-session",
        pagination: { hasMore: false },
      });
    } else if (scenario === "withdrawn") {
      observation.captureReconcile()(undefined);
    } else if (scenario === "changed-account") {
      first.context.gateway.snapshot.selfUser = {
        id: "reader-b",
        name: "Reader B",
      };
      first.retainChatSnapshotAdmission(observation);
    } else if (scenario === "invalidated") {
      await publishSnapshotInvalidation({});
    }
    first.disconnectedCallback();
    roster = expectDefined(first.context.sessions.state.result, "live roster");
    if (scenario === "replaced-unmounted") {
      roster = {
        ...roster,
        ts: 2,
        sessions: [
          {
            ...expectDefined(roster.sessions[0], "live row"),
            sessionId: "replacement-session",
            updatedAt: 2,
          },
        ],
      };
      await context.sessions.refresh({ force: true });
      expect(first.context.sessions.state.result?.sessions[0]?.sessionId).toBe(
        "replacement-session",
      );
      expect(readChatSessionSnapshot(memory, state, state)?.sessionId).toBe("admitted-session");
    } else if (scenario === "bounded roster") {
      const other = {
        key: "agent:main:other",
        sessionId: "other",
        kind: "direct" as const,
        updatedAt: 2,
      };
      roster = { ...sessionsResult([other], 2), totalCount: 2, hasMore: true, nextOffset: 1 };
      await context.sessions.refresh({ force: true, limit: 1 });
      expect(context.sessions.presentation.result?.sessions).toEqual([other]);
      expect(context.sessions.presentation.result?.hasMore).toBe(true);
    } else if (scenario === "denied before switch") {
      const current = context.sessions.observeRow({ key, agentId: "main" }, () => {}, {
        withdrawOnAbsence: true,
      });
      current.captureReconcile()(undefined);
      current.dispose();
      expect(context.sessions.presentation.result?.sessions).toEqual([]);
    } else if (scenario === "withdrawn-unmounted" || scenario === "withdrawn before switch") {
      roster = { ...roster, ts: 2, sessions: [], count: 0 };
      await context.sessions.refresh({ force: true });
      expect(context.sessions.presentation.result?.sessions).toEqual([]);
    }
    const remounted = createMountedPane(key, memory, client);
    remounted.context = first.context;
    const connected = { ...context.gateway.snapshot };
    context.publishGatewaySnapshot({
      ...context.gateway.snapshot,
      phase: "reconnecting",
      selfUser: undefined,
      hello: null,
      accessLost: scenario === "access-lost",
    });
    expect(context.sessions.state.result).toBeNull();
    if (scenario.endsWith("switch")) {
      context.agentSelection.set("research");
      context.agentSelection.set("main");
      expect(context.sessions.presentation.result).toBeNull();
    }
    if (scenario === "retired" || scenario === "changed-scope") {
      Object.defineProperty(
        client,
        scenario === "retired" ? "offlineRecoveryRetired" : "recoveryScope",
        {
          configurable: true,
          value: scenario === "retired" ? true : "other-recovery-scope",
        },
      );
    }
    try {
      const restored = startPane(remounted);
      restored.connected = false;
      expect(restored.chatMessages).toEqual([]);
      remounted.hydrateStoredChatSnapshot(restored, key);
      await chatHistoryRequests(restored).initialSnapshotHydration?.promise;
      const reconnect =
        scenario === "denied on reconnect" ||
        scenario === "missing on reconnect" ||
        scenario === "forbidden on lookup";
      const admitted =
        scenario === "admitted" ||
        scenario === "agent switch" ||
        scenario === "bounded roster" ||
        reconnect;
      expect(restored.chatMessages).toEqual(admitted ? messages : []);
      expect(restored.currentSessionId ?? null).toBe(admitted ? "admitted-session" : null);
      if (reconnect) {
        restored.chatMessage = "unfinished draft";
        holdRoster = true;
        context.publishGatewaySnapshot(connected);
        restored.selfUser = connected.selfUser ?? null;
        restored.hello = connected.hello;
        const description = createDeferred<{ session: null }>();
        vi.spyOn(context.sessions, "describe").mockReturnValueOnce(description.promise);
        remounted.presented = true;
        const current = observe(remounted);
        expect(current.row).toBeNull();
        expect(restored.chatMessages).toEqual(messages);
        if (scenario === "denied on reconnect") {
          vi.spyOn(restored.sessions, "subscribeMessages").mockRejectedValueOnce(
            new GatewayRequestError({ code: "FORBIDDEN", message: "No access" }),
          );
          await expect(syncSelectedSessionMessageSubscription(restored)).resolves.toBe(false);
        } else {
          if (scenario === "forbidden on lookup") {
            description.reject(
              new GatewayRequestError({ code: "FORBIDDEN", message: "No access" }),
            );
            await expect(description.promise).rejects.toThrow("No access");
          } else {
            description.resolve({ session: null });
            await description.promise;
          }
          expect(current.hasObserved).toBe(true);
        }
        expect(restored.chatMessages).toEqual([]);
        expect(restored.currentSessionId).toBeFalsy();
        expect(restored.chatMessage).toBe("unfinished draft");
      }
    } finally {
      remounted.disconnectedCallback();
    }
  });

  it.each([
    "ready",
    "pending",
    "cold",
    "removed-before",
    "removed-during",
    "newer",
    "newer-before",
    "replaced",
    "stored-other",
    "denied",
    "revoked",
    "withdrawn",
    "disconnected",
    "new-connection",
    "same-client-reconnect",
    "retired-connection",
    "row-generation",
    "forgotten",
    "cleared",
  ] as const)("restores only a current matching saved board on remount (%s)", async (scenario) => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const sessionKey = "agent:main:remount-board";
    const sessionId = "remount-session";
    const live = [nativeHistoryMessage(2, "live message")];
    const stored = [nativeHistoryMessage(1, "old stored message")];
    const board = { sessionKey, revision: 1, tabs: [], widgets: [] };
    const client = createGatewayBrowserClientFixture({
      offlineRecoveryScope: "test-recovery-scope",
      recoveryScopeReady: false,
      request: () => new Promise(() => {}),
    });
    const sharedMessages: ChatMessageCache = new Map();
    const first = createMountedPane(sessionKey, sharedMessages, client);
    startPane(first);
    first.state.currentSessionId = sessionId;
    first.state.chatMessages = live;
    cacheChatSessionSnapshot(sharedMessages, first.state, first.state, {
      messages: live,
      sessionId,
      deltaCursor: "live-cursor",
      pagination: { hasMore: false },
      ...(scenario === "removed-before"
        ? { board: null }
        : scenario === "newer-before"
          ? { board: { snapshot: { ...board, revision: 2 }, receivedAtMs: 2 } }
          : {}),
    });
    first.disconnectedCallback();
    const remounted = createMountedPane(sessionKey, sharedMessages, client) as TestChatPane & {
      resolveBoardProvider: () => BoardProvider;
    };
    remounted.context.gateway.snapshot.hello = gatewayHelloForMethods([
      "chat.history",
      "board.get",
    ]);
    const store = new SessionSnapshotStore(sharedMessages);
    try {
      const state = startPane(remounted);
      const cacheKey = resolveChatSnapshotKey(state, state);
      const writer = new SessionSnapshotStore();
      writeSnapshotFixture(writer, cacheKey, {
        messages: stored,
        sessionId: scenario === "stored-other" ? "other-session" : sessionId,
        deltaCursor: "stored-cursor",
        pagination: { hasMore: false },
        board: { snapshot: board, receivedAtMs: 1 },
      });
      await writer.flush();
      store.connect();
      observeChatCache(sharedMessages, store);
      remounted.sessionSnapshotStore = store;
      if (scenario !== "cold" && scenario !== "removed-before" && scenario !== "newer-before") {
        const warming = store.warm(cacheKey);
        if (scenario === "ready" || scenario === "stored-other") {
          await warming;
        }
      }
      expect(state.currentSessionId).toBeFalsy();
      expect(readChatSessionSnapshot(sharedMessages, state, state)?.board).toEqual(
        scenario === "removed-before"
          ? null
          : scenario === "newer-before"
            ? { snapshot: { ...board, revision: 2 }, receivedAtMs: 2 }
            : undefined,
      );
      const provider = remounted.resolveBoardProvider();
      const read = vi.spyOn(store, "read");
      if (scenario === "denied") {
        state.hello = gatewayHelloForMethods(["chat.history", "board.get"], []);
      }
      Object.defineProperty(client, "recoveryScopeReady", { value: true });
      const observation = observe(remounted, scenario === "replaced" ? "other-session" : sessionId);
      const hydration = chatHistoryRequests(state).initialSnapshotHydration;
      if (scenario === "denied") {
        expect(hydration).toBeUndefined();
      }
      if (scenario === "ready" || scenario === "removed-before" || scenario === "newer-before") {
        expect(read).not.toHaveBeenCalled();
      } else if (scenario === "pending" || scenario === "cold") {
        expect(read).toHaveBeenCalledWith(cacheKey, true);
      }
      if (scenario !== "replaced" && scenario !== "denied") {
        expect(state.chatMessages).toEqual(live);
        expect(state.chatHistoryCursor?.cursor).toBe("live-cursor");
      } else {
        expect(state.chatMessages).toEqual([]);
      }
      if (scenario === "ready") {
        expect(provider.hasLoadedSnapshot).toBe(true);
        expect(provider.snapshot$.value).toEqual(board);
      } else if (scenario === "pending" || scenario === "cold") {
        expect(provider.hasLoadedSnapshot).toBe(false);
      }
      if (scenario === "withdrawn") {
        observation.captureReconcile()(undefined);
        expect(observation.row).toBeNull();
      } else if (scenario === "revoked") {
        remounted.applyGatewaySnapshot({
          ...remounted.context.gateway.snapshot,
          hello: gatewayHelloForMethods(["chat.history", "board.get"], []),
        });
        expect(state.hello?.auth.scopes).toEqual([]);
      } else if (scenario === "new-connection") {
        remounted.applyGatewaySnapshot({
          ...remounted.context.gateway.snapshot,
          client: createGatewayBrowserClientFixture(),
        });
        expect(state.client).not.toBe(client);
      } else if (scenario === "same-client-reconnect") {
        const previousEpoch = state.connectionEpoch;
        remounted.applyGatewaySnapshot({ ...remounted.context.gateway.snapshot, phase: "stopped" });
        remounted.applyGatewaySnapshot({
          ...remounted.context.gateway.snapshot,
          phase: "connected",
        });
        expect(state.client).toBe(client);
        expect(state.connected).toBe(true);
        expect(state.connectionEpoch).not.toBe(previousEpoch);
      } else if (scenario === "retired-connection") {
        Object.defineProperty(client, "offlineRecoveryRetired", {
          configurable: true,
          value: true,
        });
      } else if (scenario === "row-generation") {
        expect(
          remounted.context.sessions.captureReconcile()(
            { key: sessionKey, kind: "direct", sessionId: "other-session", updatedAt: 2 },
            undefined,
            { resultAgentId: "main" },
          ),
        ).toBe(true);
        expect(observation.isCurrent()).toBe(false);
      } else if (scenario === "disconnected") {
        state.connected = false;
      } else if (scenario === "forgotten") {
        store.forget(cacheKey);
      } else if (scenario === "cleared") {
        await publishSnapshotInvalidation({});
      } else if (scenario === "removed-during" || scenario === "newer") {
        cacheChatSessionSnapshot(sharedMessages, state, state, {
          ...expectDefined(readChatSessionSnapshot(sharedMessages, state, state), "live snapshot"),
          board:
            scenario === "newer" ? { snapshot: { ...board, revision: 2 }, receivedAtMs: 2 } : null,
        });
      }
      await hydration?.promise;
      const restored = scenario === "ready" || scenario === "pending" || scenario === "cold";
      if (scenario === "withdrawn" || scenario === "row-generation") {
        expect(state.chatMessages).toEqual([]);
        expect(state.chatHistoryCursor).toBeUndefined();
        expect(state.currentSessionId).toBeFalsy();
      } else if (scenario !== "replaced" && scenario !== "denied") {
        expect(state.chatMessages).toEqual(live);
        expect(state.chatHistoryCursor?.cursor).toBe("live-cursor");
      }
      if (scenario === "newer-before") {
        expect(provider.hasLoadedSnapshot).toBe(true);
        expect(provider.snapshot$.value).toEqual({ ...board, revision: 2 });
      } else if (scenario === "newer" && provider.hasLoadedSnapshot) {
        expect(provider.snapshot$.value).toEqual({ ...board, revision: 2 });
      } else {
        expect(provider.hasLoadedSnapshot).toBe(restored);
        if (restored) {
          expect(provider.snapshot$.value).toEqual(board);
        }
      }
      const cached = readChatSessionSnapshot(sharedMessages, state, state);
      if (scenario === "forgotten" || scenario === "cleared" || scenario === "retired-connection") {
        expect(cached).toBeNull();
      } else {
        expect(cached).toMatchObject({ messages: live, sessionId, deltaCursor: "live-cursor" });
        expect(cached?.board).toEqual(
          restored
            ? { snapshot: board, receivedAtMs: 1 }
            : scenario === "removed-before" || scenario === "removed-during"
              ? null
              : scenario === "newer" || scenario === "newer-before"
                ? { snapshot: { ...board, revision: 2 }, receivedAtMs: 2 }
                : undefined,
        );
      }
    } finally {
      remounted.disconnectedCallback();
      store.disconnect();
      await store.whenIdle();
      await clearStoredChatSnapshots();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    "older null",
    "newer grant",
    "newer grant denied",
    "denied",
    "temporary",
    "retryable gateway",
    "unsaved",
  ] as const)("orders a mounted lookup against the roster (%s)", async (scenario) => {
    const key = "agent:main:mounted-ordering";
    installTranscriptDomMocks();
    const sessionId = "mounted-session";
    const board = {
      sessionKey: key,
      revision: 1,
      tabs: [
        { tabId: "main", title: "Visible dashboard", position: 0, chatDock: "right" as const },
        { tabId: "other", title: "Other dashboard", position: 1, chatDock: "right" as const },
      ],
      widgets: [
        createBoardWidget({
          title: "Visible board card",
          contentKind: "plugin",
          pluginKind: "session:report",
          heightMode: "auto",
          props: { blocks: [{ type: "text", text: "Private report body" }] },
        }),
      ],
    };
    const row = { key, kind: "direct" as const, sessionId, updatedAt: 1 };
    const other = {
      key: "agent:main:other-session",
      kind: "direct" as const,
      sessionId: "other-id",
      updatedAt: 1,
    };
    const listing = createDeferred<ReturnType<typeof sessionsResult>>();
    const started = createDeferred();
    const client = createGatewayBrowserClientFixture({
      request: (method) => {
        if (method === "sessions.list") {
          started.resolve();
          return listing.promise;
        }
        return new Promise(() => {});
      },
    });
    const memory: ChatMessageCache = new Map();
    const pane = createMountedPane(key, memory, client);
    pane.context.gateway.snapshot.hello = {
      ...gatewayHelloForMethods(["chat.history", "board.get"]),
      controlUiWidgetKinds: [{ pluginId: "session", kind: "session:report", label: "Report" }],
    };
    Reflect.set(pane, "boardProviderLifecycleConnected", true);
    const lookup = createDeferred<{ session: null }>();
    const sessions = pane.context.sessions;
    const lookupRequest = vi.spyOn(sessions, "describe").mockReturnValueOnce(lookup.promise);
    let transcript: ReturnType<typeof createTestTranscript> | undefined;
    let thread: ReturnType<typeof mountChatThread> | undefined;
    let boardContainer: HTMLDivElement | undefined;
    let boardPanel: ReturnType<typeof mountBoardPanel> | undefined;
    try {
      const state = startPane(pane);
      const messages = [nativeHistoryMessage(1, "visible transcript")];
      state.chatMessage = "unsent draft";
      if (scenario !== "unsaved") {
        state.currentSessionId = sessionId;
        state.chatMessages = messages;
        cacheChatSessionSnapshot(memory, state, state, {
          messages,
          sessionId,
          pagination: { hasMore: false },
          board: { snapshot: board, receivedAtMs: Date.now() },
        });
      }
      const newerGrant = scenario === "newer grant" || scenario === "newer grant denied";
      const early = newerGrant ? null : sessions.refresh({ agentId: "main" });
      if (early) {
        await started.promise;
      }
      pane.presented = true;
      const observation = observe(pane);
      expect(lookupRequest).toHaveBeenCalledWith({ key }, { client });
      const refresh = early ?? sessions.refresh({ agentId: "main" });
      listing.resolve(sessionsResult(scenario === "unsaved" ? [other] : [row, other]));
      await refresh;
      expect(state.chatMessages).toEqual(scenario === "unsaved" ? [] : messages);
      transcript = createTestTranscript();
      const mountedThread = mountChatThread(
        threadProps("mounted-ordering", key, state.chatMessages),
        transcript,
      );
      thread = mountedThread;
      transcript.start();
      flush();
      await vi.dynamicImportSettled();
      const mountedBoardContainer = document.body.appendChild(document.createElement("div"));
      boardContainer = mountedBoardContainer;
      const boardPane = pane as unknown as Parameters<typeof mountBoardPanel>[0];
      boardPanel = mountBoardPanel(
        boardPane,
        openSlot({ columns: [] }, "dashboard"),
        mountedBoardContainer,
        pane.context,
      );
      boardPanel.draw();
      await vi.dynamicImportSettled();
      await boardContainer.querySelector("openclaw-board-view")?.updateComplete;
      if (scenario !== "unsaved") {
        await waitForSolid(() =>
          expect(mountedThread.container.textContent).toContain("visible transcript"),
        );
        expect(boardPane.resolveBoardView().snapshot).toEqual(board);
        await waitForSolid(() => {
          expect(mountedBoardContainer.textContent).toContain("Visible board card");
          expect(mountedBoardContainer.querySelector("iframe")).toBeNull();
          expect(
            mountedBoardContainer.querySelector("openclaw-report-widget")?.textContent,
          ).toContain("Private report body");
        });
      }
      if (
        scenario === "denied" ||
        scenario === "newer grant denied" ||
        scenario === "temporary" ||
        scenario === "retryable gateway"
      ) {
        const error =
          scenario === "denied" || scenario === "newer grant denied"
            ? new GatewayRequestError({ code: "FORBIDDEN", message: "No access" })
            : scenario === "retryable gateway"
              ? new GatewayRequestError({
                  code: "UNAVAILABLE",
                  message: "Try again",
                  retryable: true,
                })
              : new Error("Temporary connection failure");
        lookup.reject(error);
        await expect(lookup.promise).rejects.toBe(error);
      } else {
        lookup.resolve({ session: null });
        await lookup.promise;
      }
      const withdrawn = scenario === "older null" || scenario === "denied";
      thread.update(threadProps("mounted-ordering", key, state.chatMessages));
      transcript.update();
      flush();
      boardPanel.draw();
      await boardContainer.querySelector("openclaw-board-view")?.updateComplete;
      const hidden = withdrawn || scenario === "unsaved";
      if (hidden) {
        expect(boardContainer.querySelector("openclaw-report-widget")).toBeNull();
      } else {
        expect(boardContainer.querySelector("openclaw-report-widget")?.textContent).toContain(
          "Private report body",
        );
      }
      expect({
        transcript: thread.container.textContent?.includes("visible transcript"),
        board:
          boardContainer
            .querySelector("openclaw-report-widget")
            ?.textContent?.includes("Private report body") ?? false,
        rowIds: sessions.presentation.result?.sessions.map((entry) => entry.sessionId),
        selected: observation.row?.sessionId,
        draft: state.chatMessage,
      }).toEqual({
        transcript: !hidden,
        board: !hidden,
        rowIds: hidden ? ["other-id"] : [sessionId, "other-id"],
        selected: hidden ? undefined : sessionId,
        draft: "unsent draft",
      });
    } finally {
      listing.resolve(sessionsResult([]));
      lookup.resolve({ session: null });
      boardPanel?.unmount();
      boardContainer?.remove();
      thread?.unmount();
      transcript?.dispose();
      pane.disconnectedCallback();
    }
  });

  it.each(["missing first", "joined missing", "joined denial"] as const)(
    "respects the original issue order of an active lookup (%s)",
    async (order) => {
      const key = "agent:main:ordered-lookup";
      const row = { key, kind: "direct" as const, sessionId: "saved-session", updatedAt: 1 };
      const other = { ...row, key: "agent:main:other", sessionId: "other-session" };
      const lookup = createDeferred<{ session: null }>();
      const listing = createDeferred<ReturnType<typeof sessionsResult>>();
      const started = createDeferred();
      const request = vi.fn((method: string) => {
        if (method === "sessions.list") {
          started.resolve();
          return listing.promise;
        }
        return method === "sessions.describe" ? lookup.promise : new Promise(() => {});
      });
      const client = createGatewayBrowserClientFixture({ request });
      const memory: ChatMessageCache = new Map();
      const first = createMountedPane(key, memory, client);
      const second = createMountedPane(key, memory, client);
      second.context = first.context;
      const sessions = first.context.sessions;
      const reads = vi.spyOn(sessions, "describe");
      try {
        const state = startPane(first);
        const messages = [nativeHistoryMessage(1, "saved message")];
        state.chatMessage = "unsent draft";
        cacheChatSessionSnapshot(memory, state, state, {
          messages,
          sessionId: row.sessionId,
          pagination: { hasMore: false },
        });
        const joined = order !== "missing first";
        const a = joined ? observe(first) : undefined;
        const refresh = sessions.refresh({ agentId: "main" });
        await started.promise;
        if (joined) {
          startPane(second);
        }
        const b = observe(joined ? second : first);
        expect(reads).toHaveBeenCalledTimes(joined ? 2 : 1);
        expect(
          request.mock.calls.filter(([method]) => method === "sessions.describe"),
        ).toHaveLength(1);
        expect(state.currentSessionId).toBeFalsy();
        expect(state.chatMessages).toEqual([]);
        if (joined) {
          listing.resolve(sessionsResult([row, other]));
          await refresh;
          expect(a?.row?.sessionId).toBe(row.sessionId);
          expect(b.row?.sessionId).toBe(row.sessionId);
          expect(state.chatMessages).toEqual(messages);
        }
        if (order === "joined denial") {
          lookup.reject(new GatewayRequestError({ code: "FORBIDDEN", message: "No access" }));
        } else {
          lookup.resolve({ session: null });
        }
        await Promise.allSettled(reads.mock.results.map((call) => call.value));
        if (!joined) {
          listing.resolve(sessionsResult([row, other]));
          await refresh;
        }
        expect({
          visible: sessions.presentation.result?.sessions.map((item) => item.sessionId),
          selected: b.row?.sessionId,
          messages: state.chatMessages,
          draft: state.chatMessage,
        }).toEqual({
          visible: joined ? [row.sessionId, other.sessionId] : [other.sessionId],
          selected: joined ? row.sessionId : undefined,
          messages: joined ? messages : [],
          draft: "unsent draft",
        });
        if (!joined) {
          await sessions.refresh({ agentId: "main", force: true });
          expect(b.row?.sessionId).toBe(row.sessionId);
          expect(state.chatMessages).toEqual(messages);
        }
        expect(request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(0);
      } finally {
        lookup.resolve({ session: null });
        listing.resolve(sessionsResult([]));
        second.disconnectedCallback();
        first.disconnectedCallback();
      }
    },
  );

  it.each(["already in flight", "issued after null"] as const)(
    "requires a fresh grant after missing lookup (%s)",
    async (timing) => {
      const key = "agent:main:later-grant";
      const row = { key, kind: "direct" as const, sessionId: "saved-session", updatedAt: 1 };
      const listing = createDeferred<ReturnType<typeof sessionsResult>>();
      const started = createDeferred();
      const client = createGatewayBrowserClientFixture({
        request: (method) => {
          if (method === "sessions.list") {
            started.resolve();
            return listing.promise;
          }
          return new Promise(() => {});
        },
      });
      const pane = createMountedPane(key, new Map(), client);
      const lookup = createDeferred<{ session: null }>();
      const sessions = pane.context.sessions;
      vi.spyOn(sessions, "describe").mockReturnValueOnce(lookup.promise);
      try {
        const state = startPane(pane);
        state.currentSessionId = row.sessionId;
        state.chatMessages = [nativeHistoryMessage(1, "previous message")];
        state.chatMessage = "unsent draft";
        pane.presented = true;
        const observation = observe(pane);
        const refresh =
          timing === "already in flight" ? sessions.refresh({ agentId: "main" }) : null;
        if (refresh) {
          await started.promise;
        }
        lookup.resolve({ session: null });
        await lookup.promise;
        expect(state.chatMessages).toEqual([]);
        expect(state.chatMessage).toBe("unsent draft");
        listing.resolve(sessionsResult([row]));
        if (refresh) {
          await refresh;
          expect(observation.row).toBeNull();
        }
        await sessions.refresh({ agentId: "main", force: true });
        expect(observation.row?.sessionId).toBe(row.sessionId);
        expect(sessions.presentation.result?.sessions.map((entry) => entry.sessionId)).toEqual([
          row.sessionId,
        ]);
        expect(state.chatMessage).toBe("unsent draft");
      } finally {
        listing.resolve(sessionsResult([]));
        lookup.resolve({ session: null });
        pane.disconnectedCallback();
      }
    },
  );

  it.each(["older roster", "newer grant", "temporary failure"])(
    "reconciles a late active lookup with an admitted saved conversation (%s)",
    async (scenario) => {
      const key = "agent:main:pending-lookup";
      const sessionId = "admitted-session";
      const row = { key, kind: "direct" as const, sessionId, updatedAt: 1 };
      const listing = createDeferred<ReturnType<typeof sessionsResult>>();
      const started = createDeferred();
      const client = createGatewayBrowserClientFixture({
        request: (method) => {
          if (method === "sessions.list") {
            started.resolve();
            return listing.promise;
          }
          return new Promise(() => {});
        },
      });
      const memory: ChatMessageCache = new Map();
      const pane = createMountedPane(key, memory, client);
      const lookup = createDeferred<{ session: null }>();
      const sessions = pane.context.sessions;
      const lookupRequest = vi.spyOn(sessions, "describe").mockReturnValueOnce(lookup.promise);
      try {
        const state = startPane(pane);
        const messages = [nativeHistoryMessage(1, "saved message")];
        state.chatMessage = "unsent draft";
        cacheChatSessionSnapshot(memory, state, state, {
          messages,
          sessionId,
          pagination: { hasMore: false },
        });
        const early = scenario !== "newer grant" ? sessions.refresh({ agentId: "main" }) : null;
        if (early) {
          await started.promise;
        }
        pane.presented = true;
        const observation = observe(pane);
        expect(lookupRequest).toHaveBeenCalledWith({ key }, { client });
        const refresh = early ?? sessions.refresh({ agentId: "main" });
        listing.resolve(sessionsResult([row]));
        await refresh;
        expect(observation.row?.sessionId).toBe(sessionId);
        expect(state.chatMessages).toEqual(messages);
        const denied = scenario !== "temporary failure";
        const error = denied
          ? new GatewayRequestError({ code: "FORBIDDEN", message: "No access" })
          : new Error("Temporary connection failure");
        lookup.reject(error);
        await expect(lookup.promise).rejects.toBe(error);
        const withdrawn = scenario === "older roster";
        expect(state.chatMessages).toEqual(withdrawn ? [] : messages);
        expect(observation.row?.sessionId).toBe(withdrawn ? undefined : sessionId);
        expect(sessions.presentation.result?.sessions.map((entry) => entry.sessionId)).toEqual(
          withdrawn ? [] : [sessionId],
        );
        expect(state.chatMessage).toBe("unsent draft");
      } finally {
        listing.resolve(sessionsResult([]));
        lookup.resolve({ session: null });
        pane.disconnectedCallback();
      }
    },
  );

  it.each(
    ["temporary", "forbidden"].flatMap((failure) =>
      ["before-row", "during-read"].map((timing) => ({ failure, timing })),
    ),
  )(
    "retries blocked snapshot hydration after $failure subscription recovery ($timing)",
    async ({ failure, timing }) => {
      const key = "agent:main:mounted-recovery";
      const client = createGatewayBrowserClientFixture({ request: () => new Promise(() => {}) });
      const pane = createMountedPane(key, new Map(), client);
      const store = new SessionSnapshotStore();
      const snapshot = {
        messages: [nativeHistoryMessage(1, "saved message")],
        sessionId: "saved-session",
        deltaCursor: "saved-cursor",
        pagination: { hasMore: false as const },
      };
      const held = createDeferred<typeof snapshot>();
      vi.spyOn(store, "readReady").mockReturnValueOnce(undefined).mockReturnValue(snapshot);
      vi.spyOn(store, "read").mockReturnValue(held.promise);
      pane.sessionSnapshotStore = store;
      try {
        const state = startPane(pane);
        state.chatMessage = "unsent draft";
        const observation = observe(
          pane,
          timing === "during-read" ? snapshot.sessionId : undefined,
        );
        const subscribe = vi.spyOn(state.sessions, "subscribeMessages");
        subscribe.mockRejectedValueOnce(
          failure === "forbidden"
            ? new GatewayRequestError({ code: "FORBIDDEN", message: "No access" })
            : new Error("Temporary connection failure"),
        );
        await expect(syncSelectedSessionMessageSubscription(state)).resolves.toBe(false);
        if (timing === "before-row") {
          observation.captureReconcile()({
            key,
            kind: "direct",
            sessionId: snapshot.sessionId,
            updatedAt: 1,
          });
        }
        const hydration = expectDefined(
          chatHistoryRequests(state).initialSnapshotHydration,
          "held hydration",
        );
        held.resolve(snapshot);
        await hydration.promise;
        expect(state.chatMessages).toEqual([]);
        expect(state.chatHistoryCursor).toBeUndefined();
        const refresh = vi.spyOn(state.sessions, "describe");
        subscribe.mockResolvedValueOnce({ key, agentId: null });
        await expect(syncSelectedSessionMessageSubscription(state)).resolves.toBe(true);
        expect(pane.resourceSessionObservation()).toBe(observation);
        if (failure === "forbidden" && timing === "during-read") {
          expect(state.chatMessages).toEqual([]);
          expect(state.chatHistoryCursor).toBeUndefined();
          expect(observation.row).toBeNull();
          expect(refresh).toHaveBeenCalledWith({ key, agentId: "main" }, { client, refresh: true });
          observation.captureReconcile()({
            key,
            kind: "direct",
            sessionId: snapshot.sessionId,
            updatedAt: 2,
          });
        }
        expect(state.chatMessages).toEqual(snapshot.messages);
        expect(state.chatHistoryCursor?.cursor).toBe(snapshot.deltaCursor);
        expect(state.chatMessage).toBe("unsent draft");
      } finally {
        held.resolve(snapshot);
        pane.disconnectedCallback();
        store.disconnect();
      }
    },
  );

  it("keeps admitted live content and drafts through a retryable subscription failure", async () => {
    vi.useFakeTimers();
    const key = "agent:main:live-retained";
    const pane = createMountedPane(key, new Map());
    try {
      const state = startPane(pane);
      const live = [nativeHistoryMessage(2, "live message")];
      state.chatMessages = live;
      state.chatMessage = "unsent draft";
      observe(pane, "live-session");
      vi.spyOn(state.sessions, "subscribeMessages")
        .mockRejectedValueOnce(
          new GatewayRequestError({ code: "UNAVAILABLE", message: "Temporary", retryable: true }),
        )
        .mockResolvedValueOnce({ key, agentId: null });
      const subscription = syncSelectedSessionMessageSubscription(state);
      await vi.advanceTimersByTimeAsync(0);
      expect(state.chatMessages).toEqual(live);
      expect(state.chatMessage).toBe("unsent draft");
      await vi.advanceTimersByTimeAsync(500);
      await expect(subscription).resolves.toBe(true);
      expect(state.chatMessages).toEqual(live);
      expect(state.chatMessage).toBe("unsent draft");
    } finally {
      pane.disconnectedCallback();
      vi.useRealTimers();
    }
  });

  it.each([
    "blocked",
    "ready",
    "late",
    "denied",
    "replaced",
    "withdrawn",
    "retired",
    "profile",
    "scope",
    "mismatched",
    "switched",
  ])("publishes a saved transcript only for a current matching read (%s)", async (timing) => {
    const client = createGatewayBrowserClientFixture({
      offlineRecoveryScope: "test-recovery-scope",
      recoveryScopeReady: timing !== "scope" && timing !== "mismatched",
    });
    const pane = createMountedPane("agent:main:first-paint", new Map(), client);
    const viewer = { id: "reader", name: "Reader" };
    const gateway = pane.context.gateway.snapshot;
    gateway.selfUser = timing === "profile" ? undefined : viewer;
    if (timing === "mismatched") {
      gateway.hello = {
        ...transcriptOnlyHello,
        auth: { ...transcriptOnlyHello.auth, recoveryScope: "other-scope" },
      };
    }
    if (timing === "blocked") {
      Object.defineProperty(client, "connectSent", { get: () => new Promise(() => {}) });
      pane.context.gateway.snapshot.phase = "connecting";
    }
    const snapshot = {
      messages: [nativeHistoryMessage(1, "cached first paint")],
      sessionId: "saved-session",
      deltaCursor: "saved-cursor",
      pagination: { hasMore: false as const },
    };
    const read = createDeferred<typeof snapshot>();
    const store = new SessionSnapshotStore();
    const readStored = vi.spyOn(store, "read").mockReturnValue(read.promise);
    const delayed = timing === "profile" || timing === "scope" || timing === "mismatched";
    vi.spyOn(store, "readReady").mockReturnValue(
      timing === "ready" || delayed ? snapshot : undefined,
    );
    pane.sessionSnapshotStore = store;
    try {
      const state = startPane(pane);
      expect(state.chatMessages).toEqual([]);
      expect(state.chatHistoryCursor).toBeUndefined();
      if (timing === "blocked") {
        expect(state.connected).toBe(false);
        expect(readStored).not.toHaveBeenCalled();
        return;
      }
      state.selfUser = gateway.selfUser ?? null;
      const observed = observe(pane);
      expect(state.chatMessages).toEqual([]);
      expect(readStored).not.toHaveBeenCalled();
      const reconcile = observed.captureReconcile();
      reconcile(
        timing === "denied"
          ? undefined
          : {
              key: state.sessionKey,
              kind: "direct",
              sessionId: timing === "replaced" ? "new-session" : snapshot.sessionId,
              updatedAt: 1,
            },
      );
      if (delayed) {
        expect(state.chatMessages).toEqual([]);
        expect(state.chatHistoryCursor).toBeUndefined();
        expect(chatHistoryRequests(state).initialSnapshotHydration).toBeUndefined();
        gateway.selfUser = viewer;
        state.selfUser = viewer;
        gateway.hello = transcriptOnlyHello;
        Object.defineProperty(client, "recoveryScopeReady", { value: true });
        pane.synchronizeSessionObservation();
        expect(pane.resourceSessionObservation()).toBe(observed);
      }
      const hydration = chatHistoryRequests(state).initialSnapshotHydration;
      if (timing !== "denied") {
        expect(hydration).toBeDefined();
      }
      if (timing === "withdrawn") {
        observed.captureReconcile()(undefined);
      } else if (timing === "retired") {
        observed.dispose();
      } else if (timing === "switched") {
        gateway.selfUser = { id: "other", name: "Other" };
        state.selfUser = gateway.selfUser;
      }
      read.resolve(snapshot);
      await hydration?.promise;
      const granted = timing === "ready" || timing === "late" || delayed;
      expect(state.chatMessages).toEqual(granted ? snapshot.messages : []);
      expect(state.chatHistoryCursor?.cursor).toBe(granted ? snapshot.deltaCursor : undefined);
      expect(readChatSessionSnapshot(state.chatMessagesBySession, state, state)?.sessionId).toBe(
        granted ? snapshot.sessionId : undefined,
      );
    } finally {
      pane.disconnectedCallback();
      store.disconnect();
    }
  });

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
      observe(pane, snapshot.sessionId);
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
      context.gateway.snapshot.selfUser = null;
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
      const known = context.sessions.observeRow(
        { key: targetSessionKey, agentId: "main" },
        () => {},
      );
      known.captureReconcile()({
        key: targetSessionKey,
        kind: "direct",
        sessionId: "cached-initial-session",
        updatedAt: 1,
      });
      const remounted = mount(cacheMode === "stored");
      expect(observe(remounted).row?.sessionId).toBe("cached-initial-session");
      known.dispose();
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
        createGatewayBrowserClientFixture({ request }),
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
    const client = createGatewayBrowserClientFixture();
    const sharedMessages: ChatMessageCache = new Map();
    const pane = createMountedPane(targetSessionKey, sharedMessages, client);
    const context = pane.context;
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
      observe(pane, "stored-session");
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
