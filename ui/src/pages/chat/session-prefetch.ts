import { onCleanup } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import type { AgentCapability } from "../../lib/agents/index.ts";
import { listen } from "../../lib/reactive/listener.ts";
import type { SessionCapability } from "../../lib/sessions/session-capability.ts";
import {
  CHAT_PANE_LIFECYCLE_CHANGED_EVENT,
  CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT,
} from "./chat-history-events.ts";
import { chatPanesWithin } from "./chat-pane-elements.ts";
import { getSessionCacheValue, MAX_CACHED_CHAT_SESSIONS } from "./session-cache.ts";
import type { ChatMessageCache } from "./session-message-cache.ts";
import type { PrefetchedChatHistory } from "./session-prefetch-history.ts";
import { subscribeSnapshotInvalidation } from "./session-snapshot-invalidation-events.ts";
import { resolveChatSnapshotKey, resolveChatSnapshotSessionKey } from "./session-snapshot-key.ts";
import type { SessionSnapshotStore } from "./session-snapshot-store.ts";

const SESSION_PREFETCH_INTENT_DELAY_MS = 75;
const SESSION_PREFETCH_COOLDOWN_MS = 30_000;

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
    "captureConnectionScope" | "isConnectionScopeCurrent" | "canonicalListRevision"
  > & {
    readonly state: { readonly result: { readonly sessions: readonly GatewaySessionRow[] } | null };
    subscribe: (listener: () => void) => () => void;
  };
};

type SessionPrefetchSnapshot = {
  client: GatewayBrowserClient | null;
  isCurrent: () => boolean;
  listRevision: number;
  openSessionKeys: readonly string[];
  intentSessionKey: string | null;
  presentedTranscriptsReady: boolean;
  rows: readonly GatewaySessionRow[] | null;
  snapshotHost: ChatSnapshotKeyHost;
  adoptOpened: (snapshotKey: string, history: PrefetchedChatHistory, cursor?: string) => void;
};

type SessionPrefetchCandidate = {
  sessionKey: string;
  snapshotKey: string;
  canonicalSessionKey: string;
  sessionId: GatewaySessionRow["sessionId"];
};

type SessionPrefetchCycle = {
  controller: AbortController;
  snapshot: SessionPrefetchSnapshot;
  candidate?: SessionPrefetchCandidate;
};

function mayPrefetchHistory(
  snapshot: SessionPrefetchSnapshot | null,
  sessionKey?: string,
): boolean {
  return (
    snapshot?.presentedTranscriptsReady === true &&
    Boolean(snapshot.intentSessionKey && (!sessionKey || snapshot.intentSessionKey === sessionKey))
  );
}

class SessionPrefetcher {
  private connected = false;
  private snapshot: SessionPrefetchSnapshot | null = null;
  private readonly lastAttemptAt = new Map<string, number>();
  private delayTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private delayDeadline: number | null = null;
  private running: SessionPrefetchCycle | null = null;
  private rescheduleDelayMs: number | null = null;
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
        this.retireCycle();
      }
    });
    this.schedule();
  }

  disconnect(): void {
    this.connected = false;
    this.retireCycle();
    this.snapshot = null;
    this.rescheduleDelayMs = null;
    this.stopVisibility?.();
    this.stopVisibility = undefined;
    this.stopInvalidation?.();
    this.stopInvalidation = undefined;
    this.cancelScheduledWork();
    this.lastAttemptAt.clear();
  }

  update(snapshot: SessionPrefetchSnapshot): void {
    const previous = this.snapshot;
    this.snapshot = snapshot;
    const running = this.running;
    // Opening the intended chat keeps its reader, because the pane paints that reply while it
    // subscribes. The reader gives way once another chat may preload.
    const opened = running?.candidate && this.isOpen(running.candidate.snapshotKey);
    const intended = mayPrefetchHistory(snapshot, running?.snapshot.intentSessionKey ?? undefined);
    if (
      running &&
      (!this.isCurrent(running.snapshot, running.candidate) ||
        (!intended && (!opened || mayPrefetchHistory(snapshot))))
    ) {
      this.retireCycle();
    }
    if (previous?.client !== snapshot.client) {
      this.lastAttemptAt.clear();
    }
    if (
      !previous ||
      previous.client !== snapshot.client ||
      previous.listRevision !== snapshot.listRevision ||
      previous.intentSessionKey !== snapshot.intentSessionKey ||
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
      this.rescheduleDelayMs = null;
    }
  };

  private retireCycle(): void {
    const cycle = this.running;
    cycle?.controller.abort();
    if (cycle?.candidate) {
      this.lastAttemptAt.delete(cycle.candidate.snapshotKey);
    }
  }

  private schedule(delayMs = SESSION_PREFETCH_INTENT_DELAY_MS): void {
    if (!this.connected || !mayPrefetchHistory(this.snapshot)) {
      this.cancelScheduledWork();
      this.rescheduleDelayMs = null;
      return;
    }
    if (this.running) {
      this.rescheduleDelayMs =
        this.rescheduleDelayMs === null ? delayMs : Math.min(this.rescheduleDelayMs, delayMs);
      return;
    }
    const deadline = Date.now() + delayMs;
    if (this.delayDeadline !== null && this.delayDeadline <= deadline) {
      return;
    }
    this.cancelScheduledWork();
    this.delayDeadline = deadline;
    this.delayTimer = globalThis.setTimeout(() => {
      this.delayTimer = null;
      this.delayDeadline = null;
      void this.runCycle();
    }, delayMs);
  }

  private async runCycle(): Promise<void> {
    if (
      !this.connected ||
      !this.snapshot ||
      this.running ||
      document.visibilityState === "hidden"
    ) {
      return;
    }
    const cycle = { controller: new AbortController(), snapshot: this.snapshot };
    this.running = cycle;
    try {
      await this.prefetchIntendedSession(cycle);
    } catch (error) {
      if (!cycle.controller.signal.aborted) {
        console.debug("[chat-session-prefetch] cycle failed", error);
      }
    } finally {
      this.running = null;
      if (this.rescheduleDelayMs !== null) {
        const delayMs = this.rescheduleDelayMs;
        this.rescheduleDelayMs = null;
        this.schedule(delayMs);
      }
    }
  }

  private async prefetchIntendedSession(cycle: SessionPrefetchCycle): Promise<void> {
    const snapshot = cycle.snapshot;
    if (
      !snapshot?.client ||
      !snapshot.rows ||
      !mayPrefetchHistory(snapshot) ||
      document.visibilityState === "hidden" ||
      !this.connected
    ) {
      return;
    }
    const { client } = snapshot;
    const [, { prefetchSessionHistory }] = await Promise.all([
      this.snapshotStore.loadSavedAtIndex(),
      import("./session-prefetch-history.ts"),
    ]);
    if (cycle.controller.signal.aborted || !this.isCurrent(snapshot)) {
      return;
    }
    for (const sessionKey of snapshot.openSessionKeys) {
      const snapshotKey = resolveChatSnapshotKey(snapshot.snapshotHost, { sessionKey });
      const presented = getSessionCacheValue(this.cache, snapshotKey);
      if (presented && this.cache.size === MAX_CACHED_CHAT_SESSIONS) {
        this.snapshotStore.write(snapshotKey, presented.snapshot, presented.weight);
      }
    }
    const candidate = this.selectCandidate(snapshot);
    if (candidate) {
      cycle.candidate = candidate;
      await prefetchSessionHistory({
        client,
        sessionKey: candidate.canonicalSessionKey,
        snapshotKey: candidate.snapshotKey,
        cache: this.cache,
        snapshotHost: snapshot.snapshotHost,
        store: this.snapshotStore,
        owner: this,
        signal: cycle.controller.signal,
        isTargetCurrent: () => this.isCurrent(snapshot, candidate),
        stillIntended: () => mayPrefetchHistory(this.snapshot, candidate.sessionKey),
        isOpen: () => this.isOpen(candidate.snapshotKey),
        adoptOpened: (history, cursor) =>
          this.snapshot?.adoptOpened(candidate.snapshotKey, history, cursor),
        noteAttempt: () => this.lastAttemptAt.set(candidate.snapshotKey, Date.now()),
      });
    }
  }

  private selectCandidate(snapshot: SessionPrefetchSnapshot): SessionPrefetchCandidate | null {
    const now = Date.now();
    for (const [key, attemptedAt] of this.lastAttemptAt) {
      if (now - attemptedAt >= SESSION_PREFETCH_COOLDOWN_MS) {
        this.lastAttemptAt.delete(key);
      }
    }
    const row = snapshot.rows?.find((candidate) => candidate.key === snapshot.intentSessionKey);
    if (!row) {
      return null;
    }
    const openKeys = new Set(
      snapshot.openSessionKeys.map((sessionKey) =>
        resolveChatSnapshotKey(snapshot.snapshotHost, { sessionKey }),
      ),
    );
    const snapshotKey = resolveChatSnapshotKey(snapshot.snapshotHost, {
      sessionKey: row.key,
      agentId: row.agentId,
    });
    if (openKeys.has(snapshotKey) || openKeys.size >= MAX_CACHED_CHAT_SESSIONS) {
      return null;
    }
    const activityAt = row.lastActivityAt ?? row.updatedAt ?? 0;
    const savedAt = this.snapshotStore.readSavedAt(snapshotKey);
    if (savedAt !== null && savedAt >= activityAt) {
      return null;
    }
    const elapsed = now - (this.lastAttemptAt.get(snapshotKey) ?? 0);
    if (elapsed < SESSION_PREFETCH_COOLDOWN_MS) {
      this.schedule(SESSION_PREFETCH_COOLDOWN_MS - elapsed);
      return null;
    }
    return {
      sessionKey: row.key,
      canonicalSessionKey: resolveChatSnapshotSessionKey(snapshot.snapshotHost, {
        sessionKey: row.key,
        agentId: row.agentId,
      }),
      snapshotKey,
      sessionId: row.sessionId,
    };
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
    return (
      current.rows?.some(
        (row) => row.key === candidate.sessionKey && row.sessionId === candidate.sessionId,
      ) === true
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
    this.delayDeadline = null;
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
): {
  sync: () => void;
  warm: (sessionKey: string, agentId?: string) => Promise<boolean> | boolean;
} {
  const prefetcher = new SessionPrefetcher(cache, snapshotStore);
  let context: SessionPrefetchContext | undefined;
  let subscriptions: Array<() => void> = [];
  let intentSessionKey: string | null = null;
  let intentWarmTimer: ReturnType<typeof setTimeout> | undefined;
  let paneRoot: Element;
  let paneListeners: AbortController | undefined;

  // Reads the stored snapshot only; the network refresh stays with the prefetcher's own rules.
  // Settles true when the session has stored messages a new pane can paint in its mount frame.
  function warm(sessionKey: string, agentId?: string): Promise<boolean> | boolean {
    const source = context ?? readContext();
    if (!source) {
      return false;
    }
    const snapshotKey = resolveChatSnapshotKey(snapshotHostFor(source), {
      sessionKey,
      agentId:
        agentId ??
        source.sessions.state.result?.sessions.find((row) => row.key === sessionKey)?.agentId,
    });
    const cached = getSessionCacheValue(cache, snapshotKey);
    return cached
      ? cached.snapshot.messages.length > 0
      : snapshotStore.warm(snapshotKey).then((snapshot) => Boolean(snapshot?.messages.length));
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
    const openSessionKeys = panes.flatMap((pane) => (pane.sessionKey ? [pane.sessionKey] : []));
    const sessions = source.sessions;
    const connection = sessions.captureConnectionScope();
    prefetcher.update({
      client: connection?.client ?? null,
      isCurrent: () =>
        context === source &&
        source.sessions === sessions &&
        connection !== null &&
        sessions.isConnectionScopeCurrent(connection),
      listRevision: source.sessions.canonicalListRevision,
      openSessionKeys,
      intentSessionKey,
      presentedTranscriptsReady: !panes.some(
        (pane) => pane.presented !== false && pane.transcriptLoading === true,
      ),
      rows: source.sessions.state.result?.sessions ?? null,
      snapshotHost: snapshotHostFor(source),
      adoptOpened: (snapshotKey, history, cursor) => {
        for (const pane of panes) {
          const { sessionKey } = pane;
          if (
            sessionKey &&
            resolveChatSnapshotKey(snapshotHostFor(source), { sessionKey }) === snapshotKey
          ) {
            pane.adoptPrefetchedHistory?.(history, cursor);
          }
        }
      },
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
        ? setTimeout(() => void warm(sessionKey), SESSION_PREFETCH_INTENT_DELAY_MS)
        : undefined;
      syncSnapshot();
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
