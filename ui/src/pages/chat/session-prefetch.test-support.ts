import { IDBFactory } from "fake-indexeddb";
import { createRoot } from "solid-js";
import { vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { createGatewayConnectionLifecycle } from "../../lib/gateway-connection-lifecycle.ts";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { registerChatPane } from "./chat-pane-elements.ts";
import { sessionActivityAt } from "./chat-transcript-metadata.ts";
import { observeChatCache, type ChatMessageCache } from "./session-message-cache.ts";
import { createSessionPrefetch } from "./session-prefetch.ts";
import { clearStoredChatSnapshots } from "./session-snapshot-invalidation.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";

export const PREFETCH_TEST_NOW = 1_000_000;
export const prefetchSnapshotHost = {
  settings: { gatewayUrl: "ws://test.invalid" },
  client: { recoveryScope: "test-recovery-scope", recoveryScopeReady: true },
  assistantAgentId: "main",
  agentsList: null,
  hello: null,
};

export type SessionPrefetchUpdate = {
  client: GatewayBrowserClient | null;
  openSessionKeys: readonly string[];
  loadingSessionKeys?: readonly string[];
  hiddenConversationSessionKeys?: readonly string[];
  pagePresented?: boolean;
  neverOpenedSessionKeys?: readonly string[];
  rows: readonly GatewaySessionRow[] | null;
};

export const prefetchState = (
  request: GatewayRequestHandler,
  rows: SessionPrefetchUpdate["rows"],
  overrides: Partial<SessionPrefetchUpdate> = {},
): SessionPrefetchUpdate => ({
  client: createTestGatewayClient(request),
  openSessionKeys: ["agent:main:foreground"],
  rows,
  ...overrides,
});

export function prefetchHistoryRequest(onRequest?: () => void) {
  return vi.fn(async (_method: string, params: unknown) => {
    onRequest?.();
    return prefetchHistoryResult(prefetchSessionKeyFromCall([_method, params]));
  });
}

export async function advanceSessionPrefetch(milliseconds = 1_000) {
  await vi.advanceTimersByTimeAsync(milliseconds);
  await settleSessionPrefetch();
  await vi.dynamicImportSettled();
  await settleSessionPrefetch();
}

export const prefetchSessionRow = (
  key: string,
  activityAt: number | undefined,
  updatedAt = activityAt ?? 0,
): GatewaySessionRow => ({
  key,
  kind: "direct",
  updatedAt,
  ...(activityAt === undefined ? {} : { lastActivityAt: activityAt }),
});

export const prefetchHistoryResult = (sessionKey: string) => ({
  completeSnapshot: true,
  messages: [{ role: "assistant", content: sessionKey }],
  sessionId: `id:${sessionKey}`,
});

export const prefetchSessionKeyFromCall = (call: unknown[]): string =>
  (call[1] as { sessionKey: string }).sessionKey;

export async function settleSessionPrefetch(): Promise<void> {
  for (let index = 0; index < 60; index += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    await Promise.resolve();
  }
}

export function createSessionPrefetchFixture() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(PREFETCH_TEST_NOW);
  vi.stubGlobal("indexedDB", new IDBFactory());
  let visibility: DocumentVisibilityState = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) =>
    window.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 50 }), 0),
  );
  vi.stubGlobal("cancelIdleCallback", (handle: number) => window.clearTimeout(handle));
  const cache: ChatMessageCache = new Map();
  const store = new SessionSnapshotStore(cache);
  store.connect();
  observeChatCache(cache, store);
  let current: SessionPrefetchUpdate = {
    client: null,
    openSessionKeys: [],
    rows: null,
  };
  const seenRows = new Set<string>();
  function seedOpened({ key, ...activity }: GatewaySessionRow): void {
    const snapshotKey = resolveChatSnapshotKey(prefetchSnapshotHost, { sessionKey: key });
    if (seenRows.has(key) || store.readSavedAt(snapshotKey) !== null) {
      return;
    }
    seenRows.add(key);
    const now = Date.now();
    vi.setSystemTime(sessionActivityAt(activity));
    store.markOpened(snapshotKey);
    vi.setSystemTime(now);
  }
  const connection = createGatewayConnectionLifecycle({ client: null, phase: "stopped" });
  const context = {
    agents: { state: { agentsList: null } },
    gateway: {
      connection: { gatewayUrl: "ws://test.invalid" },
      get snapshot() {
        return { assistantAgentId: "main", hello: null, client: current.client };
      },
      subscribe: () => () => undefined,
    },
    sessions: {
      captureConnectionScope: connection.capture,
      isConnectionScopeCurrent: connection.isCurrent,
      subscribe: () => () => undefined,
      get state() {
        return { result: current.rows ? { sessions: current.rows } : null };
      },
    },
  };
  const host = document.createElement("div");
  const shell = document.createElement("openclaw-app-shell");
  shell.append(host);
  document.body.append(shell);
  let unregisterPanes: (() => void)[] = [];
  let syncPrefetch: () => void;
  let unmountPrefetch: () => void;
  function mountPrefetch(): void {
    unmountPrefetch = createRoot((dispose) => {
      syncPrefetch = createSessionPrefetch(
        host,
        cache,
        store,
        () => context,
        () => current.pagePresented !== false,
      ).sync;
      return dispose;
    });
  }
  mountPrefetch();

  function updatePrefetch(update: SessionPrefetchUpdate): void {
    current = update;
    update.rows
      ?.filter(({ key }) => !update.neverOpenedSessionKeys?.includes(key))
      .forEach(seedOpened);
    connection.transition({
      client: update.client,
      phase: update.client ? "connected" : "stopped",
    });
    unregisterPanes.forEach((unregister) => unregister());
    const panes = update.openSessionKeys.map((sessionKey) =>
      Object.assign(document.createElement("openclaw-chat-pane"), {
        sessionKey,
        conversationPresented: update.hiddenConversationSessionKeys?.includes(sessionKey) !== true,
        transcriptLoading: update.loadingSessionKeys?.includes(sessionKey) === true,
      }),
    );
    unregisterPanes = panes.map(registerChatPane);
    host.replaceChildren(...panes);
    syncPrefetch();
  }

  return {
    cache,
    mountPrefetch,
    unmountPrefetch: () => unmountPrefetch(),
    store,
    host,
    shell,
    updatePrefetch,
    setVisibility: (value: DocumentVisibilityState) => {
      visibility = value;
    },
    dispose: async () => {
      unmountPrefetch();
      unregisterPanes.forEach((unregister) => unregister());
      shell.remove();
      await store.flush();
      store.disconnect();
      await store.whenIdle();
      await clearStoredChatSnapshots();
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    },
  };
}
