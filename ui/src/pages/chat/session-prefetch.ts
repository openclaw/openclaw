import { onCleanup } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { isMobileNavLayout } from "../../app/mobile-nav-layout.ts";
import {
  loadStoredSidebarSessionsShowCron,
  loadStoredSidebarSessionsShowSystem,
} from "../../components/app-sidebar-session-types.ts";
import type { AgentCapability } from "../../lib/agents/index.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { filterVisibleSessionRows } from "../../lib/sessions/navigation.ts";
import type { SessionCapability } from "../../lib/sessions/session-capability.ts";
import {
  CHAT_PANE_LIFECYCLE_CHANGED_EVENT,
  CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT,
} from "./chat-history-events.ts";
import { chatPanesWithin } from "./chat-pane-elements.ts";
import { sessionActivityAt } from "./chat-transcript-metadata.ts";
import { getSessionCacheValue, MAX_CACHED_CHAT_SESSIONS } from "./session-cache.ts";
import type { ChatMessageCache } from "./session-message-cache.ts";
import { isPersistableChatSnapshotKey } from "./session-snapshot-database.ts";
import { subscribeSnapshotInvalidation } from "./session-snapshot-invalidation-events.ts";
import { resolveChatSnapshotKey, resolveChatSnapshotSessionKey } from "./session-snapshot-key.ts";
import type { SessionSnapshotStore } from "./session-snapshot-store.ts";

const SESSION_WARM_INTENT_DELAY_MS = 75;
const SESSION_REFRESH_DELAY_MS = 1_000;
const CONSTRAINED_REFRESH_SESSIONS = 5;

type ChatSnapshotKeyHost = Parameters<typeof resolveChatSnapshotKey>[0];

type SessionPrefetchContext = {
  readonly gateway: {
    readonly connection?: { gatewayUrl: string };
    readonly snapshot: Pick<ApplicationGatewaySnapshot, "assistantAgentId" | "hello"> &
      Partial<Pick<ApplicationGatewaySnapshot, "client">>;
    subscribe: (listener: () => void) => () => void;
  };
  readonly agents: { readonly state: Pick<AgentCapability["state"], "agentsList"> };
  readonly sessions: Pick<
    SessionCapability,
    "captureConnectionScope" | "isConnectionScopeCurrent"
  > & {
    readonly state: { readonly result: { readonly sessions: readonly GatewaySessionRow[] } | null };
    subscribe: (listener: () => void) => () => void;
  };
};

type SessionPrefetchSnapshot = {
  client: GatewayBrowserClient | null;
  isCurrent: () => boolean;
  openSessionKeys: readonly string[];
  presentedTranscriptsReady: boolean;
  rows: readonly GatewaySessionRow[] | null;
  snapshotHost: ChatSnapshotKeyHost;
};

type SessionPrefetchCandidate = {
  row: GatewaySessionRow;
  snapshotKey: string;
  activityAt: number;
};

type SessionPrefetchCycle = {
  controller: AbortController;
  snapshot: SessionPrefetchSnapshot;
  candidate?: SessionPrefetchCandidate;
};

function refreshLimit(): number {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
  return connection?.saveData || isMobileNavLayout()
    ? CONSTRAINED_REFRESH_SESSIONS
    : MAX_CACHED_CHAT_SESSIONS;
}

function sidebarRows(rows: readonly GatewaySessionRow[]): GatewaySessionRow[] {
  return filterVisibleSessionRows(rows, {
    agentId: "",
    defaultAgentId: "",
    showCron: loadStoredSidebarSessionsShowCron(),
    showSystem: loadStoredSidebarSessionsShowSystem(),
  }).filter((row) => !row.incognito);
}

class SessionPrefetcher {
  private connected = false;
  private snapshot: SessionPrefetchSnapshot | null = null;
  private readonly settledActivity = new Map<string, number>();
  private delayTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private running: SessionPrefetchCycle | null = null;
  private stopVisibility: (() => void) | undefined;
  private stopInvalidation: (() => void) | undefined;

  constructor(
    private readonly cache: ChatMessageCache,
    private readonly snapshotStore: SessionSnapshotStore,
  ) {}

  connect(): void {
    if (this.connected) {
      return;
    }
    this.connected = true;
    this.stopVisibility = listen(document, "visibilitychange", this.handleVisibilityChange);
    this.stopInvalidation = subscribeSnapshotInvalidation(({ sessionKey, scopePrefix }) => {
      const cycle = this.running;
      const key = cycle?.candidate?.snapshotKey;
      if (
        cycle &&
        key &&
        (sessionKey ? key === sessionKey : !scopePrefix || key.startsWith(scopePrefix))
      ) {
        cycle.controller.abort();
      }
    });
    this.schedule();
  }

  disconnect(): void {
    this.connected = false;
    this.retireCycle();
    this.snapshot = null;
    this.stopVisibility?.();
    this.stopVisibility = undefined;
    this.stopInvalidation?.();
    this.stopInvalidation = undefined;
    this.cancelScheduledWork();
    this.settledActivity.clear();
  }

  update(snapshot: SessionPrefetchSnapshot): void {
    const previous = this.snapshot;
    this.snapshot = snapshot;
    const running = this.running;
    if (
      running &&
      (!snapshot.presentedTranscriptsReady || !this.isCurrent(running.snapshot, running.candidate))
    ) {
      this.retireCycle();
    }
    if (previous?.client !== snapshot.client) {
      this.settledActivity.clear();
    }
    if (
      !previous ||
      previous.client !== snapshot.client ||
      previous.rows !== snapshot.rows ||
      previous.presentedTranscriptsReady !== snapshot.presentedTranscriptsReady ||
      previous.openSessionKeys.length !== snapshot.openSessionKeys.length ||
      previous.openSessionKeys.some((key, index) => key !== snapshot.openSessionKeys[index])
    ) {
      this.schedule();
    }
  }

  private readonly handleVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      this.schedule();
    } else {
      this.retireCycle();
      this.cancelScheduledWork();
    }
  };

  private retireCycle(): void {
    const cycle = this.running;
    cycle?.controller.abort();
    if (cycle?.candidate) {
      this.settledActivity.delete(cycle.candidate.snapshotKey);
    }
  }

  private schedule(): void {
    if (!this.connected || !this.snapshot?.presentedTranscriptsReady) {
      this.cancelScheduledWork();
      return;
    }
    if (this.running || this.delayTimer !== null) {
      return;
    }
    this.delayTimer = globalThis.setTimeout(() => {
      this.delayTimer = null;
      void this.runCycle();
    }, SESSION_REFRESH_DELAY_MS);
  }

  private async runCycle(): Promise<void> {
    const snapshot = this.snapshot;
    if (!snapshot || this.running || !this.isCurrent(snapshot)) {
      return;
    }
    const cycle: SessionPrefetchCycle = { controller: new AbortController(), snapshot };
    this.running = cycle;
    let requested = false;
    try {
      requested = await this.refreshNextSession(cycle);
    } catch (error) {
      console.debug("[chat-session-prefetch] cycle failed", error);
    } finally {
      this.running = null;
      if (requested || this.snapshot !== snapshot) {
        this.schedule();
      }
    }
  }

  private async refreshNextSession(cycle: SessionPrefetchCycle): Promise<boolean> {
    const { snapshot } = cycle;
    const { client } = snapshot;
    const candidates = this.selectCandidates(snapshot);
    if (!client || candidates.length === 0) {
      return false;
    }
    const [, { refreshSessionHistory }] = await Promise.all([
      this.snapshotStore.loadSavedAtIndex(),
      import("./session-prefetch-history.ts"),
    ]);
    for (const sessionKey of snapshot.openSessionKeys) {
      const snapshotKey = resolveChatSnapshotKey(snapshot.snapshotHost, { sessionKey });
      const presented = getSessionCacheValue(this.cache, snapshotKey);
      if (presented && this.cache.size === MAX_CACHED_CHAT_SESSIONS) {
        this.snapshotStore.write(snapshotKey, presented.snapshot, presented.weight);
      }
    }
    for (const candidate of candidates) {
      if (cycle.controller.signal.aborted || !this.isCurrent(snapshot, candidate)) {
        return false;
      }
      cycle.candidate = candidate;
      this.settledActivity.set(candidate.snapshotKey, candidate.activityAt);
      const requested = await refreshSessionHistory({
        client,
        sessionKey: resolveChatSnapshotSessionKey(snapshot.snapshotHost, {
          sessionKey: candidate.row.key,
          agentId: candidate.row.agentId,
        }),
        snapshotKey: candidate.snapshotKey,
        activityAt: candidate.activityAt,
        cache: this.cache,
        snapshotHost: snapshot.snapshotHost,
        store: this.snapshotStore,
        owner: this,
        signal: cycle.controller.signal,
        isTargetCurrent: () => this.isCurrent(snapshot, candidate),
      });
      if (requested) {
        return true;
      }
    }
    return false;
  }

  private selectCandidates(snapshot: SessionPrefetchSnapshot): SessionPrefetchCandidate[] {
    const openKeys = new Set(
      snapshot.openSessionKeys.map((sessionKey) =>
        resolveChatSnapshotKey(snapshot.snapshotHost, { sessionKey }),
      ),
    );
    const recent = sidebarRows(snapshot.rows ?? [])
      .map((row) => ({
        row,
        snapshotKey: resolveChatSnapshotKey(snapshot.snapshotHost, {
          sessionKey: row.key,
          agentId: row.agentId,
        }),
        activityAt: sessionActivityAt(row),
      }))
      .filter(
        ({ snapshotKey }) =>
          !openKeys.has(snapshotKey) && isPersistableChatSnapshotKey(snapshotKey),
      )
      .toSorted((left, right) => right.activityAt - left.activityAt)
      .slice(0, Math.max(0, refreshLimit() - openKeys.size));
    const recentKeys = new Set(recent.map(({ snapshotKey }) => snapshotKey));
    for (const snapshotKey of this.settledActivity.keys()) {
      if (!recentKeys.has(snapshotKey)) {
        this.settledActivity.delete(snapshotKey);
      }
    }
    return recent.filter(
      ({ row, snapshotKey, activityAt }) =>
        !row.hasActiveRun && (this.settledActivity.get(snapshotKey) ?? -1) < activityAt,
    );
  }

  private isCurrent(
    snapshot: SessionPrefetchSnapshot,
    candidate?: SessionPrefetchCandidate,
  ): boolean {
    const current = this.snapshot;
    if (
      !this.connected ||
      document.visibilityState === "hidden" ||
      !snapshot.isCurrent() ||
      !current ||
      current.client !== snapshot.client
    ) {
      return false;
    }
    if (!candidate) {
      return true;
    }
    const row = current.rows?.find(({ key }) => key === candidate.row.key);
    return (
      !this.isOpen(candidate.snapshotKey) &&
      row?.sessionId === candidate.row.sessionId &&
      !row?.hasActiveRun &&
      sidebarRows(row ? [row] : []).length === 1
    );
  }

  private isOpen(snapshotKey: string): boolean {
    const snapshot = this.snapshot;
    return Boolean(
      snapshot?.openSessionKeys.some(
        (sessionKey) =>
          resolveChatSnapshotKey(snapshot.snapshotHost, { sessionKey }) === snapshotKey,
      ),
    );
  }

  private cancelScheduledWork(): void {
    if (this.delayTimer !== null) {
      globalThis.clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
  }
}

function snapshotHostFor(source: SessionPrefetchContext): ChatSnapshotKeyHost {
  return {
    settings: source.gateway.connection,
    client: source.gateway.snapshot.client,
    assistantAgentId: source.gateway.snapshot.assistantAgentId,
    agentsList: source.agents.state.agentsList,
    hello: source.gateway.snapshot.hello,
  };
}

export function createSessionPrefetch(
  host: HTMLElement,
  cache: ChatMessageCache,
  snapshotStore: SessionSnapshotStore,
  readContext: () => SessionPrefetchContext | undefined,
  isPagePresented: () => boolean,
): {
  sync: () => void;
  warm: (sessionKey: string, agentId?: string) => Promise<unknown> | undefined;
} {
  const prefetcher = new SessionPrefetcher(cache, snapshotStore);
  let context: SessionPrefetchContext | undefined;
  let subscriptions: Array<() => void> = [];
  let intentSessionKey: string | null = null;
  let intentWarmTimer: ReturnType<typeof setTimeout> | undefined;
  let paneRoot: Element;
  let paneListeners: AbortController | undefined;

  function warm(sessionKey: string, agentId?: string): Promise<unknown> | undefined {
    const source = context ?? readContext();
    if (!source) {
      return undefined;
    }
    const snapshotKey = resolveChatSnapshotKey(snapshotHostFor(source), {
      sessionKey,
      agentId:
        agentId ??
        source.sessions.state.result?.sessions.find((row) => row.key === sessionKey)?.agentId,
    });
    return getSessionCacheValue(cache, snapshotKey) ? undefined : snapshotStore.warm(snapshotKey);
  }

  function clearSubscriptions(): void {
    for (const unsubscribe of subscriptions) {
      unsubscribe();
    }
    subscriptions = [];
    context = undefined;
  }

  function syncSnapshot(): void {
    const next = readContext();
    if (next !== context) {
      clearSubscriptions();
      context = next;
      if (context) {
        subscriptions = [
          context.gateway.subscribe(syncSnapshot),
          context.sessions.subscribe(syncSnapshot),
        ];
      }
    }
    if (!context) {
      prefetcher.disconnect();
      return;
    }
    const source = context;
    const panes = chatPanesWithin(paneRoot).filter(
      (pane) => pane.closest("openclaw-app-shell") === paneRoot.closest("openclaw-app-shell"),
    );
    const sessions = source.sessions;
    const connection = sessions.captureConnectionScope();
    prefetcher.update({
      client: connection?.client ?? null,
      isCurrent: () =>
        context === source &&
        source.sessions === sessions &&
        connection !== null &&
        sessions.isConnectionScopeCurrent(connection),
      openSessionKeys: panes.flatMap((pane) => (pane.sessionKey ? [pane.sessionKey] : [])),
      presentedTranscriptsReady:
        isPagePresented() &&
        !panes.some((pane) => pane.presented !== false && pane.transcriptLoading === true),
      rows: source.sessions.state.result?.sessions ?? null,
      snapshotHost: snapshotHostFor(source),
    });
    prefetcher.connect();
  }

  function handleNavigationIntent(event: Event): void {
    const path = event.composedPath();
    const row = path.find(
      (target): target is HTMLElement =>
        target instanceof HTMLElement && target.hasAttribute("data-session-key"),
    );
    if (row && row.closest("openclaw-app-shell") !== paneRoot.closest("openclaw-app-shell")) {
      return;
    }
    const sidebarAction =
      row?.classList.contains("sidebar-recent-session") &&
      !path.some((target) => target instanceof HTMLAnchorElement && target.parentElement === row);
    const sessionKey = sidebarAction ? null : (row?.dataset.sessionKey ?? null);
    if (sessionKey !== intentSessionKey) {
      intentSessionKey = sessionKey;
      clearTimeout(intentWarmTimer);
      intentWarmTimer = sessionKey
        ? setTimeout(() => void warm(sessionKey), SESSION_WARM_INTENT_DELAY_MS)
        : undefined;
    }
  }

  function sync(): void {
    const root = host.closest("openclaw-app-shell") ?? host;
    if (root !== paneRoot) {
      paneListeners?.abort();
      paneRoot = root;
      paneListeners = new AbortController();
      const options = { signal: paneListeners.signal };
      listen(paneRoot, CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT, syncSnapshot, options);
      listen(paneRoot, CHAT_PANE_LIFECYCLE_CHANGED_EVENT, syncSnapshot, options);
      listen(paneRoot, "pointerover", handleNavigationIntent, options);
      listen(paneRoot, "focusin", handleNavigationIntent, options);
    }
    syncSnapshot();
  }

  onCleanup(() => {
    clearTimeout(intentWarmTimer);
    paneListeners?.abort();
    clearSubscriptions();
    prefetcher.disconnect();
  });
  sync();
  prefetcher.connect();
  return { sync, warm };
}
