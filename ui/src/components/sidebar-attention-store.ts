import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { CronCompactJob, CronJob, ModelAuthStatusResult } from "../api/types.ts";
import { pendingReconnectReply } from "../app/connection-bootstrap.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { createMentionsCapability, type MentionsCapability } from "../app/mentions.ts";
import {
  hasOperatorAdminAccess,
  hasOperatorReadAccess,
  hasOperatorPairingAccess,
} from "../app/operator-access.ts";
import type {
  AutomationObserver,
  SidebarAttentionStoreOwner as StoreOwner,
  SidebarAttentionStoreSources,
} from "../app/sidebar-attention-store.ts";
import { t } from "../i18n/index.ts";
import { registerSidebarAttentionEnglish } from "../i18n/locales/en-sidebar-attention.ts";
import type { ChannelCapability } from "../lib/channels/index.ts";
import type { listChatOutboxAttention } from "../lib/chat/outbox-attention.ts";
import { subscribeChatOutboxAttentionChanges } from "../lib/chat/outbox-owner-registry.ts";
import { subscribeStoredChatOutboxChanges } from "../lib/chat/outbox-store.ts";
import { resolveCronJobAttention } from "../lib/cron-status.ts";
import { isCronInventoryInvalidation } from "../lib/cron/inventory-connection.ts";
import { readCompactCronInventory } from "../lib/cron/inventory-source.ts";
import type { automationResetAttention } from "../lib/cron/reset-recovery.ts";
import { formatCompactTokenCount } from "../lib/format.ts";
import { isGatewayAvailable } from "../lib/gateway-availability.ts";
import { isGatewayMethodAdvertised } from "../lib/gateway-methods.ts";
import { modelAuthEventInvalidates } from "../lib/model-auth-request-state.ts";
import {
  loadModelAuthStatus,
  needsAccountReconnect,
  nextModelAuthStatusRefreshAt,
} from "../lib/model-auth.ts";
import { listen } from "../lib/reactive/listener.ts";
import {
  automationResultSignature,
  deferredCronFailurePrefix,
  dismissSidebarAttention,
  hasDeferredCronFailure,
  isSidebarAttentionDismissed,
  loadDismissals,
  markAutomationResultRead,
  reconcileSidebarAttentionDismissals,
  resolveSidebarAttentionKey,
  type SidebarAttentionDismissals,
  type SidebarAttentionDismissal,
} from "./sidebar-attention-dismissals.ts";
import {
  buildSidebarInboxEntries,
  type SidebarAttentionItem,
  type SidebarInboxEntry,
} from "./sidebar-attention-entries.ts";
import type { SidebarHealthAttention } from "./sidebar-attention-health.ts";
import type { buildSidebarAttentionEntries } from "./sidebar-attention-items.ts";
import {
  resolveSidebarHistoricalUpdateAttention,
  resolveSidebarUpdateAttention,
  retainedDismissals,
} from "./sidebar-attention-update.ts";
import { SidebarGatewayHealth } from "./sidebar-gateway-health.ts";

registerSidebarAttentionEnglish();

type SidebarAttentionOwner = {
  failedInbox?: object;
  connectionRevision: number;
  dismissalKey: string | null;
};

type ProfilelessInbox = {
  client: GatewayBrowserClient;
  hello: NonNullable<SidebarAttentionStoreSources["gateway"]["snapshot"]["hello"]>;
  scope: ReturnType<typeof gatewayPresentationScope>;
  sessionKey: string;
  agentScopeId: string | null;
};

type CronJobReview = NonNullable<CronJob["state"]["review"]>;

type SidebarCronJob = Pick<CronCompactJob, "id" | "name" | "enabled"> & {
  state: Pick<
    CronJob["state"],
    "lastRunStatus" | "lastStatus" | "autoDisabled" | "lastMeaningfulResult" | "review"
  >;
};

function isSidebarCronJob(job: unknown): job is SidebarCronJob {
  if (
    !isRecord(job) ||
    typeof job.id !== "string" ||
    !job.id ||
    typeof job.name !== "string" ||
    typeof job.enabled !== "boolean" ||
    !isRecord(job.state)
  ) {
    return false;
  }
  const { lastRunStatus, lastStatus, autoDisabled, lastMeaningfulResult, review } = job.state;
  return (
    (review === undefined || isRecord(review)) &&
    [lastRunStatus, lastStatus].every(
      (value) => value === undefined || value === "ok" || value === "error" || value === "skipped",
    ) &&
    (lastMeaningfulResult === undefined ||
      (isRecord(lastMeaningfulResult) &&
        typeof lastMeaningfulResult.outcome === "string" &&
        ["progress", "done", "blocked", "needs_attention"].includes(lastMeaningfulResult.outcome) &&
        typeof lastMeaningfulResult.summary === "string" &&
        typeof lastMeaningfulResult.atMs === "number" &&
        Number.isFinite(lastMeaningfulResult.atMs))) &&
    (autoDisabled === undefined ||
      (isRecord(autoDisabled) &&
        (autoDisabled.reason === "consecutive-failures" ||
          autoDisabled.reason === "schedule-errors" ||
          autoDisabled.reason === "account-unavailable") &&
        typeof autoDisabled.atMs === "number" &&
        Number.isFinite(autoDisabled.atMs) &&
        autoDisabled.atMs >= 0 &&
        typeof autoDisabled.consecutiveErrors === "number" &&
        Number.isSafeInteger(autoDisabled.consecutiveErrors) &&
        autoDisabled.consecutiveErrors > 0))
  );
}

export class SidebarAttentionStoreOwner implements StoreOwner {
  readonly mentions: MentionsCapability;
  readonly #healthyCronJobIds = new Set<string>();
  readonly #failedCronJobIds = new Set<string>();
  readonly #automationOffers = new Map<string, { name: string; review: CronJobReview }>();
  #buildAccountEntries?: typeof buildSidebarAttentionEntries;
  #modelAuthStatus: ModelAuthStatusResult | null = null;
  #modelAuthAgentId: string | null = null;
  #modelAuthRefreshAt?: number;
  #healthRefreshTimer?: ReturnType<typeof globalThis.setTimeout>;
  #activeOwner: SidebarAttentionOwner | null = null;
  private loadedClient = this.sources.gateway.snapshot.client;
  private presentationClient = this.sources.gateway.snapshot.client;
  private presentationScope = gatewayPresentationScope(this.sources.gateway);
  private loadedAgentScope = { ...this.sources.agentSelection.state };
  #dismissalKey: string | null = null;
  #dismissed: SidebarAttentionDismissals = {};
  #cronDismissalImport: { key: string; client: GatewayBrowserClient } | null = null;
  readonly #reviewedOutbox = new Set<string>();
  #loadGeneration = 0;
  #cronRefresh: { generation: number; requested: boolean; controller: AbortController } | null =
    null;
  #cronRefreshNeeded = false;
  #cronInventoryRequested = false;
  readonly #automationObservers = { route: 0, inbox: 0 };
  #initialInbox?: { resolution: object; sessionKey: string; agentScopeId: string | null };
  #profilelessInbox?: ProfilelessInbox;
  #cronRetryAt?: number;
  #modelAuthRefresh: { generation: number; agentId: string; requested: boolean } | null = null;
  readonly #stopSubscriptions: Array<() => void>;
  #listChatOutboxAttention: typeof listChatOutboxAttention | null = null;
  #automationResetAttention: typeof automationResetAttention | null = null;
  #automationRecoveryRequested = false;
  #disposed = false;
  #healthAttention: SidebarHealthAttention | null = null;
  #openClawIdReadGeneration = 0;
  #gatewayHealth?: SidebarGatewayHealth;
  #channels?: ChannelCapability;

  constructor(
    private readonly sources: SidebarAttentionStoreSources,
    private readonly onChange: () => void,
    observeAutomations = true,
  ) {
    this.#automationObservers.route = Number(observeAutomations);
    this.mentions = createMentionsCapability(sources.gateway, {
      connectionBootstrap: sources.connectionBootstrap,
    });
    this.loadedClient = null;
    this.#stopSubscriptions = [
      sources.config.subscribe(() => {
        this.refreshOpenClawId();
        this.#requestAutomationRecovery();
      }),
      sources.gateway.subscribeEvents((event) => {
        if (event.event === "health") {
          this.#gatewayHealth?.receive(event.payload);
          this.#gatewayHealth?.refresh();
        } else if (event.event === "tick") {
          this.#gatewayHealth?.refresh();
          void this.#refreshReef();
        } else if (
          event.event === "chat" &&
          isRecord(event.payload) &&
          event.payload.state === "final" &&
          typeof event.payload.sessionKey === "string" &&
          event.payload.sessionKey.includes(":reef:")
        ) {
          void this.#refreshReef();
        } else if (event.event === "openclawId.people.changed") {
          this.refreshOpenClawId();
        } else if (event.event === "cron") {
          this.#applyCronEvent(event.payload);
          if (document.visibilityState === "hidden") {
            this.#cronRefreshNeeded = true;
          }
        } else if (isCronInventoryInvalidation(event)) {
          if (this.#initialInbox) {
            this.#synchronizeGateway();
          }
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
    void import("../lib/chat/outbox-attention.ts")
      .then(({ listChatOutboxAttention }) => {
        if (!this.#disposed) {
          this.#listChatOutboxAttention = listChatOutboxAttention;
          if (this.#buildEntries().some((entry) => entry.type === "outbox")) {
            this.onChange();
          }
        }
      })
      .catch(() => {});
    this.#requestAutomationRecovery();
    this.#synchronizeGateway();
  }

  #requestAutomationRecovery(disabledAutomations = false) {
    if (
      this.#automationRecoveryRequested ||
      (!disabledAutomations && this.sources.config.current.openclawIdEnabled !== true)
    ) {
      return;
    }
    this.#automationRecoveryRequested = true;
    void this.#loadAutomationRecovery().catch(() => {
      this.#automationRecoveryRequested = false;
    });
  }

  async #loadAutomationRecovery() {
    const { automationRecovery, automationResetAttention } =
      await import("../lib/cron/reset-recovery.ts");
    if (this.#disposed) {
      return;
    }
    this.#automationResetAttention = automationResetAttention;
    this.#stopSubscriptions.push(automationRecovery(this.sources.gateway).subscribe(this.onChange));
    this.onChange();
  }

  get entries(): readonly SidebarInboxEntry[] {
    return this.#buildEntries().filter(
      (entry) =>
        !entry.dismissal ||
        (!isSidebarAttentionDismissed(this.#dismissed, entry.dismissal) &&
          !(
            entry.dismissal.kind === "outbox" && this.#reviewedOutbox.has(entry.dismissal.signature)
          )),
    );
  }

  get reefReviews() {
    return this.#channels?.state.reefReviews;
  }

  #trackInitialInbox() {
    const { gateway } = this.sources;
    const { client, hello, selfUser, sessionKey } = gateway.snapshot;
    if (
      !this.#disposed &&
      this.#dismissalKey === null &&
      !selfUser &&
      client &&
      !client.offlineRecoveryRetired &&
      hello &&
      hasOperatorReadAccess(hello.auth)
    ) {
      if (selfUser === null) {
        if (gateway.snapshot.phase === "connected") {
          this.#profilelessInbox ??= {
            client,
            hello,
            scope: gatewayPresentationScope(gateway),
            sessionKey,
            agentScopeId: this.sources.agentSelection.state.scopeId,
          };
        }
        return;
      }
      const resolution = gateway.selfProfileResolution?.()?.owner;
      if (resolution && this.#initialInbox?.resolution !== resolution) {
        this.#initialInbox = {
          resolution,
          sessionKey,
          agentScopeId: this.sources.agentSelection.state.scopeId,
        };
      }
    }
  }

  observeAutomations(source: AutomationObserver = "inbox") {
    if (source === "inbox") {
      this.#trackInitialInbox();
    }
    const first = !this.#observesAutomations();
    this.#automationObservers[source] += 1;
    if (first && this.#cronRefresh?.generation !== this.#loadGeneration) {
      this.#load(false);
    }
    return () => {
      if (source === "inbox") {
        this.#trackInitialInbox();
      }
      this.#automationObservers[source] -= 1;
    };
  }

  #observesAutomations(): boolean {
    return this.#automationObservers.route > 0 || this.#automationObservers.inbox > 0;
  }

  #needsAutomationInventory(): boolean {
    return (
      this.#observesAutomations() || this.#cronInventoryRequested || this.#profilelessInboxCurrent()
    );
  }

  get hasFailedAutomation(): boolean {
    return (
      (!this.#profilelessInbox || this.#profilelessInboxCurrent()) &&
      this.#failedCronJobIds.size > 0
    );
  }

  isAutomationResultRead(jobId: string, atMs: number): boolean {
    return isSidebarAttentionDismissed(this.#dismissed, {
      kind: "automationResult",
      signature: automationResultSignature(jobId, atMs),
    });
  }

  markAutomationResultRead(jobId: string, atMs: number): void {
    if (this.isAutomationResultRead(jobId, atMs)) {
      return;
    }
    this.#dismissed = markAutomationResultRead(this.#dismissalKey, jobId, atMs);
    this.onChange();
  }

  #owner(): SidebarAttentionOwner {
    const profile = this.#initialInbox && this.sources.gateway.selfProfileResolution?.();
    return {
      failedInbox:
        profile?.failed && profile.owner === this.#initialInbox?.resolution
          ? this.#initialInbox
          : undefined,
      connectionRevision: this.sources.gateway.connectionRevision,
      dismissalKey: resolveSidebarAttentionKey(this.sources.gateway),
    };
  }

  #ownerEquals(left: SidebarAttentionOwner, right: SidebarAttentionOwner): boolean {
    return (
      left.failedInbox === right.failedInbox &&
      left.connectionRevision === right.connectionRevision &&
      left.dismissalKey === right.dismissalKey
    );
  }

  #profilelessInboxCurrent(): boolean {
    const inbox = this.#profilelessInbox;
    if (!inbox) {
      return false;
    }
    const { gateway, agentSelection } = this.sources;
    const snapshot = gateway.snapshot;
    return (
      snapshot.phase === "connected" &&
      snapshot.client === inbox.client &&
      !inbox.client.offlineRecoveryRetired &&
      snapshot.hello === inbox.hello &&
      snapshot.selfUser === null &&
      snapshot.sessionKey === inbox.sessionKey &&
      gatewayPresentationScope(gateway) === inbox.scope &&
      agentSelection.state.scopeId === inbox.agentScopeId &&
      hasOperatorReadAccess(snapshot.hello.auth ?? null)
    );
  }

  #retireLoads(): void {
    this.#loadGeneration += 1;
    this.#cronRefresh?.controller.abort();
  }

  #retireProfilelessInbox(): void {
    if (!this.#profilelessInbox) {
      return;
    }
    this.#profilelessInbox = undefined;
    this.#retireLoads();
    this.loadedClient = null;
    this.#cronRefreshNeeded = false;
    this.#cronRetryAt = undefined;
    this.#clearCronJobs();
    this.onChange();
  }

  #clearCronJobs(): void {
    this.#healthyCronJobIds.clear();
    this.#failedCronJobIds.clear();
    this.#automationOffers.clear();
  }

  #clearHealth(): void {
    this.#openClawIdReadGeneration += 1;
    this.#healthAttention = null;
    this.#cronInventoryRequested = false;
    this.#cronRefreshNeeded = false;
    this.#clearCronJobs();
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
    const refreshAt = Math.min(
      this.#modelAuthRefreshAt ?? Infinity,
      this.#cronRetryAt ?? Infinity,
      this.#healthAttention?.nextChangeAt(now) ?? Infinity,
    );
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

  #hasReef() {
    const snapshot = this.sources.gateway.snapshot;
    return (
      snapshot.phase === "connected" &&
      isGatewayMethodAdvertised(snapshot, "reef.reviews.list") &&
      hasOperatorPairingAccess(snapshot.hello?.auth ?? null)
    );
  }

  async #refreshReef() {
    if (
      !this.#hasReef() ||
      document.visibilityState === "hidden" ||
      !this.sources.acquireChannels
    ) {
      return;
    }
    if (!this.#channels) {
      const { createChannelCapability } = await import("../lib/channels/index.ts");
      if (this.#disposed || !this.#hasReef() || this.#channels) {
        return;
      }
      this.#channels = this.sources.acquireChannels(createChannelCapability);
      this.#stopSubscriptions.push(this.#channels.subscribe(this.onChange));
    }
    await this.#channels.refreshPairing({ background: true });
  }

  #reefEntries(): SidebarAttentionItem[] {
    const state = this.#channels?.state;
    if (!state || !this.#hasReef() || state.client !== this.sources.gateway.snapshot.client) {
      return [];
    }
    const items: SidebarAttentionItem[] = [];
    const approval = {
      type: "attention",
      category: "approvals",
      severity: "warning",
      requiresAction: true,
      dismissal: null,
      detail: "Reef",
    } as const;
    for (const request of state.pairingSnapshot?.requests ?? []) {
      if (request.channel === "reef") {
        items.push({
          ...approval,
          kind: "reefFriend",
          icon: "users",
          signature: request.requestId,
          label: t("attention.reefFriend", { peer: request.senderId }),
          arrivedAtMs: Date.parse(request.createdAt),
          action: {
            kind: "navigate",
            routeId: "channels",
            hash: "#channelsPage.pairingRequests." + request.requestId,
          },
        });
      }
    }
    for (const review of state.reefReviews ?? []) {
      items.push({
        ...approval,
        kind: "reefReview",
        icon: "messageSquare",
        signature: review.id,
        label: t(
          review.direction === "inbound" ? "attention.reefInbound" : "attention.reefOutbound",
          { peer: review.peer },
        ),
        action: {
          kind: "navigate",
          routeId: "channels",
          hash: "#channelsPage.reefReviews." + review.id,
        },
      });
    }
    return items;
  }

  #buildEntries(): SidebarInboxEntry[] {
    const gateway = this.sources.gateway.snapshot;
    const now = Date.now();
    const outbox: Extract<SidebarInboxEntry, { type: "outbox" }>[] =
      this.#listChatOutboxAttention?.({
        client: gateway.client,
        connected: gateway.phase === "connected",
        settings: { gatewayUrl: this.sources.gateway.connection.gatewayUrl },
        assistantAgentId: gateway.assistantAgentId,
        agentsList: this.sources.agents.state.agentsList,
        hello: gateway.hello,
      }).map((item) =>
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
    const attention =
      this.#buildAccountEntries?.({
        modelAuthStatus: this.#modelAuthStatus,
        canManageProviders: hasOperatorAdminAccess(gateway.hello?.auth ?? null),
        modelAuthAgentId: this.#modelAuthAgentId,
        now,
      }) ?? [];
    const automationOffers = [...this.#automationOffers].flatMap(
      ([id, { name, review }]): SidebarAttentionItem[] => {
        const offer = review.offer;
        if (!offer) {
          return [];
        }
        const signature = `${id}:${review.reviewedAtMs}`;
        return [
          {
            type: "attention",
            category: "system",
            kind: "automationOffer",
            dismissal: { kind: "automationOffer", signature },
            requiresAction: true,
            severity: "warning",
            icon: "zap",
            label: name,
            detail:
              offer.kind === "prompt"
                ? t("attention.promptOffer")
                : offer.tokensPerRun
                  ? t("attention.scriptOfferSavings", {
                      count: formatCompactTokenCount(offer.tokensPerRun),
                    })
                  : t("attention.scriptOffer"),
            action: { kind: "navigate", routeId: "cron", search: `?job=${encodeURIComponent(id)}` },
            signature,
          },
        ];
      },
    );
    const reset = this.#automationResetAttention?.(this.sources.gateway);
    if (reset) {
      attention.push(reset);
    }
    const { items: mentions, dismissing } = this.mentions.snapshot;
    const pending = mentions.length && dismissing.length ? new Set(dismissing) : null;
    return buildSidebarInboxEntries({
      approvals: overlay.approvalQueue,
      attention: [
        ...this.#reefEntries(),
        ...attention,
        ...(this.#gatewayHealth?.items() ?? []),
        ...automationOffers,
        ...(historicalUpdate ? [historicalUpdate] : []),
        ...(this.#healthAttention?.items(now) ?? []),
      ],
      outbox,
      mentions: pending ? mentions.filter((item) => !pending.has(item.id)) : mentions,
      update,
    });
  }

  #reconcileDismissals(modelAuthAgentId: string): void {
    if (!this.#dismissalKey) {
      return;
    }
    this.#dismissed = reconcileSidebarAttentionDismissals({
      active: this.#buildEntries().flatMap(retainedDismissals),
      key: this.#dismissalKey,
      scope: { modelAuthAgentId, modelAuthStatus: this.#modelAuthStatus },
    });
  }

  #applyCronEvent(payload: unknown): void {
    if (
      this.#cronRefresh ||
      this.#cronRefreshNeeded ||
      !isGatewayAvailable(this.sources.gateway.snapshot) ||
      document.visibilityState === "hidden" ||
      !isRecord(payload) ||
      typeof payload.action !== "string" ||
      !["removed", "started", "finished", "scheduled", "updated"].includes(payload.action) ||
      !isSidebarCronJob(payload.job) ||
      payload.jobId !== payload.job.id
    ) {
      return;
    }
    const job = payload.job;
    if (!this.#failedCronJobIds.delete(job.id) && !this.#healthyCronJobIds.delete(job.id)) {
      return;
    }
    this.#automationOffers.delete(job.id);
    if (job.state.review?.offer && payload.action !== "removed") {
      this.#automationOffers.set(job.id, { name: job.name, review: job.state.review });
    }
    if (payload.action !== "removed") {
      (resolveCronJobAttention(job) ? this.#failedCronJobIds : this.#healthyCronJobIds).add(job.id);
    }
    this.onChange();
  }

  #load(refreshModelAuth = true, requestCron = true): void {
    const gateway = this.sources.gateway.snapshot;
    const client = gateway.client;
    const profilelessInbox = this.#profilelessInbox;
    const owner = this.#owner();
    const requestInventory = requestCron && this.#needsAutomationInventory();
    const refreshCron =
      (requestCron && owner.failedInbox !== undefined) ||
      (requestInventory && (gateway.selfUser !== undefined || this.#automationObservers.route > 0));
    if (
      requestInventory &&
      client &&
      !client.offlineRecoveryRetired &&
      gateway.selfUser === undefined &&
      this.#activeOwner?.dismissalKey &&
      this.#activeOwner.dismissalKey === this.#dismissalKey &&
      this.#activeOwner.connectionRevision === this.sources.gateway.connectionRevision &&
      this.presentationClient === client &&
      this.presentationScope === gatewayPresentationScope(this.sources.gateway) &&
      (gateway.phase === "reconnecting" ||
        (gateway.phase === "connected" && hasOperatorReadAccess(gateway.hello?.auth ?? null)))
    ) {
      this.#cronInventoryRequested = true;
    }
    if (
      gateway.phase !== "connected" ||
      !client ||
      (gateway.selfUser === undefined && this.#dismissalKey !== null) ||
      !hasOperatorReadAccess(gateway.hello?.auth ?? null)
    ) {
      return;
    }
    if (refreshCron && !profilelessInbox) {
      this.#cronInventoryRequested = true;
    }
    if (!isGatewayAvailable(gateway)) {
      return;
    }
    const agentScope = { ...this.sources.agentSelection.state };
    const generation = this.#loadGeneration;
    this.#activeOwner = owner;
    this.loadedClient = client;
    this.loadedAgentScope = agentScope;
    const current = () =>
      generation === this.#loadGeneration &&
      isGatewayAvailable(this.sources.gateway.snapshot) &&
      this.sources.gateway.snapshot.client === client &&
      (!profilelessInbox || this.#profilelessInboxCurrent()) &&
      this.#ownerEquals(owner, this.#owner()) &&
      this.sources.agentSelection.state.scopeId === agentScope.scopeId;
    if (refreshCron && this.#cronRefresh?.generation === generation) {
      this.#cronRefresh.requested = true;
    }
    if (refreshCron) {
      this.#cronRetryAt = undefined;
      this.#cronRefreshNeeded = document.visibilityState === "hidden";
    }
    if (refreshCron && !this.#cronRefreshNeeded && this.#cronRefresh?.generation !== generation) {
      const refresh = { generation, requested: true, controller: new AbortController() };
      this.#cronRefresh = refresh;
      const canRefreshCron = () =>
        this.#needsAutomationInventory() && current() && document.visibilityState !== "hidden";
      const run = async () => {
        try {
          while (refresh.requested && current()) {
            if (!canRefreshCron()) {
              this.#cronRefreshNeeded = true;
              break;
            }
            refresh.requested = false;
            const inventory = await readCompactCronInventory(
              client,
              { agentId: agentScope.scopeId ?? undefined },
              { canRead: canRefreshCron, signal: refresh.controller.signal },
            ).catch(() => null);
            if (current()) {
              this.#cronRefreshNeeded = !inventory || !canRefreshCron();
              this.#cronRetryAt = inventory ? undefined : Date.now() + 60_000;
              if (inventory && !this.#cronRefreshNeeded) {
                this.#clearCronJobs();
                if (inventory.jobs.some((job) => !job.enabled)) {
                  this.#requestAutomationRecovery(true);
                }
                for (const job of inventory.jobs) {
                  const { id, review, enabled, lastRunStatus, autoDisabled, lastMeaningfulResult } =
                    job;
                  const failed = resolveCronJobAttention({
                    enabled,
                    state: {
                      lastRunStatus: lastRunStatus ?? undefined,
                      autoDisabled,
                      lastMeaningfulResult,
                    },
                  });
                  (failed ? this.#failedCronJobIds : this.#healthyCronJobIds).add(id);
                  if (review?.offer) {
                    this.#automationOffers.set(id, { name: job.name, review });
                  }
                }
              }
              this.#scheduleHealthRefresh();
              this.onChange();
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
            const reply = pendingReconnectReply(client);
            if (reply && !(await reply)) {
              return;
            }
            while (refresh.requested && currentAuth()) {
              refresh.requested = false;
              const status = await loadModelAuthStatus(client, { agentId }).catch(() => null);
              if (currentAuth() && status && !status.unavailable) {
                if (
                  !this.#buildAccountEntries &&
                  (status.personalAccounts?.some((account) => account.reconnect) ||
                    status.providers.some(
                      (provider) =>
                        provider.status === "missing" ||
                        provider.status === "expired" ||
                        provider.profiles.some(needsAccountReconnect),
                    ))
                ) {
                  try {
                    const { buildSidebarAttentionEntries } =
                      await import("./sidebar-attention-items.ts");
                    this.#buildAccountEntries = buildSidebarAttentionEntries;
                  } catch {
                    continue;
                  }
                  if (!currentAuth()) {
                    return;
                  }
                }
                this.#modelAuthStatus = status;
                this.#modelAuthAgentId = agentId;
                this.#modelAuthRefreshAt = nextModelAuthStatusRefreshAt(status);
                this.#reconcileDismissals(agentId);
                this.#scheduleHealthRefresh();
                this.onChange();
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
          this.#scheduleHealthRefresh();
          this.onChange();
        },
      );
    })().catch(() => {});
  }

  async #importCronDismissals(): Promise<void> {
    const gateway = this.sources.gateway;
    const { client } = gateway.snapshot;
    const key = resolveSidebarAttentionKey(gateway);
    const revision = gateway.connectionRevision;
    const isCurrent = () =>
      !this.#disposed &&
      gateway.snapshot.client === client &&
      gateway.connectionRevision === revision &&
      resolveSidebarAttentionKey(gateway) === key &&
      isGatewayAvailable(gateway.snapshot) &&
      hasOperatorReadAccess(gateway.snapshot.hello?.auth ?? null);
    if (
      !client ||
      !key ||
      !isCurrent() ||
      (this.#cronDismissalImport?.key === key && this.#cronDismissalImport.client === client) ||
      (!this.#dismissed.cronFailed?.length && !hasDeferredCronFailure(key))
    ) {
      return;
    }
    const pending = { key, client };
    this.#cronDismissalImport = pending;
    try {
      const { importCronFailureDismissals } = await import("./sidebar-cron-failure-dismissals.ts");
      await importCronFailureDismissals(client, key, isCurrent);
    } catch {
    } finally {
      if (this.#cronDismissalImport === pending) {
        this.#cronDismissalImport = null;
      }
    }
  }

  #synchronizeGateway(): void {
    const snapshot = this.sources.gateway.snapshot;
    const scope = gatewayPresentationScope(this.sources.gateway);
    const identityChanged =
      this.presentationClient !== snapshot.client || this.presentationScope !== scope;
    this.presentationClient = snapshot.client;
    this.presentationScope = scope;
    if (this.#profilelessInbox && !this.#profilelessInboxCurrent()) {
      this.#retireProfilelessInbox();
    }
    if (
      this.#initialInbox &&
      (identityChanged ||
        snapshot.client?.offlineRecoveryRetired ||
        snapshot.sessionKey !== this.#initialInbox.sessionKey ||
        this.sources.agentSelection.state.scopeId !== this.#initialInbox.agentScopeId ||
        this.sources.gateway.selfProfileResolution?.()?.owner !== this.#initialInbox.resolution)
    ) {
      this.#initialInbox = undefined;
    }
    const identityPending =
      snapshot.phase === "connected" &&
      snapshot.selfUser === undefined &&
      this.#dismissalKey !== null &&
      hasOperatorReadAccess(snapshot.hello?.auth ?? null);
    const admin = snapshot.hello?.auth?.scopes && hasOperatorAdminAccess(snapshot.hello.auth);
    if (
      identityChanged ||
      snapshot.phase === "stopped" ||
      (snapshot.phase === "connected" && !admin)
    ) {
      this.#gatewayHealth?.retireRead();
      if (this.#gatewayHealth) {
        this.#gatewayHealth = undefined;
        this.onChange();
      }
    }
    if (snapshot.phase === "connected" && admin && !identityPending) {
      this.#gatewayHealth ??= new SidebarGatewayHealth(this.sources, this.onChange);
      this.#gatewayHealth.refresh();
    } else {
      this.#gatewayHealth?.retireRead();
    }
    const key =
      (snapshot.phase !== "connected" || identityPending) && !identityChanged
        ? this.#dismissalKey
        : resolveSidebarAttentionKey(this.sources.gateway);
    const dismissalKeyChanged = key !== this.#dismissalKey;
    if (dismissalKeyChanged) {
      this.#dismissalKey = key;
      this.#dismissed = loadDismissals(key);
    }
    if (
      (snapshot.phase !== "connected" || identityPending) &&
      snapshot.client &&
      !snapshot.client.offlineRecoveryRetired &&
      !identityChanged
    ) {
      this.#retireLoads();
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
      this.#retireLoads();
      this.#activeOwner = null;
      this.loadedClient = null;
      this.#clearHealth();
      this.onChange();
      return;
    }
    const previousProfilelessInbox = this.#profilelessInbox;
    if (this.#automationObservers.inbox > 0 && !this.#initialInbox) {
      this.#trackInitialInbox();
    }
    const owner = this.#owner();
    const ownerChanged =
      identityChanged ||
      (this.#activeOwner !== null && !this.#ownerEquals(owner, this.#activeOwner));
    if (ownerChanged) {
      this.#clearHealth();
      this.onChange();
    }
    this.#activeOwner = owner;
    if (this.#initialInbox && snapshot.selfUser !== undefined) {
      const profile = this.sources.gateway.selfProfileResolution?.();
      if (
        snapshot.selfUser === null &&
        (this.#automationObservers.inbox > 0 ||
          (profile?.noAuthenticatedUser && profile.owner === this.#initialInbox.resolution))
      ) {
        this.#trackInitialInbox();
      }
      this.#initialInbox = undefined;
      if (snapshot.selfUser) {
        this.#cronInventoryRequested = true;
      }
    }
    const promotedProfilelessInbox = !previousProfilelessInbox && Boolean(this.#profilelessInbox);
    if (!isGatewayAvailable(snapshot)) {
      this.#retireLoads();
      this.loadedClient = null;
      this.#scheduleHealthRefresh();
      return;
    }
    if (dismissalKeyChanged || snapshot.client !== this.loadedClient) {
      void this.#importCronDismissals();
    }
    const agentScope = this.sources.agentSelection.state;
    if (
      !ownerChanged &&
      snapshot.client === this.loadedClient &&
      agentScope.selectedId === this.loadedAgentScope.selectedId &&
      agentScope.scopeId === this.loadedAgentScope.scopeId
    ) {
      if (
        promotedProfilelessInbox ||
        (snapshot.selfUser !== undefined &&
          this.#observesAutomations() &&
          !this.#cronInventoryRequested &&
          !this.#profilelessInbox)
      ) {
        this.#load(false);
      }
      return;
    }
    if (
      !ownerChanged &&
      snapshot.client === this.loadedClient &&
      agentScope.scopeId === this.loadedAgentScope.scopeId
    ) {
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
      this.#clearCronJobs();
      scopeChanged = true;
    }
    if (scopeChanged) {
      this.onChange();
    }
    this.#retireLoads();
    this.#modelAuthRefreshAt = undefined;
    this.#cronRetryAt = undefined;
    this.#scheduleHealthRefresh();
    this.#load();
    void this.#refreshReef();
    this.refreshOpenClawId();
  }

  readonly #refreshDeferred = () => {
    this.#scheduleHealthRefresh();
    if (document.visibilityState === "visible") {
      this.#gatewayHealth?.refresh();
      void this.#refreshReef();
      this.refreshOpenClawId();
      this.onChange();
      if (this.#cronRefreshNeeded) {
        this.#load(false);
      }
    }
  };

  readonly #syncDismissalsFromStorage = (event: StorageEvent) => {
    const key = this.#dismissalKey;
    if (key && (event.key === null || event.key === key)) {
      this.syncDismissals();
      void this.#importCronDismissals();
    } else if (key && event.key?.startsWith(deferredCronFailurePrefix(key))) {
      void this.#importCronDismissals();
    }
  };

  syncDismissals(): void {
    this.#synchronizeGateway();
    this.#dismissed = loadDismissals(this.#dismissalKey);
    this.onChange();
  }

  dismiss(dismissal: SidebarAttentionDismissal): void {
    const run = this.sources.overlays.snapshot.updateRun;
    if (dismissal.kind === "outbox") {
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
    this.#profilelessInbox = undefined;
    this.#gatewayHealth?.retireRead();
    this.#retireLoads();
    this.#modelAuthRefreshAt = undefined;
    this.#scheduleHealthRefresh();
    for (const stop of this.#stopSubscriptions) {
      stop();
    }
    this.mentions.dispose();
  }
}
