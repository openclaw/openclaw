import { cronFailureTimestamp } from "../../../packages/gateway-protocol/src/schema/cron-failure-dismissals.ts";
import type { CronCompactJob, ModelAuthStatusResult } from "../api/types.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { createMentionsCapability, type MentionsCapability } from "../app/mentions.ts";
import { hasOperatorReadAccess, isRestrictedSessionGuest } from "../app/operator-access.ts";
import type {
  SidebarAttentionStoreOwner as StoreOwner,
  SidebarAttentionStoreSources,
} from "../app/sidebar-attention-store.ts";
import { normalizeAgentLabel } from "../lib/agents/display.ts";
import type * as OutboxRuntime from "../lib/chat/outbox-attention.ts";
import { subscribeChatOutboxAttentionChanges } from "../lib/chat/outbox-owner-registry.ts";
import { subscribeStoredChatOutboxChanges } from "../lib/chat/outbox-store.ts";
import {
  hasCronInventoryEvents,
  isCronInventoryInvalidation,
} from "../lib/cron/inventory-connection.ts";
import { loadCompactCronJobsPage } from "../lib/cron/jobs.ts";
import { createCronReadState, readCronStatus } from "../lib/cron/state.ts";
import { isGatewayAvailable } from "../lib/gateway-availability.ts";
import { modelAuthEventInvalidates } from "../lib/model-auth-request-state.ts";
import { loadModelAuthStatus, nextModelAuthStatusRefreshAt } from "../lib/model-auth.ts";
import { listen } from "../lib/reactive/listener.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import {
  dismissSidebarAttention,
  hasDeferredCronFailure,
  isSidebarAttentionDismissed,
  loadDismissals,
  reconcileSidebarAttentionDismissals,
  resolveSidebarAttentionKey,
  type SidebarAttentionDismissals,
  type SidebarAttentionDismissal,
} from "./sidebar-attention-dismissals.ts";
import {
  buildScopeUpgradeInboxEntry,
  buildSidebarInboxEntries,
  type SidebarInboxEntry,
} from "./sidebar-attention-entries.ts";
import type { SidebarHealthAttention } from "./sidebar-attention-health.ts";
import {
  type CronAttentionJob,
  buildSidebarAttentionEntries,
  applyCronAttentionEvent,
  cronOverdueAt,
  compactCronAttentionJob,
} from "./sidebar-attention-items.ts";
import {
  resolveSidebarHistoricalUpdateAttention,
  resolveSidebarUpdateAttention,
  retainedDismissals,
} from "./sidebar-attention-update.ts";
import { SidebarCronFailureLoader } from "./sidebar-cron-failure-loader.ts";

type SidebarAttentionOwner = {
  connectionRevision: number;
  dismissalKey: string | null;
};

export class SidebarAttentionStoreOwner implements StoreOwner {
  readonly mentions: MentionsCapability;
  #cronJobs: CronAttentionJob[] = [];
  #cronSchedulerEnabled: boolean | null = null;
  #modelAuthStatus: ModelAuthStatusResult | null = null;
  #modelAuthAgentId: string | null = null;
  #modelAuthRefreshAt?: number;
  #healthRefreshTimer?: ReturnType<typeof globalThis.setTimeout>;
  #loadedOwner: SidebarAttentionOwner | null = null;
  private loadedClient = this.sources.gateway.snapshot.client;
  private presentationClient = this.sources.gateway.snapshot.client;
  private presentationScope = gatewayPresentationScope(this.sources.gateway);
  private loadedAgentScope = { ...this.sources.agentSelection.state };
  #dismissalKey: string | null = null;
  readonly #failureLoader = new SidebarCronFailureLoader(
    this.sources.gateway,
    this.onChange,
    () => this.#dismissed.cronFailed,
    (dismissals) => (this.#dismissed = dismissals),
  );
  #dismissed: SidebarAttentionDismissals = {};
  readonly #reviewedOutbox = new Set<string>();
  #loadGeneration = 0;
  #cronRefresh: { generation: number; requested: boolean } | null = null;
  #cronRefreshNeeded = false;
  #cronRetryAt?: number;
  #modelAuthRefresh: { generation: number; agentId: string; requested: boolean } | null = null;
  readonly #stopSubscriptions: Array<() => void>;
  #outboxRuntime: typeof OutboxRuntime | null = null;
  #disposed = false;
  #healthAttention: SidebarHealthAttention | null = null;
  #openClawIdReadGeneration = 0;

  constructor(
    private readonly sources: SidebarAttentionStoreSources,
    private readonly onChange: () => void,
  ) {
    // Load with the Inbox, but keep its profile state across presenter unmounts.
    this.mentions = createMentionsCapability(sources.gateway, {
      connectionBootstrap: sources.connectionBootstrap,
    });
    this.loadedClient = null;
    // Reconcile owner scope and publish aggregate attention synchronously for downstream consumers.
    this.#stopSubscriptions = [
      sources.gateway.subscribe(() => this.#synchronizeGateway()),
      sources.config.subscribe(() => this.refreshOpenClawId()),
      sources.gateway.subscribeEvents((event) => {
        if (event.event === "openclawId.people.changed") {
          this.refreshOpenClawId();
        } else if (event.event === "cron") {
          if (
            !this.#applyCronEvent(event.payload) &&
            !hasCronInventoryEvents(sources.gateway.snapshot)
          ) {
            this.#load(false);
          }
          if (document.visibilityState === "hidden") {
            this.#cronRefreshNeeded = true;
          }
        } else if (isCronInventoryInvalidation(event, sources.gateway.snapshot)) {
          this.#load(false);
        } else if (
          modelAuthEventInvalidates(event, sources.agentSelection.state.selectedId ?? undefined)
        ) {
          this.#load(true, false);
        }
      }),
      sources.agentSelection.subscribe(() => this.#synchronizeGateway()),
      sources.agents.subscribe(onChange),
      sources.overlays.subscribe(onChange),
      this.mentions.subscribe(onChange),
      subscribeStoredChatOutboxChanges(onChange),
      subscribeChatOutboxAttentionChanges(onChange),
      listen(document, "visibilitychange", this.#refreshDeferred),
      listen(globalThis, "storage", this.#syncDismissalsFromStorage),
    ];
    // Share the chat owner’s live overlays without putting its send graph in shell startup.
    void import("../lib/chat/outbox-attention.ts")
      .then((runtime) => {
        if (!this.#disposed) {
          this.#outboxRuntime = runtime;
          if (this.#buildEntries().some((entry) => entry.type === "outbox")) {
            this.onChange();
          }
        }
      })
      .catch(() => {
        // Chat retains its existing recovery controls if its lazy runtime cannot load.
      });
    this.#synchronizeGateway();
  }

  get entries(): readonly SidebarInboxEntry[] {
    return this.#buildEntries().filter(
      (entry) =>
        !entry.dismissal ||
        (entry.dismissal.kind === "cronFailed" && this.#dismissalKey
          ? this.#failureLoader.owner
            ? !this.#failureLoader.owner.hidden(
                entry.dismissal.signature,
                entry.dismissal.failedAtMs ?? 0,
                this.#dismissed.cronFailed,
              )
            : this.#failureLoader.loadFailed &&
              !isSidebarAttentionDismissed(this.#dismissed, entry.dismissal)
          : !isSidebarAttentionDismissed(this.#dismissed, entry.dismissal) &&
            !(
              entry.dismissal.kind === "outbox" &&
              this.#reviewedOutbox.has(entry.dismissal.signature)
            )),
    );
  }

  #owner(): SidebarAttentionOwner {
    return {
      connectionRevision: this.sources.gateway.connectionRevision,
      dismissalKey: resolveSidebarAttentionKey(this.sources.gateway),
    };
  }

  #ownerEquals(left: SidebarAttentionOwner, right: SidebarAttentionOwner): boolean {
    return (
      left.connectionRevision === right.connectionRevision &&
      left.dismissalKey === right.dismissalKey
    );
  }

  #clearHealth(): void {
    this.#openClawIdReadGeneration += 1;
    this.#healthAttention = null;
    this.#cronJobs = [];
    this.#cronSchedulerEnabled = null;
    this.#cronRetryAt = undefined;
    this.#modelAuthStatus = null;
    this.#modelAuthAgentId = null;
    this.#modelAuthRefreshAt = undefined;
    this.#scheduleHealthRefresh();
  }

  #scheduleHealthRefresh(): void {
    globalThis.clearTimeout(this.#healthRefreshTimer);
    this.#healthRefreshTimer = undefined;
    if (
      this.#disposed ||
      !isGatewayAvailable(this.sources.gateway.snapshot) ||
      (this.sources.gateway.snapshot.selfUser === undefined && this.#dismissalKey !== null) ||
      document.visibilityState === "hidden"
    ) {
      return;
    }
    const now = Date.now();
    const refreshAuth = this.#modelAuthRefreshAt !== undefined && this.#modelAuthRefreshAt <= now;
    const retryCron = this.#cronRetryAt !== undefined && this.#cronRetryAt <= now;
    if (refreshAuth || retryCron) {
      this.#load(refreshAuth, retryCron);
      return;
    }
    let refreshAt = Math.min(this.#modelAuthRefreshAt ?? Infinity, this.#cronRetryAt ?? Infinity);
    refreshAt = Math.min(refreshAt, this.#healthAttention?.nextChangeAt(now) ?? Infinity);
    for (const job of this.#cronJobs) {
      // Overdue uses a strict comparison; notify on the first millisecond after it.
      const overdueAt = Math.floor(cronOverdueAt(job, this.#cronSchedulerEnabled)) + 1;
      if (overdueAt > now) {
        refreshAt = Math.min(refreshAt, overdueAt);
      }
    }
    if (!Number.isFinite(refreshAt)) {
      return;
    }
    this.#healthRefreshTimer = globalThis.setTimeout(
      () => {
        this.onChange();
        this.#scheduleHealthRefresh();
      },
      Math.min(2_147_483_647, refreshAt - now),
    );
  }

  #cronOwnerByJobId(): ReadonlyMap<string, string> | undefined {
    const selection = this.sources.agentSelection.state;
    const roster = this.sources.agents.state.agentsList;
    if (selection.scopeId !== null || !roster) {
      return undefined;
    }
    const namesByAgentId = new Map(
      roster.agents.map((agent) => [normalizeAgentId(agent.id), normalizeAgentLabel(agent)]),
    );
    const defaultId = normalizeAgentId(roster.defaultId);
    return new Map(
      this.#cronJobs.map((job) => {
        const ownerId = normalizeAgentId(job.agentId ?? defaultId);
        return [job.id, namesByAgentId.get(ownerId) ?? ownerId];
      }),
    );
  }

  #buildEntries(): SidebarInboxEntry[] {
    const gateway = this.sources.gateway.snapshot;
    const now = Date.now();
    const outbox: Extract<SidebarInboxEntry, { type: "outbox" }>[] =
      this.#outboxRuntime
        ?.listChatOutboxAttention({
          client: gateway.client,
          connected: gateway.phase === "connected",
          settings: { gatewayUrl: this.sources.gateway.connection.gatewayUrl },
          assistantAgentId: gateway.assistantAgentId,
          agentsList: this.sources.agents.state.agentsList,
          hello: gateway.hello,
        })
        .map((item) =>
          Object.assign(item, {
            type: "outbox" as const,
            category: "system" as const,
            dismissal: {
              kind: "outbox" as const,
              signature: JSON.stringify([
                gateway.client?.recoveryScope,
                item.agentId,
                item.sessionKey,
                item.id,
                item.held,
                item.command,
              ]),
            },
            requiresAction: true,
            severity: item.held ? ("warning" as const) : ("error" as const),
          }),
        ) ?? [];
    const overlay = this.sources.overlays.snapshot;
    const update = resolveSidebarUpdateAttention(this.sources);
    const historicalUpdate = resolveSidebarHistoricalUpdateAttention(this.sources);
    // Expected guest permissions are not a browser-repair incident. Profile keeps the explicit request.
    const scopeUpgrade = isRestrictedSessionGuest(gateway.hello?.auth ?? null)
      ? null
      : buildScopeUpgradeInboxEntry({
          scopes: gateway.hello?.auth?.scopes,
          state: this.sources.scopeUpgrade.state,
        });
    const attention = buildSidebarAttentionEntries({
      cronJobs: this.#cronJobs,
      cronSchedulerEnabled: this.#cronSchedulerEnabled,
      cronOwnerByJobId: this.#cronOwnerByJobId(),
      modelAuthStatus: this.#modelAuthStatus,
      modelAuthAgentId: this.#modelAuthAgentId,
      now,
    });
    return buildSidebarInboxEntries({
      approvals: overlay.approvalQueue,
      attention: [
        ...attention,
        ...(historicalUpdate ? [historicalUpdate] : []),
        ...(this.#healthAttention?.items(now) ?? []),
      ],
      outbox,
      mentions: this.mentions.snapshot.items,
      scopeUpgrade,
      update,
    });
  }

  #reconcileDismissals(scope: {
    cronInventoryComplete: boolean;
    modelAuthAgentId: string | null;
  }): void {
    if (!this.#dismissalKey) {
      return;
    }
    this.#dismissed = reconcileSidebarAttentionDismissals({
      active: this.#buildEntries().flatMap(retainedDismissals),
      key: this.#dismissalKey,
      scope,
    });
    if (this.#cronJobs.some((job) => cronFailureTimestamp(job) !== undefined)) {
      void this.#failureLoader.load(this.#dismissalKey);
    }
  }

  #applyCronEvent(payload: unknown): boolean {
    // A pending/partial inventory still needs its trailing read. Applying an event
    // there would let an older page overwrite it or certify missing rows.
    if (
      this.#cronRefresh ||
      this.#cronRefreshNeeded ||
      this.#cronSchedulerEnabled === null ||
      !isGatewayAvailable(this.sources.gateway.snapshot) ||
      document.visibilityState === "hidden" ||
      !applyCronAttentionEvent(this.#cronJobs, payload)
    ) {
      return false;
    }
    const scopeId = this.sources.agentSelection.state.scopeId;
    this.#reconcileDismissals({ cronInventoryComplete: scopeId === null, modelAuthAgentId: null });
    this.#scheduleHealthRefresh();
    this.onChange();
    return true;
  }

  #load(refreshModelAuth = true, refreshCron = true): void {
    const gateway = this.sources.gateway.snapshot;
    const client = gateway.client;
    if (
      !isGatewayAvailable(gateway) ||
      !client ||
      (gateway.selfUser === undefined && this.#dismissalKey !== null) ||
      !hasOperatorReadAccess(gateway.hello?.auth ?? null)
    ) {
      return;
    }
    const owner = this.#owner();
    const agentScope = { ...this.sources.agentSelection.state };
    const generation = this.#loadGeneration;
    this.#loadedOwner = owner;
    this.loadedClient = client;
    this.loadedAgentScope = agentScope;
    const current = () =>
      generation === this.#loadGeneration &&
      isGatewayAvailable(this.sources.gateway.snapshot) &&
      this.sources.gateway.snapshot.client === client &&
      this.#ownerEquals(owner, this.#owner()) &&
      this.sources.agentSelection.state.scopeId === agentScope.scopeId;
    const publishSource = (scope: {
      cronInventoryComplete: boolean;
      modelAuthAgentId: string | null;
    }) => {
      if (!current()) {
        return;
      }
      this.#reconcileDismissals(scope);
      this.#scheduleHealthRefresh();
      this.onChange();
    };
    // Deferring dispatch still invalidates the pending inventory: its stale
    // response must not retire dismissals saved since the request began.
    if (refreshCron && this.#cronRefresh?.generation === generation) {
      this.#cronRefresh.requested = true;
    }
    if (refreshCron) {
      this.#cronRetryAt = undefined;
      this.#cronRefreshNeeded = document.visibilityState === "hidden";
    }
    if (refreshCron && !this.#cronRefreshNeeded && this.#cronRefresh?.generation !== generation) {
      const refresh = { generation, requested: true };
      this.#cronRefresh = refresh;
      const canRefreshCron = () => current() && document.visibilityState !== "hidden";
      const run = async () => {
        try {
          // One scope owns both reads. Events during either read request one
          // trailing inventory; retired scopes never drain queued network work.
          while (refresh.requested && current()) {
            if (!canRefreshCron()) {
              this.#cronRefreshNeeded = true;
              break;
            }
            refresh.requested = false;
            const cron = createCronReadState<CronCompactJob>({ client, connected: true });
            cron.canRefresh = canRefreshCron;
            cron.cronAgentId = agentScope.scopeId;
            // The Inbox consumes the whole inventory, rather than one table page.
            cron.cronJobsLimit = 200;
            const [, status] = await Promise.all([
              loadCompactCronJobsPage(cron),
              readCronStatus(client).catch(() => null),
            ]);
            while (
              canRefreshCron() &&
              cron.cronJobsHasMore &&
              !cron.cronJobsError &&
              !refresh.requested
            ) {
              await loadCompactCronJobsPage(cron, { append: true });
            }
            if (current()) {
              const failed = Boolean(cron.cronJobsError || !status);
              this.#cronRefreshNeeded ||= failed;
              this.#cronRetryAt = failed ? Date.now() + 60_000 : undefined;
              if (!cron.cronJobsError && !cron.cronJobsHasMore) {
                this.#cronJobs = cron.cronJobs.map(compactCronAttentionJob);
              }
              if (status !== null) {
                this.#cronSchedulerEnabled = status.enabled ?? null;
              }
              publishSource({
                // Keep progress visible under sustained events, but only a fresh,
                // successful inventory can establish absence and retire dismissals.
                cronInventoryComplete:
                  agentScope.scopeId === null &&
                  !cron.cronJobsHasMore &&
                  !refresh.requested &&
                  !cron.cronJobsError &&
                  status !== null,
                modelAuthAgentId: null,
              });
              if (cron.cronJobsHasMore && !canRefreshCron()) {
                this.#cronRefreshNeeded = true;
              }
            }
          }
        } finally {
          if (this.#cronRefresh === refresh) {
            this.#cronRefresh = null;
          }
        }
      };
      void (this.sources.connectionBootstrap?.run(refresh, run, { background: true }) ?? run());
    }
    if (
      (refreshModelAuth || agentScope.selectedId !== this.#modelAuthAgentId) &&
      agentScope.selectedId
    ) {
      this.#modelAuthRefreshAt = undefined;
      if (
        this.#modelAuthRefresh?.generation === generation &&
        this.#modelAuthRefresh.agentId === agentScope.selectedId
      ) {
        // Only explicit freshness loads queue auth work; cron events cannot
        // invalidate a pending auth response or schedule another auth request.
        this.#modelAuthRefresh.requested ||= refreshModelAuth;
      } else {
        const agentId = agentScope.selectedId;
        const refresh = { generation, agentId, requested: true };
        const currentAuth = () =>
          current() &&
          this.#modelAuthRefresh === refresh &&
          this.sources.agentSelection.state.selectedId === agentId;
        this.#modelAuthRefresh = refresh;
        void (async () => {
          try {
            while (refresh.requested && currentAuth()) {
              refresh.requested = false;
              const status = await loadModelAuthStatus(client, { agentId }).catch(() => null);
              if (currentAuth() && status) {
                this.#modelAuthStatus = status;
                this.#modelAuthAgentId = agentId;
                this.#modelAuthRefreshAt = nextModelAuthStatusRefreshAt(status);
                publishSource({ cronInventoryComplete: false, modelAuthAgentId: agentId });
                if (!this.sources.config.current.openclawIdEnabled) {
                  this.refreshOpenClawId();
                }
              }
            }
          } finally {
            if (this.#modelAuthRefresh === refresh) {
              this.#modelAuthRefresh = null;
            }
          }
        })();
      }
    } else if (!agentScope.selectedId) {
      this.#modelAuthStatus = null;
      this.#modelAuthAgentId = null;
    }
    this.#scheduleHealthRefresh();
  }

  refreshOpenClawId(): void {
    const generation = ++this.#openClawIdReadGeneration;
    const snapshot = this.sources.gateway.snapshot;
    const client = snapshot.client;
    const revision = this.sources.gateway.connectionRevision;
    const scope = gatewayPresentationScope(this.sources.gateway);
    const enabled = this.sources.config.current.openclawIdEnabled === true;
    const current = () =>
      !this.#disposed &&
      generation === this.#openClawIdReadGeneration &&
      (enabled ||
        this.#modelAuthStatus?.providers.some((provider) =>
          provider.profiles.some((profile) => profile.refreshExpiresAt !== undefined),
        ) === true) &&
      this.sources.gateway.snapshot.phase === "connected" &&
      this.sources.gateway.snapshot.client === client &&
      this.sources.gateway.connectionRevision === revision &&
      gatewayPresentationScope(this.sources.gateway) === scope;
    if (!client || !current() || !hasOperatorReadAccess(snapshot.hello?.auth ?? null)) {
      if (this.#healthAttention !== null) {
        this.#healthAttention = null;
        this.onChange();
      }
      return;
    }
    void (async () => {
      // Timed account presentation stays outside the boot graph.
      const { readSidebarHealthAttention } = await import("./sidebar-attention-health.ts");
      readSidebarHealthAttention(
        client,
        current,
        enabled,
        () => this.#modelAuthStatus,
        () => this.#modelAuthAgentId,
        this.#healthAttention,
        (attention) => {
          this.#healthAttention = attention;
          // Account notices enter their warning window and expire without a Gateway event.
          this.#scheduleHealthRefresh();
          this.onChange();
        },
      );
    })().catch(() => {
      // A failed read is not evidence that a known key problem was repaired.
    });
  }

  #synchronizeGateway(): void {
    const snapshot = this.sources.gateway.snapshot;
    const scope = gatewayPresentationScope(this.sources.gateway);
    const identityChanged =
      this.presentationClient !== snapshot.client || this.presentationScope !== scope;
    this.presentationClient = snapshot.client;
    this.presentationScope = scope;
    const identityPending =
      snapshot.phase === "connected" &&
      snapshot.selfUser === undefined &&
      this.#dismissalKey !== null &&
      hasOperatorReadAccess(snapshot.hello?.auth ?? null);
    const key =
      (snapshot.phase !== "connected" || identityPending) && !identityChanged
        ? this.#dismissalKey
        : resolveSidebarAttentionKey(this.sources.gateway);
    const dismissalKeyChanged = key !== this.#dismissalKey;
    this.#failureLoader.synchronize(key, dismissalKeyChanged || identityChanged);
    if (dismissalKeyChanged) {
      this.#dismissalKey = key;
      this.#dismissed = loadDismissals(key);
    }
    if (
      (snapshot.phase !== "connected" || identityPending) &&
      snapshot.client &&
      !identityChanged
    ) {
      this.#loadGeneration += 1;
      this.loadedClient = null;
      this.#openClawIdReadGeneration += 1;
      this.#healthAttention = null;
      this.#scheduleHealthRefresh();
      this.onChange();
      return;
    }
    if (
      snapshot.phase !== "connected" ||
      !snapshot.client ||
      !hasOperatorReadAccess(snapshot.hello?.auth ?? null)
    ) {
      this.#loadGeneration += 1;
      this.#loadedOwner = null;
      this.loadedClient = null;
      this.#clearHealth();
      this.onChange();
      return;
    }
    if (!isGatewayAvailable(snapshot)) {
      this.#loadGeneration += 1;
      this.loadedClient = null;
      this.#scheduleHealthRefresh();
      return;
    }
    if (this.#failureLoader.owner && !this.loadedClient) {
      if (this.#cronJobs.length) {
        void this.#failureLoader.owner.refresh();
      }
      this.#failureLoader.owner.adopt(this.#dismissed.cronFailed);
    } else if (
      !this.#failureLoader.owner &&
      key &&
      (dismissalKeyChanged || snapshot.client !== this.loadedClient) &&
      (this.#dismissed.cronFailed?.length || hasDeferredCronFailure(key))
    ) {
      void this.#failureLoader.load(this.#dismissalKey);
    }
    const owner = this.#owner();
    const agentScope = this.sources.agentSelection.state;
    const ownerChanged =
      identityChanged ||
      (this.#loadedOwner !== null && !this.#ownerEquals(owner, this.#loadedOwner));
    if (ownerChanged) {
      this.#clearHealth();
      this.onChange();
    }
    if (
      !ownerChanged &&
      snapshot.client === this.loadedClient &&
      agentScope.selectedId === this.loadedAgentScope.selectedId &&
      agentScope.scopeId === this.loadedAgentScope.scopeId
    ) {
      return;
    }
    if (
      !ownerChanged &&
      snapshot.client === this.loadedClient &&
      agentScope.scopeId === this.loadedAgentScope.scopeId
    ) {
      // Chat selection changes auth ownership, not the Inbox inventory's filter.
      this.#modelAuthStatus = null;
      this.#modelAuthAgentId = null;
      this.#load(true, false);
      this.onChange();
      return;
    }
    let scopeChanged = false;
    if (agentScope.selectedId !== this.loadedAgentScope.selectedId) {
      this.#modelAuthStatus = null;
      this.#modelAuthAgentId = null;
      scopeChanged = true;
    }
    if (agentScope.scopeId !== this.loadedAgentScope.scopeId) {
      this.#cronJobs = [];
      scopeChanged = true;
    }
    if (scopeChanged) {
      this.onChange();
    }
    this.#loadGeneration += 1;
    this.#modelAuthRefreshAt = undefined;
    this.#cronRetryAt = undefined;
    this.#scheduleHealthRefresh();
    this.#load();
    this.refreshOpenClawId();
  }

  readonly #refreshDeferred = () => {
    this.#scheduleHealthRefresh();
    if (document.visibilityState === "visible") {
      this.refreshOpenClawId();
      this.onChange();
      if (this.#cronRefreshNeeded) {
        // Catch up hidden changes or failed reads without reloading unchanged inventory.
        this.#load(false);
      }
    }
  };

  readonly #syncDismissalsFromStorage = (event: StorageEvent) => {
    if (this.#dismissalKey && (event.key === null || event.key === this.#dismissalKey)) {
      this.syncDismissals();
      if (this.#failureLoader.owner) {
        this.#failureLoader.owner.adopt(this.#dismissed.cronFailed);
      } else if (this.#dismissed.cronFailed?.length) {
        void this.#failureLoader.load(this.#dismissalKey);
      }
    }
  };

  syncDismissals(): void {
    // The eager facade can run before this controller's Gateway subscription.
    // Retire old-account health and dismissal state before publishing its storage refresh.
    this.#synchronizeGateway();
    this.#dismissed = loadDismissals(this.#dismissalKey);
    this.onChange();
  }

  dismiss(dismissal: SidebarAttentionDismissal): void {
    if (dismissal.kind === "cronFailed") {
      const job = this.#cronJobs.find((candidate) => candidate.id === dismissal.signature);
      const at = dismissal.failedAtMs ?? (job && cronFailureTimestamp(job));
      if (at !== undefined) {
        if (this.#failureLoader.owner) {
          void this.#failureLoader.owner.acknowledge(dismissal.signature, at);
        } else {
          void this.#failureLoader
            .load(this.#dismissalKey)
            .then((failures) => failures?.acknowledge(dismissal.signature, at));
        }
      }
      return;
    }
    const run = this.sources.overlays.snapshot.updateRun;
    if (dismissal.kind === "outbox") {
      // Offline review has no authenticated storage key; retain it through reconnect.
      this.#reviewedOutbox.add(dismissal.signature);
      this.onChange();
    }
    if (
      dismissal.kind === "updateAvailable" &&
      run &&
      run.status !== "running" &&
      dismissal.signature === JSON.stringify(["run", run.runId])
    ) {
      this.sources.overlays.acknowledgeUpdateRun();
      return;
    }
    if (this.#dismissalKey) {
      this.#dismissed = dismissSidebarAttention(this.#dismissalKey, dismissal);
      this.onChange();
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#failureLoader.dispose();
    this.#loadGeneration += 1;
    this.#modelAuthRefreshAt = undefined;
    this.#scheduleHealthRefresh();
    for (const stop of this.#stopSubscriptions) {
      stop();
    }
    this.mentions.dispose();
  }
}
