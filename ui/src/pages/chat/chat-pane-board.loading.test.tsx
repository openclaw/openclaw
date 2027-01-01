import { expectDefined } from "@openclaw/normalization-core";
import { IDBFactory } from "fake-indexeddb";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { BoardProvider } from "../../lib/board/provider.ts";
import { createBoardWidget } from "../../lib/board/widget.test-support.ts";
import type { SessionRowObservation } from "../../lib/sessions/index.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createGatewayRequestMock } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { cacheChatBoardSnapshotAfterHydration } from "./chat-board-snapshot.ts";
import {
  commitCurrentChatHistorySnapshot,
  type ChatHistoryResult,
} from "./chat-history-snapshot.ts";
import {
  chatHistoryRequests,
  getChatHistoryLoadState,
  retireInitialChatSnapshot,
  setChatHistoryLoad,
} from "./chat-history-state.ts";
import type { ChatBoardPanelSource } from "./chat-pane-panel-source.ts";
import type { ResolvedBoardView } from "./chat-pane-shared.ts";
import { createTestChatPane, mountBoardPanel } from "./chat-pane.test-support.ts";
import { prewarmChatSnapshot } from "./chat-snapshot-prewarm.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import {
  cacheChatSessionSnapshot,
  observeChatCache,
  readChatSessionSnapshot,
  type ChatSessionSnapshot,
} from "./session-message-cache.ts";
import * as snapshotDatabase from "./session-snapshot-database.ts";
import { clearStoredChatSnapshots } from "./session-snapshot-invalidation.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";
/* @vitest-environment jsdom */
import { writeSnapshotFixture } from "./session-snapshot.test-support.ts";
import { openSlot } from "./sidebar-layout.ts";
import "../../components/board/board-view.tsx";

type BoardTestPane = HTMLElement & {
  context: ApplicationContext;
  presented: boolean;
  refreshBoardSubscriptions: () => void;
  boardPresentation: { provider?: BoardProvider };
  state: ChatPageHost;
  sessionSnapshotStore?: SessionSnapshotStore;
  synchronizeSessionObservation: () => void;
  resourceSessionObservation: () => SessionRowObservation | null;
  resolveBoardProvider: () => BoardProvider;
  resolveBoardView: () => ResolvedBoardView;
  boardPanelSource: (
    board: ResolvedBoardView,
    layout: ChatPageHost["sidebarLayout"],
  ) => ChatBoardPanelSource | null;
  releaseBoardProviderLease: () => void;
};

type BoardSnapshot = BoardProvider["snapshot$"]["value"];
type Cleanup = { before?: () => void; after?: () => Promise<void> };
const transcript = {
  messages: [{ role: "assistant", content: "Retained conversation" }],
  sessionId: "retained-session",
  pagination: { hasMore: false },
} satisfies ChatSessionSnapshot;

function createGatewayBoardPane(sessionKey: string) {
  const snapshot: BoardSnapshot = { sessionKey, revision: 1, tabs: [], widgets: [] };
  const request = createGatewayRequestMock(async () => snapshot);
  const client = {
    request,
    addEventListener: vi.fn(() => vi.fn()),
  } as unknown as GatewayBrowserClient;
  const { pane: base } = createTestChatPane({ client });
  const pane = base as unknown as BoardTestPane;
  pane.state.sessionKey = sessionKey;
  Reflect.set(pane, "boardProviderLifecycleConnected", true);
  pane.context.gateway.snapshot.hello = gatewayHelloForMethods(["board.get"]);
  const container = document.body.appendChild(document.createElement("div"));
  const mounted = mountBoardPanel(
    pane,
    openSlot({ columns: [] }, "dashboard"),
    container,
    pane.context,
  );
  const cleanup: Cleanup = {};
  onTestFinished(async () => {
    cleanup.before?.();
    mounted.unmount();
    container.remove();
    pane.releaseBoardProviderLease();
    await cleanup.after?.();
  });
  return {
    pane,
    request,
    snapshot,
    container,
    cleanup,
    draw: mounted.draw,
  };
}

function admitCache(pane: BoardTestPane, gatewayUrl = pane.context.gateway.connection.gatewayUrl) {
  pane.state.settings = { ...pane.state.settings, gatewayUrl };
  pane.context.gateway.snapshot.selfUser = pane.state.selfUser ?? null;
  Object.assign(pane.state.client!, {
    recoveryScope: "admitted-account",
    recoveryScopeReady: true,
  });
}

async function persistBoard(pane: BoardTestPane, snapshot: unknown, cleanup: Cleanup) {
  admitCache(pane);
  Reflect.set(pane, "sessionKey", pane.state.sessionKey);
  vi.stubGlobal("indexedDB", new IDBFactory());
  const store = new SessionSnapshotStore(pane.state.chatMessagesBySession);
  cleanup.after = async () => {
    store.clearMemory();
    await store.whenIdle();
    await clearStoredChatSnapshots();
    vi.unstubAllGlobals();
  };
  pane.sessionSnapshotStore = store;
  writeSnapshotFixture(
    store,
    resolveChatSnapshotKey(pane.state, { sessionKey: pane.state.sessionKey }),
    {
      ...transcript,
      board: { snapshot, receivedAtMs: Date.now() },
    },
  );
  await store.flush();
  return store;
}

function confirmBoardSession(pane: BoardTestPane) {
  pane.synchronizeSessionObservation();
  const observation = expectDefined(pane.resourceSessionObservation(), "board session observation");
  expect(pane.state.chatMessages).toEqual([]);
  expect(pane.resolveBoardProvider().hasLoadedSnapshot).toBe(false);
  observation.captureReconcile()({
    key: pane.state.sessionKey,
    kind: "direct",
    sessionId: transcript.sessionId,
    updatedAt: 1,
  });
  return expectDefined(chatHistoryRequests(pane.state).initialSnapshotHydration, "board hydration");
}

it.each([false, true])(
  "holds saved rows and board until the session is confirmed (route pending: %s)",
  async (routePending) => {
    const sessionKey = "agent:main:dispatch-cached-board";
    const { pane, request, snapshot, cleanup } = createGatewayBoardPane(sessionKey);
    const dispatch = createDeferred();
    cleanup.before = () => {
      dispatch.resolve();
      vi.useRealTimers();
    };
    request.mockReturnValue(createDeferred<BoardSnapshot>().promise);
    Object.assign(pane.state.client!, {
      initialConnectSent: dispatch.promise,
    });
    pane.context.gateway.snapshot.phase = "connecting";
    pane.state.connected = false;
    Reflect.set(pane, "routeResolutionPending", routePending);
    const store = await persistBoard(pane, snapshot, cleanup);
    const provider = pane.resolveBoardProvider();
    pane.synchronizeSessionObservation();
    const key = resolveChatSnapshotKey(pane.state, { sessionKey });
    expect(await store.read(key)).toMatchObject({ ...transcript, board: { snapshot } });
    vi.useFakeTimers({
      toFake: ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"],
    });
    await vi.runAllTimersAsync();
    expect(pane.state.chatMessages).toEqual([]);
    expect(provider.hasLoadedSnapshot).toBe(false);
    dispatch.resolve();
    pane.context.gateway.snapshot.phase = "connected";
    pane.state.connected = true;
    const reading = vi.spyOn(store, "read");
    const hydration = confirmBoardSession(pane);
    await expectDefined(reading.mock.results[0], "snapshot read").value;
    await vi.advanceTimersByTimeAsync(0);
    expect(pane.state.chatMessages).toEqual(transcript.messages);
    expect(provider.hasLoadedSnapshot).toBe(true);
    await vi.runAllTimersAsync();
    await hydration.promise;
    expect(pane.state.chatMessages).toEqual(transcript.messages);
    expect(provider.hasLoadedSnapshot).toBe(true);
    expect(provider.snapshot$.value).toEqual(snapshot);
  },
);

it.each([
  "matching",
  "replaced",
  "denied",
  "late",
  "forgotten",
  "newer",
  "removed",
  "routed",
  "other hover",
  "flushed hover",
  "cold flush",
  "routed hover",
  "routed pending hover",
])("keeps live history and restores only its authorized saved board (%s)", async (access) => {
  const key = "agent:main:dashboard:live-first";
  const { pane, request, snapshot, cleanup } = createGatewayBoardPane(key);
  request.mockReturnValue(createDeferred<BoardSnapshot>().promise);
  const store = await persistBoard(pane, snapshot, cleanup);
  const state = pane.state;
  if (access === "replaced") {
    cacheChatSessionSnapshot(state.chatMessagesBySession, state, state, {
      ...transcript,
      board: { snapshot, receivedAtMs: 1 },
    });
  }
  const provider = pane.resolveBoardProvider();
  observeChatCache(state.chatMessagesBySession, store);
  const cacheKey = resolveChatSnapshotKey(state, state);
  const cold = access === "cold flush";
  const delayed = access === "routed pending hover" ? createDeferred() : undefined;
  if (delayed) {
    const saved = await snapshotDatabase.readStoredChatSnapshotRecord(cacheKey);
    const read = vi
      .spyOn(snapshotDatabase, "readStoredChatSnapshotRecord")
      .mockReturnValueOnce(delayed.promise.then(() => saved));
    onTestFinished(() => {
      read.mockRestore();
    });
  }
  const routed = access.startsWith("routed") ? prewarmChatSnapshot(cacheKey) : undefined;
  const readFirst = access === "late" || access === "forgotten" || access === "other hover";
  if (cold) {
    pane.context.gateway.snapshot.selfUser = undefined;
    await store.warm(cacheKey + "-other");
  } else if (!readFirst && !routed) {
    await store.warm(cacheKey);
  }
  pane.synchronizeSessionObservation();
  const observation = expectDefined(pane.resourceSessionObservation(), "board session observation");
  const sessionId = access === "replaced" ? "new-session" : transcript.sessionId;
  const live = [{ role: "assistant", content: "Current conversation" }];
  const row = { key, sessionId, kind: "direct" as const, updatedAt: 1 };
  const reading = readFirst ? confirmBoardSession(pane) : undefined;
  const hover = access === "other hover" ? store.warm(cacheKey + "-other") : undefined;
  retireInitialChatSnapshot(state);
  state.currentSessionId = sessionId;
  state.chatMessages = live;
  commitCurrentChatHistorySnapshot(state, "live-cursor");
  if (routed || cold || access === "flushed hover") {
    await store.flush();
    delayed?.resolve();
    await routed;
    if (access === "routed hover" || delayed) {
      await store.warm(cacheKey);
      if (!delayed) {
        await store.flush();
      }
    }
    if (!cold && access !== "routed") {
      await store.warm(cacheKey + "-other");
    }
  }
  if (readFirst) {
    setChatHistoryLoad(state, {
      phase: "committed",
      sessionKey: key,
      sessionId,
      sessionInfo: row,
      requestAgentId: undefined,
      connectionEpoch: state.connectionEpoch,
      client: expectDefined(state.client, "current client"),
      sessions: state.sessions,
    });
  }
  expect(provider.hasLoadedSnapshot).toBe(false);
  const newer = { ...snapshot, revision: 2 };
  if (access === "forgotten") {
    store.forget(cacheKey);
  } else if (access === "newer" || access === "removed") {
    cacheChatBoardSnapshotAfterHydration(
      state,
      state,
      access === "newer" ? newer : null,
      1,
      () => true,
    );
  }
  if (!readFirst) {
    observation.captureReconcile()(access === "denied" ? undefined : row);
    if (cold) {
      expect(provider.hasLoadedSnapshot).toBe(false);
      pane.context.gateway.snapshot.selfUser = state.selfUser ?? null;
      pane.synchronizeSessionObservation();
    }
  }
  await (reading ?? chatHistoryRequests(state).initialSnapshotHydration)?.promise;
  await hover;
  expect(state.chatMessages).toEqual(live);
  expect(state.chatHistoryCursor?.cursor).toBe("live-cursor");
  const expected =
    access === "newer"
      ? newer
      : access === "matching" ||
          access === "late" ||
          cold ||
          routed ||
          access === "other hover" ||
          access === "flushed hover"
        ? snapshot
        : undefined;
  expect(provider.hasLoadedSnapshot).toBe(Boolean(expected));
  if (expected) {
    expect(provider.snapshot$.value).toEqual(expected);
  }
  const cached = readChatSessionSnapshot(state.chatMessagesBySession, state, state);
  if (access === "forgotten") {
    expect(cached).toBeNull();
    return;
  }
  expect(cached?.sessionId).toBe(sessionId);
  expect(cached?.messages).toEqual(live);
  expect(cached?.deltaCursor).toBe("live-cursor");
  expect(cached?.board?.snapshot).toEqual(expected);
  if (access === "removed") {
    expect(cached?.board).toBeNull();
  }
});

it("retires a retained board when the first observed row replaces the transcript", async () => {
  const key = "agent:main:retained-board";
  const { pane, request, snapshot } = createGatewayBoardPane(key);
  pane.state.currentSessionId = "retained";
  const board = Promise.resolve(snapshot);
  request.mockReturnValueOnce(board).mockReturnValue(createDeferred().promise);
  const provider = pane.resolveBoardProvider();
  await board;
  expect(provider.hasLoadedSnapshot).toBe(true);
  pane.synchronizeSessionObservation();
  const observation = expectDefined(pane.resourceSessionObservation(), "current observation");
  observation.captureReconcile()({ key, kind: "direct", sessionId: "replacement", updatedAt: 2 });
  expect(pane.state.currentSessionId).toBeFalsy();
  expect(pane.resolveBoardProvider().hasLoadedSnapshot).toBe(false);
});

it.each(["loaded", "pending", "temporary"])(
  "handles a Dashboard lookup before transcript adoption (%s)",
  async (scenario) => {
    const key = "agent:main:early-board";
    const { pane, request, snapshot, container, draw } = createGatewayBoardPane(key);
    const sessions = pane.context.sessions;
    const lookup = createDeferred<{ session: null }>();
    const first = createDeferred<BoardSnapshot>();
    const fresh = createDeferred<BoardSnapshot>();
    const report = (text: string): BoardSnapshot => ({
      ...snapshot,
      tabs: [{ tabId: "main", title: "Report", position: 0, chatDock: "right" }],
      widgets: [
        createBoardWidget({
          contentKind: "plugin",
          pluginKind: "session:report",
          heightMode: "auto",
          props: { blocks: [{ type: "text", text }] },
        }),
      ],
    });
    pane.context.gateway.snapshot.hello = {
      ...gatewayHelloForMethods(["sessions.describe", "board.get"]),
      controlUiWidgetKinds: [{ pluginId: "session", kind: "session:report", label: "Report" }],
    };
    pane.presented = true;
    const describe = vi.spyOn(sessions, "describe");
    request.mockImplementation((method) =>
      method === "sessions.describe" ? lookup.promise : first.promise,
    );
    pane.synchronizeSessionObservation();
    const observation = expectDefined(pane.resourceSessionObservation(), "active lookup");
    expect(request).toHaveBeenCalledWith("sessions.describe", { key });
    pane.refreshBoardSubscriptions();
    draw();
    const provider = pane.resolveBoardProvider();
    expect(pane.boardPresentation.provider).toBe(provider);
    expect(request).toHaveBeenCalledWith("board.get", expect.objectContaining({ sessionKey: key }));
    request.mockReturnValue(fresh.promise);
    const showReport = async (text: string) => {
      draw();
      await waitForSolid(() =>
        expect(container.querySelector("openclaw-report-widget")?.textContent).toContain(text),
      );
    };
    if (scenario !== "pending") {
      first.resolve(report("Earlier details"));
      await first.promise;
      await showReport("Earlier details");
    }
    const other = sessions.observeRow(
      { key: "agent:main:other-board", agentId: "main" },
      () => {},
      { withdrawOnAbsence: true },
    );
    other.captureReconcile()(undefined);
    expect(other.hasObserved).toBe(true);
    other.dispose();
    expect(pane.resolveBoardProvider()).toBe(provider);
    expect(observation.hasObserved).toBe(false);
    expect(pane.state.currentSessionId).toBeFalsy();
    const temporary = scenario === "temporary";
    const error = temporary
      ? new Error("Offline")
      : new GatewayRequestError({ code: "FORBIDDEN", message: "No access" });
    lookup.reject(error);
    await expect(expectDefined(describe.mock.results[0], "lookup").value).rejects.toBe(error);
    expect(observation.hasObserved).toBe(!temporary);
    if (temporary) {
      expect(pane.resolveBoardProvider()).toBe(provider);
      await showReport("Earlier details");
      return;
    }
    if (scenario === "pending") {
      first.resolve(report("Earlier details"));
      await first.promise;
    }
    draw();
    await container.querySelector("openclaw-board-view")?.updateComplete;
    expect(container.textContent).not.toContain("Earlier details");
    expect(pane.resolveBoardProvider().hasLoadedSnapshot).toBe(false);
    observation.captureReconcile()({ key, kind: "direct", sessionId: "fresh", updatedAt: 2 });
    expect(observation.row?.sessionId).toBe("fresh");
    fresh.resolve(report("Fresh details"));
    await fresh.promise;
    await showReport("Fresh details");
    expect(pane.boardPresentation.provider).toBe(pane.resolveBoardProvider());
  },
);

it.each(["denial", "replacement"])("withdraws the old board and chat on %s", async (change) => {
  const key = "agent:main:withdraw-board";
  const { pane, request, snapshot, cleanup } = createGatewayBoardPane(key);
  const replacement = { key, kind: "direct" as const, sessionId: "new-session", updatedAt: 2 };
  const history = createDeferred<ChatHistoryResult>();
  const board = createDeferred<BoardSnapshot>();
  const reads: Array<string | undefined> = [];
  request.mockImplementation(async (method) => {
    if (method === "sessions.list") {
      return sessionsResult([replacement], 2);
    }
    if (method === "chat.history") {
      reads.push(pane.resourceSessionObservation()?.row?.sessionId);
      return history.promise;
    }
    return board.promise;
  });
  const store = await persistBoard(pane, snapshot, cleanup);
  const state = pane.state;
  await store.warm(resolveChatSnapshotKey(state, state));
  await confirmBoardSession(pane).promise;
  const observation = expectDefined(pane.resourceSessionObservation(), "admitted row");
  expect(state.chatMessages).toEqual(transcript.messages);
  expect(pane.resolveBoardProvider().snapshot$.value).toEqual(snapshot);
  state.chatMessage = "unsent draft";
  const previous = observation.captureReconcile();
  if (change === "replacement") {
    await state.sessions.refresh({ agentId: "main", force: true });
  } else {
    previous(undefined);
  }
  expect(state.chatMessages).toEqual([]);
  expect(state.currentSessionId).toBeFalsy();
  expect(state.chatHistoryCursor).toBeUndefined();
  expect(pane.resolveBoardProvider().snapshot$.value).not.toEqual(snapshot);
  expect(state.chatMessage).toBe("unsent draft");
  if (change === "replacement") {
    expect(reads).toEqual([replacement.sessionId]);
    const load = getChatHistoryLoadState(state);
    assert(load.phase === "in-flight");
    const messages = [{ role: "assistant", content: "Replacement conversation" }];
    history.resolve({ sessionInfo: replacement, sessionId: replacement.sessionId, messages });
    await load.promise;
    previous({ ...replacement, sessionId: transcript.sessionId });
    await chatHistoryRequests(state).initialSnapshotHydration?.promise;
    expect(state.currentSessionId).toBe(replacement.sessionId);
    expect(state.chatMessages).toEqual(messages);
    expect(pane.resolveBoardProvider().snapshot$.value).not.toEqual(snapshot);
    expect(state.chatMessage).toBe("unsent draft");
    return;
  }
  expect(reads).toHaveLength(0);
  observation.captureReconcile()({ ...replacement, sessionId: transcript.sessionId });
  await chatHistoryRequests(state).initialSnapshotHydration?.promise;
  expect(state.chatMessages).toEqual(transcript.messages);
  expect(pane.resolveBoardProvider().snapshot$.value).toEqual(snapshot);
  expect(state.chatMessage).toBe("unsent draft");
});

it.each([false, true])(
  "rechecks a stale warm after another tab saves the current conversation (memory: %s)",
  async (retained) => {
    const { pane, request, snapshot, cleanup } = createGatewayBoardPane(
      "agent:main:replaced-board",
    );
    request.mockReturnValue(createDeferred<BoardSnapshot>().promise);
    const store = await persistBoard(pane, snapshot, cleanup);
    const cacheKey = resolveChatSnapshotKey(pane.state, pane.state);
    const writer = new SessionSnapshotStore();
    writeSnapshotFixture(writer, cacheKey, {
      ...transcript,
      sessionId: "previous-session",
      messages: [{ role: "assistant", content: "Previous conversation" }],
      board: { snapshot: { ...snapshot, revision: 9 }, receivedAtMs: 1 },
    });
    await writer.flush();
    const earlier = expectDefined(await store.warm(cacheKey), "earlier session");
    expect(earlier.sessionId).toBe("previous-session");
    if (retained) {
      cacheChatSessionSnapshot(pane.state.chatMessagesBySession, pane.state, pane.state, earlier);
    }
    writeSnapshotFixture(writer, cacheKey, { ...transcript, board: { snapshot, receivedAtMs: 2 } });
    await writer.flush();
    await confirmBoardSession(pane).promise;
    expect(pane.state.chatMessages).toEqual(transcript.messages);
    expect(pane.resolveBoardProvider().snapshot$.value).toEqual(snapshot);
  },
);

it("hydrates the transcript without mounting an invalid persisted board", async () => {
  const sessionKey = "agent:main:invalid-cached-board";
  const { pane, request, container, draw, cleanup } = createGatewayBoardPane(sessionKey);
  const response = createDeferred<BoardSnapshot>();
  request.mockReturnValue(response.promise);
  await persistBoard(pane, { sessionKey, revision: 1, tabs: [], widgets: [{}] }, cleanup);
  const provider = pane.resolveBoardProvider();
  await confirmBoardSession(pane).promise;
  expect(pane.state.chatMessages).toEqual(transcript.messages);
  expect(provider.hasLoadedSnapshot).toBe(false);
  draw();
  await container.querySelector("openclaw-board-view")?.updateComplete;
  expect(container.querySelector("iframe")).toBeNull();
  expect(container.querySelector("openclaw-panel-loading-skeleton")).not.toBeNull();
});

it("persists a board acquired before pane state exists after transcript hydration", async () => {
  const sessionKey = "agent:main:warm-persistence";
  const { pane, request, snapshot, cleanup } = createGatewayBoardPane(sessionKey);
  const response = createDeferred<typeof snapshot>();
  const hydration = createDeferred();
  cleanup.before = () => hydration.resolve();
  pane.state.settings = { ...pane.state.settings, gatewayUrl: "wss://gateway.example" };
  request.mockReturnValue(response.promise);
  chatHistoryRequests(pane.state).initialSnapshotHydration = {
    sessionKey,
    promise: hydration.promise,
  };
  const state = pane.state;
  Reflect.set(pane, "sessionKey", sessionKey);
  Reflect.set(pane, "state", undefined);
  const provider = pane.resolveBoardProvider();
  Reflect.set(pane, "state", state);
  admitCache(pane, "wss://gateway.example");
  response.resolve(snapshot);
  await vi.waitFor(() => expect(provider.hasLoadedSnapshot).toBe(true));
  expect(
    readChatSessionSnapshot(pane.state.chatMessagesBySession, pane.state, { sessionKey }),
  ).toBeNull();
  cacheChatSessionSnapshot(
    pane.state.chatMessagesBySession,
    pane.state,
    { sessionKey },
    transcript,
  );
  hydration.resolve();
  await hydration.promise;
  await Promise.resolve();
  const cached = readChatSessionSnapshot(pane.state.chatMessagesBySession, pane.state, {
    sessionKey,
  });
  expect(cached?.messages).toEqual(transcript.messages);
  expect(cached?.board?.snapshot).toEqual(snapshot);
});

it("discards a retired lease's deferred cache write after a newer board arrives", async () => {
  const sessionKey = "agent:main:retired-board-cache";
  const { pane, request, snapshot, cleanup } = createGatewayBoardPane(sessionKey);
  const response = createDeferred<BoardSnapshot>();
  const hydration = createDeferred();
  cleanup.before = () => hydration.resolve();
  admitCache(pane, "wss://gateway.example");
  const history = chatHistoryRequests(pane.state);
  history.initialSnapshotHydration = { sessionKey, promise: hydration.promise };
  request.mockReturnValueOnce(response.promise);
  const retired = pane.resolveBoardProvider();
  response.resolve(snapshot);
  await response.promise;
  expect(retired.hasLoadedSnapshot).toBe(true);
  pane.releaseBoardProviderLease();
  history.initialSnapshotHydration = undefined;
  const newer = { ...snapshot, revision: 2 };
  const newerResponse = Promise.resolve(newer);
  request.mockReturnValueOnce(newerResponse);
  pane.resolveBoardProvider();
  await newerResponse;
  const readBoard = () =>
    readChatSessionSnapshot(pane.state.chatMessagesBySession, pane.state, { sessionKey })?.board
      ?.snapshot;
  expect(readBoard()).toEqual(newer);
  hydration.resolve();
  await hydration.promise;
  expect(readBoard()).toEqual(newer);
});

it("shows a board skeleton until the snapshot arrives", async () => {
  const sessionKey = "agent:main:pending-board";
  const { pane, request, snapshot, container, draw } = createGatewayBoardPane(sessionKey);
  const response = createDeferred<BoardSnapshot>();
  request.mockReturnValueOnce(response.promise);
  const provider = pane.resolveBoardProvider();
  draw();
  await waitForSolid(() => expect(container.querySelector("openclaw-board-view")).not.toBeNull());
  const view = container.querySelector("openclaw-board-view")!;
  await view.updateComplete;
  const skeleton = container.querySelector("openclaw-panel-loading-skeleton");
  expect(skeleton?.getAttribute("data-panel-skeleton")).toBe("board");
  expect(skeleton?.getAttribute("role")).toBe("status");
  expect(container.textContent?.trim()).toBe("");
  response.resolve(snapshot);
  await vi.waitFor(() => expect(provider.hasLoadedSnapshot).toBe(true));
  draw();
  await view.updateComplete;
  await view.updateComplete;
  expect(container.querySelector("openclaw-panel-loading-skeleton")).toBeNull();
  expect(container.querySelector("openclaw-board-view")).toBe(view);
});

it("replaces the skeleton with a styled alert when the snapshot fails to load", async () => {
  const { pane, request, container, draw } = createGatewayBoardPane("agent:main:failing-board");
  request.mockRejectedValueOnce(new Error("gateway offline"));
  const provider = pane.resolveBoardProvider();
  await vi.waitFor(() => expect(provider.loadError$.value).toBeTruthy());
  draw();
  const alert = container.querySelector('[role="alert"]');
  expect(container.querySelector("openclaw-panel-loading-skeleton")).toBeNull();
  expect(alert?.classList.contains("board-session-surface__state--error")).toBe(true);
  expect(alert?.textContent).toContain("gateway offline");
});
