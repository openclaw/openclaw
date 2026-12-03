import { ErrorCodes, GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  NativeSubagentsSnapshot,
  SessionsResolveResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { createStandaloneSidebarNarration } from "../../components/app-sidebar-session-narration.ts";
import { readSidebarToolActivity } from "../../components/sidebar-tool-activity.ts";
import { resolveToolDisplayIdentity } from "../../lib/chat/tool-display-identity.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayAccessDeniedError } from "../../lib/gateway-errors.ts";
import { compactModelName } from "../../lib/model-compact-name.ts";
import { listen } from "../../lib/reactive/listener.ts";
import type { SessionMethodAccess } from "../../lib/session-method-access.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { childSessionListQuery } from "../../lib/sessions/child-session-data.ts";
import type { SessionCapability, SessionMessageSubscription } from "../../lib/sessions/index.ts";
import {
  areUiSessionKeysEquivalent,
  normalizeAgentId,
  parseAgentSessionKey,
  resolveUiConversationIdentity,
  resolveUiSessionRowAgentId,
} from "../../lib/sessions/session-key.ts";
import {
  parseSessionChangedEvent,
  sessionChangedSnapshots,
} from "../../lib/sessions/session-row-reconcile.ts";
import type { SessionConnectionScope, SessionRowTarget } from "../../lib/sessions/session-types.ts";
import { requestChatAbort } from "./chat-abort-request.ts";
import { requestSharedHistory } from "./chat-history-request.ts";
import { historySessionId, isHistoryCursor } from "./chat-history-snapshot.ts";
import { readChatSessionActionAccess } from "./chat-session-action-access.ts";
import { isSubagentsPanelSession } from "./chat-spawned-subagent.ts";
import { selectActivityHeadline } from "./components/chat-activity-headline-selection.ts";
import {
  readSubagentActivitySnapshot,
  readSubagentToolEvent,
  subagentToolCallCount,
  type SubagentActivitySnapshot,
} from "./subagents-panel-activity.ts";
import {
  SubagentsPanelChildren,
  type SubagentsPanelChildrenSnapshot,
  type SubagentsPanelDepths,
} from "./subagents-panel-children.ts";
import { buildToolStreamIdentity, toolStreamIdentityRunId } from "./tool-stream-identity.ts";

const MAX_RETAINED_CALLS = 1024;

// One invalidation token per client also covers panels opened during the fresh read.
const historyRevisions = new WeakMap<GatewayBrowserClient, string>();
// Gateway frames carry a per-connection sequence. Unsequenced transports
// still deliver the same publication payload to all of their consumers.
const unsequencedChanges = new WeakMap<object, number>();
let nextChange = 0;
function historyRevision(event: GatewayEventFrame): string {
  if (event.seq !== undefined) {
    return `seq:${event.seq}`;
  }
  const change = asOptionalRecord(event.payload) ?? event;
  let id = unsequencedChanges.get(change);
  if (id === undefined) {
    id = ++nextChange;
    unsequencedChanges.set(change, id);
  }
  return `change:${id}`;
}

export type SubagentsPanelRow = {
  session: GatewaySessionRow;
  modelLabel?: string;
  /** Visible beside the provider's mark; `modelLabel` stays the title and accessible name. */
  modelCompactLabel?: string;
  modelProvider?: string;
  depth?: number;
  callCount?: { count: number; exact: boolean };
  activity?: string;
  toolDisplayName?: string;
  canStop: boolean;
  stopping: boolean;
  stopAccess: SessionMethodAccess;
};

export type SubagentsPanelInput = {
  sessionKey: string;
  agentId: string;
  presented: boolean;
  includeDescendants?: boolean;
  mobile?: boolean;
};

type DetailConfirmation = {
  settled: boolean;
  invalidated?: boolean;
  requestedCover?: boolean;
  session?: GatewaySessionRow | null;
  targets: SessionRowTarget[];
  anchor?: string;
  outside?: boolean;
};

type Metrics = SubagentActivitySnapshot & {
  sessionId?: string;
  parentKey?: string;
  history: "unread" | "ready" | "failed";
  countOnly?: Set<string>;
  liveToolObserved: boolean;
  preparedCalls: Set<string>;
  unidentifiedCall: boolean;
};

function runIdentity(row: GatewaySessionRow): string {
  return JSON.stringify([row.sessionId, row.lastRunId, row.activeRunIds, row.status]);
}

export class SubagentsPanelData {
  rows: readonly SubagentsPanelRow[] = [];
  nativeSnapshot: NativeSubagentsSnapshot | undefined;
  nativeError: string | null = null;
  loading = false;
  private failure: { kind: "read" | "stop"; message: string } | null = null;
  // A stopped child's partial is saved after the Stop answers; a failed save arrives as its event.
  private saveFailure: string | null = null;
  private readonly stoppedRunIds = new Set<string>();
  get error(): string | null {
    return this.failure?.message ?? this.saveFailure;
  }
  get readError(): string | null {
    return this.failure?.kind === "read" ? this.failure.message : null;
  }
  get stopError(): string | null {
    return (this.failure?.kind === "stop" ? this.failure.message : null) ?? this.saveFailure;
  }
  readResult: Promise<void> = Promise.resolve();
  private readCompletion: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  private lifetime = Promise.withResolvers<void>();
  get retired(): Promise<void> {
    return this.lifetime.promise;
  }
  hasResult = false;
  nextPageView: SubagentsPanelChildrenSnapshot["nextPageView"];
  get hasMore(): boolean {
    return this.nextPageView !== undefined;
  }
  pageError: string | null = null;
  private rosterComplete = false;
  get hasCompleteRoster(): boolean {
    const check = this.missingInspection;
    return (
      this.rosterComplete &&
      (!check || Boolean(this.inspectedKey && this.detailAbsent(this.inspectedKey)))
    );
  }
  loadingMore = false;

  private input: SubagentsPanelInput | null = null;
  private scope: ReturnType<SessionCapability["captureConnectionScope"]> = null;
  private children: SubagentsPanelChildren | null = null;
  private hiddenPages?: { scope: SessionConnectionScope; depths: SubagentsPanelDepths };
  private readonly placements = new Map<string, SubagentsPanelChildrenSnapshot["rows"][number]>();
  private generation = 0;
  private nativeRead: Promise<void> | null = null;
  private nativeRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private sessions: GatewaySessionRow[] = [];
  private metrics = new Map<string, Metrics>();
  private inspectedKey: string | null = null;
  private inspectedAgentId?: string;
  private missingInspection?: DetailConfirmation;
  private metricsRead?: { metrics: Metrics; controller: AbortController };
  private stopping = new Set<string>();
  private readonly messageSubscriptions = new Map<string, Set<SessionMessageSubscription>>();
  private readonly narrationSource: Pick<
    SessionCapability,
    "subscribeMessages" | "unsubscribeMessages"
  >;
  private readonly narration = createStandaloneSidebarNarration();
  private readonly unsubscribe: Array<() => void>;
  private readonly visibilityDocument = globalThis.document;
  private readonly stopVisibility: (() => void) | undefined;

  constructor(
    private readonly context: ApplicationContext,
    private readonly changed: () => void,
  ) {
    this.narrationSource = {
      subscribeMessages: async (key, options) => {
        const generation = this.generation;
        const subscription = await context.sessions.subscribeMessages(key, options);
        if (this.current(generation)) {
          const subscriptions = this.messageSubscriptions.get(key) ?? new Set();
          subscriptions.add(subscription);
          this.messageSubscriptions.set(key, subscriptions);
          this.readMetrics();
        }
        return subscription;
      },
      unsubscribeMessages: async (subscription) => {
        for (const [key, subscriptions] of this.messageSubscriptions) {
          if (subscriptions.delete(subscription) && subscriptions.size === 0) {
            this.messageSubscriptions.delete(key);
            const metrics = this.metrics.get(key);
            const row = this.sessions.find((session) => session.key === key);
            if (metrics && row && isSessionRunStateActive(row)) {
              this.endMetricCoverage(metrics);
              this.publish();
            }
          }
        }
        await context.sessions.unsubscribeMessages(subscription);
      },
    };
    // Until disposal, keep rows synchronous and retire connection scopes before observer events.
    this.unsubscribe = [
      this.narration.subscribe(() => this.publish()),
      context.gateway.subscribe(() => {
        this.reconcile();
        this.publish();
      }),
      context.gateway.subscribeEvents((event) => this.handleEvent(event)),
    ];
    this.stopVisibility = this.visibilityDocument
      ? listen(this.visibilityDocument, "visibilitychange", () => this.reconcile())
      : undefined;
  }

  sync(input: SubagentsPanelInput): void {
    const parentChanged =
      input.sessionKey !== this.input?.sessionKey ||
      normalizeAgentId(input.agentId) !== normalizeAgentId(this.input?.agentId);
    const changed =
      parentChanged ||
      Boolean(input.mobile) !== Boolean(this.input?.mobile) ||
      Boolean(input.includeDescendants) !== Boolean(this.input?.includeDescendants);
    if (!changed && input.presented === this.input?.presented) {
      return;
    }
    this.input = input;
    if (parentChanged) {
      this.inspectedKey = null;
    }
    if (changed) {
      this.retire();
    }
    this.reconcile();
  }

  private reconcile(): void {
    if (this.disposed) {
      return;
    }
    const visible = this.input?.presented && this.visibilityDocument?.visibilityState !== "hidden";
    const scope = visible ? this.context.sessions.captureConnectionScope() : null;
    if (!scope || !this.input?.sessionKey) {
      this.retire(!visible);
      this.publish();
      return;
    }
    if (this.scope && !this.context.sessions.isConnectionScopeCurrent(this.scope)) {
      this.retire();
    }
    if (this.children) {
      return;
    }
    this.scope = scope;
    const generation = this.generation;
    this.loading = true;
    this.failure = null;
    this.syncReadCompletion();
    const saved = this.hiddenPages;
    this.hiddenPages = undefined;
    this.children = new SubagentsPanelChildren(this.context.sessions, {
      revealedDepths:
        saved && this.context.sessions.isConnectionScopeCurrent(saved.scope)
          ? saved.depths
          : undefined,
      query: this.childQuery(this.input),
      includeDescendants: this.input.includeDescendants === true,
      isCurrent: () => this.current(generation),
      changed: (snapshot) => this.applyList(snapshot),
    });
    this.children.start();
    void this.readNative();
  }

  private childQuery(input: SubagentsPanelInput) {
    const parent = resolveUiConversationIdentity(
      {
        assistantAgentId: input.agentId,
        agentsList: this.context.agents.state.agentsList,
        hello: this.context.gateway.snapshot.hello,
      },
      input.sessionKey,
      input.agentId,
    );
    return {
      ...childSessionListQuery(parent.sessionKey),
      // Global aliases require their physical agent scope. Canonical parents
      // must retain children spawned on other configured agents.
      ...(parent.sessionKey === "global" ? { agentId: parent.agentId } : {}),
    };
  }

  async retryPage(): Promise<void> {
    await this.children?.retryPage();
  }

  async loadMore(): Promise<void> {
    await this.children?.loadMore();
  }

  async refresh(): Promise<void> {
    const generation = this.generation;
    if (!this.current(generation)) {
      return;
    }
    if (this.missingInspection?.settled) {
      this.missingInspection = undefined;
    }
    const inspected = this.inspectedKey === null ? undefined : this.metrics.get(this.inspectedKey);
    if (inspected?.history === "failed") {
      inspected.history = "unread";
      this.readMetrics();
    }
    this.failure = null;
    await Promise.all([this.children?.refresh() ?? Promise.resolve(), this.readNative()]);
    if (this.current(generation)) {
      this.checkInspectedMembership();
    }
  }

  private readNative(): Promise<void> {
    const { input, scope, generation } = this;
    if (this.nativeRead || !input || !scope || !this.current(generation)) {
      return this.nativeRead ?? Promise.resolve();
    }
    clearTimeout(this.nativeRefreshTimer);
    const query = this.childQuery(input);
    const pending = Promise.resolve().then(async () => {
      try {
        if (!this.current(generation)) {
          return;
        }
        const result = await scope.client.request<{
          session: GatewaySessionRow | null;
          nativeSubagents?: NativeSubagentsSnapshot;
        }>("sessions.describe", {
          key: query.spawnedBy,
          ...(query.agentId ? { agentId: query.agentId } : {}),
          includeNativeSubagents: true,
        });
        if (!this.current(generation)) {
          return;
        }
        // Parent authorization and native generation are owned by this read.
        // Absence is not a saved-history assertion and never creates sessions.
        this.nativeSnapshot = result.session ? result.nativeSubagents : undefined;
        this.nativeError = null;
        this.changed();
      } catch (error: unknown) {
        if (this.current(generation)) {
          this.nativeSnapshot = undefined;
          this.nativeError = formatUiError(error);
          this.changed();
        }
      } finally {
        if (this.nativeRead === pending) {
          this.nativeRead = null;
          if (this.current(generation)) {
            // Completion-paced and non-overlapping; hidden/disconnected owners retire.
            this.nativeRefreshTimer = setTimeout(() => void this.readNative(), 5_000);
          }
        }
      }
    });
    this.nativeRead = pending;
    return pending;
  }

  private applyList(snapshot: SubagentsPanelChildrenSnapshot): void {
    this.loading = snapshot.loading;
    this.failure = snapshot.error ? { kind: "read", message: snapshot.error } : null;
    this.hasResult = snapshot.hasResult;
    this.nextPageView = snapshot.nextPageView;
    this.pageError = snapshot.pageError;
    this.rosterComplete = snapshot.hasCompleteRoster;
    this.loadingMore = snapshot.loadingMore;
    this.syncReadCompletion();
    const sampledAt = Date.now();
    const previous = new Map(this.sessions.map((row) => [row.key, row]));
    this.placements.clear();
    this.sessions = snapshot.rows.map((placement) => {
      const row = placement.session;
      this.placements.set(row.key, placement);
      const held = previous.get(row.key);
      const sameRun = held && runIdentity(held) === runIdentity(row);
      const metrics = this.metrics.get(row.key);
      if (metrics) {
        metrics.parentKey = placement.parentKey;
      }
      if (!sameRun && metrics) {
        if (row.sessionId && row.sessionId === metrics.sessionId) {
          // Call counts span runs of the same transcript; the current step does not.
          this.endMetricCoverage(metrics);
          if (!held?.activeRunIds?.some((id) => row.activeRunIds?.includes(id))) {
            metrics.unidentifiedCall = false;
          }
        } else {
          this.metrics.delete(row.key);
        }
      }
      const sameSample = sameRun && held.runtimeMs === row.runtimeMs;
      return Object.assign({}, row, {
        agentId: resolveUiSessionRowAgentId(row, this.input?.agentId ?? "main"),
        runtimeSampledAt:
          row.runtimeSampledAt ?? (sameSample ? held.runtimeSampledAt : undefined) ?? sampledAt,
      });
    });
    // A settling child can leave Working before the same branch publishes Finished.
    for (const [key, metrics] of this.metrics) {
      if (
        !this.placements.has(key) &&
        (snapshot.error || !this.children?.isRevalidating(metrics.parentKey))
      ) {
        this.metrics.delete(key);
      }
    }
    this.checkInspectedMembership();
    this.syncNarration();
    this.publish();
    this.readMetrics();
  }

  private syncNarration(): void {
    this.narration.sync({
      enabled: Boolean(this.input?.presented && this.scope),
      connected: Boolean(this.context.sessions.captureConnectionScope()),
      connectionIdentity: this.context.gateway.snapshot.hello,
      source: this.narrationSource,
      rows: this.sessions.map((row) => ({
        key: row.key,
        hasActiveRun: isSessionRunStateActive(row),
        startedAt: row.startedAt,
        updatedAt: row.updatedAt,
      })),
      openSessionKey: this.input?.mobile ? "" : (this.inspectedKey ?? ""),
      agentId: this.input?.agentId ?? "main",
    });
  }

  inspect(sessionKey: string | null, agentId?: string): void {
    const agent = sessionKey
      ? normalizeAgentId(
          agentId ?? parseAgentSessionKey(sessionKey)?.agentId ?? this.input?.agentId ?? "main",
        )
      : undefined;
    if (this.inspectedKey !== sessionKey || this.inspectedAgentId !== agent) {
      this.inspectedKey = sessionKey;
      this.inspectedAgentId = agent;
      this.missingInspection = undefined;
      this.checkInspectedMembership();
      const metrics = sessionKey ? this.metrics.get(sessionKey) : undefined;
      if (metrics?.history === "failed") {
        metrics.history = "unread";
      }
      this.syncNarration();
      this.readMetrics();
    }
  }

  confirmedDetailDeletion(key: string, agentId?: string): boolean {
    if (key !== this.inspectedKey || !this.current(this.generation)) {
      return false;
    }
    const check = this.missingInspection;
    const row =
      this.placements.get(key)?.session ??
      (check?.settled && !check.invalidated ? check.session : undefined);
    // An off-page key can already name a successor while its descriptor is pending.
    if (!row?.sessionId) {
      return false;
    }
    const owner = resolveUiSessionRowAgentId(row, agentId ?? this.input?.agentId ?? "main");
    return (
      this.context.sessions.deletionState(key, owner) === "confirmed" &&
      this.context.sessions.deletionState(key, owner, row.sessionId) === "confirmed"
    );
  }

  detailAbsent(key: string): boolean {
    if (this.inspectedKey !== key) {
      return false;
    }
    if (this.confirmedDetailDeletion(key)) {
      return true;
    }
    const check = this.missingInspection;
    if (!check?.settled || check.invalidated || check.session === undefined) {
      return false;
    }
    if (
      check.session === null ||
      check.session.archived ||
      !isSubagentsPanelSession(check.session)
    ) {
      return true;
    }
    // A disappearing coordinator can still be waiting on its covering branch read.
    return (
      check.outside === true &&
      !check.targets.some(({ key: parent }) => this.children?.awaitsBranchAbsence(parent))
    );
  }

  private async readInspectionTarget(
    target: SessionRowTarget,
    scope: SessionConnectionScope,
    current: () => boolean,
  ) {
    try {
      return (await this.context.sessions.describe(target, { client: scope.client, refresh: true }))
        .session;
    } catch (error) {
      if (isGatewayAccessDeniedError(error)) {
        return null;
      }
      if (
        current() &&
        error instanceof GatewayProtocolRequestError &&
        error.gatewayCode === ErrorCodes.INVALID_REQUEST
      ) {
        // A hidden descriptor shares INVALID_REQUEST with malformed requests.
        // Exact discovery filters by visibility and distinguishes a missing key.
        const result = await scope.client
          .request<SessionsResolveResult>("sessions.resolve", {
            reference: { key: target.key },
            agentId: target.agentId,
            includeGlobal: true,
            includeUnknown: true,
            allowMissing: true,
          })
          .catch(() => undefined);
        if (result?.ok === false && !result.candidates?.length) {
          return null;
        }
      }
      return undefined;
    }
  }

  private async confirmInspection(
    check: DetailConfirmation,
    scope: SessionConnectionScope,
    current: () => boolean,
  ) {
    const input = this.input;
    if (!input) {
      return;
    }
    const root = this.childQuery(input);
    let uncertain = false;
    // Walk only this inspection's unknown physical owners; a repeated target closes a cycle.
    const add = (key: string, agentId: string) => {
      if (
        !check.targets.some(
          (target) => target.agentId === agentId && areUiSessionKeysEquivalent(target.key, key),
        )
      ) {
        check.targets.push({ key, agentId });
      }
    };
    for (const target of check.targets) {
      if (!current()) {
        return;
      }
      const session = await this.readInspectionTarget(target, scope, current);
      if (!current()) {
        return;
      }
      if (target === check.targets[0]) {
        check.session = session;
      }
      if (session === undefined) {
        uncertain = true;
        continue;
      }
      if (session === null || session.archived || !isSubagentsPanelSession(session)) {
        continue;
      }
      const parents = session.childOwnerSessionKeys ?? [
        session.controlOwnerSessionKey ?? session.spawnedBy,
        session.parentSessionKey,
      ];
      if (!session.childOwnerSessionKeys && !parents.some(Boolean)) {
        uncertain = true;
      }
      for (const parent of parents) {
        if (!parent) {
          continue;
        }
        const agent =
          parseAgentSessionKey(parent)?.agentId ??
          resolveUiSessionRowAgentId(session, target.agentId);
        if (
          areUiSessionKeysEquivalent(parent, root.spawnedBy) &&
          (!root.agentId || root.agentId === agent)
        ) {
          check.anchor = root.spawnedBy;
          return;
        }
        if (input.includeDescendants) {
          const placed = this.placements.get(parent);
          if (placed && resolveUiSessionRowAgentId(placed.session, input.agentId) === agent) {
            check.anchor = parent;
            return;
          }
          add(parent, agent);
        }
      }
    }
    check.outside = !uncertain;
  }

  private checkInspectedMembership(): void {
    const key = this.inspectedKey;
    const agentId = this.inspectedAgentId;
    if (!key || !agentId || !this.scope) {
      return;
    }
    if (this.placements.has(key)) {
      this.missingInspection = undefined;
      return;
    }
    if (this.readError || !this.hasResult) {
      return;
    }
    const previous = this.missingInspection;
    const anchor = previous?.anchor;
    if (
      previous &&
      (!anchor ||
        !this.input ||
        areUiSessionKeysEquivalent(anchor, this.childQuery(this.input).spawnedBy) ||
        this.placements.has(anchor))
    ) {
      if (previous.settled && anchor && !previous.requestedCover && this.children) {
        // Mark before starting reads: a synchronous window publication can reenter here.
        previous.requestedCover = true;
        if (!this.children.repairMissingChild(anchor, this.placements.get(anchor)?.parentKey)) {
          previous.requestedCover = false;
        }
      }
      return;
    }
    const check: DetailConfirmation = {
      settled: false,
      targets: [{ key, agentId }],
    };
    this.missingInspection = check;
    const generation = this.generation;
    const current = () => this.current(generation) && this.missingInspection === check;
    void this.confirmInspection(check, this.scope, () => current() && !check.invalidated).finally(
      () => {
        if (!current()) {
          return;
        }
        check.settled = true;
        if (check.invalidated) {
          this.missingInspection = undefined;
        }
        this.checkInspectedMembership();
        this.changed();
      },
    );
  }

  private endMetricCoverage(metrics: Metrics): void {
    if (this.metricsRead?.metrics === metrics) {
      this.metricsRead.controller.abort();
      this.metricsRead = undefined;
    }
    metrics.countOnly = new Set(metrics.calls.keys());
    metrics.preparedCalls.clear();
    metrics.tool = undefined;
    metrics.liveToolObserved = false;
    metrics.complete = false;
    metrics.history = "unread";
  }

  private metricsFor(row: GatewaySessionRow): Metrics {
    const key = row.key;
    const held = this.metrics.get(key);
    if (held) {
      return held;
    }
    const metrics: Metrics = {
      sessionId: row.sessionId,
      parentKey: this.placements.get(key)?.parentKey,
      calls: new Map(),
      complete: false,
      history: "unread",
      liveToolObserved: false,
      preparedCalls: new Set(),
      unidentifiedCall: false,
    };
    this.metrics.set(key, metrics);
    return metrics;
  }

  private readMetrics(): void {
    const row =
      this.inspectedKey && !this.input?.mobile
        ? this.sessions.find((candidate) => candidate.key === this.inspectedKey)
        : undefined;
    const metrics = row && this.metricsFor(row);
    if (this.metricsRead) {
      if (this.metricsRead.metrics === metrics) {
        return;
      }
      this.metricsRead.controller.abort();
      this.metricsRead = undefined;
    }
    if (
      !row ||
      !metrics ||
      metrics.history !== "unread" ||
      !this.scope ||
      !this.current(this.generation) ||
      (isSessionRunStateActive(row) && !this.messageSubscriptions.has(row.key))
    ) {
      return;
    }
    const generation = this.generation;
    const scope = this.scope;
    const controller = new AbortController();
    this.metricsRead = { metrics, controller };
    const current = () =>
      !controller.signal.aborted &&
      this.current(generation) &&
      this.metrics.get(row.key) === metrics;
    const previous = new Map(metrics.calls);
    const requestKey = JSON.stringify([
      "subagent-panel",
      row.key,
      row.sessionId,
      historyRevisions.get(scope.client),
    ]);
    void requestSharedHistory(
      null,
      scope.client,
      requestKey,
      "chat.history",
      row.key,
      row.agentId,
      this,
      { isCurrent: current, signal: controller.signal },
    )
      .then((history) => {
        if (
          !current() ||
          isHistoryCursor(history) ||
          !row.sessionId ||
          historySessionId(history) !== row.sessionId
        ) {
          return;
        }
        const snapshot = readSubagentActivitySnapshot(history);
        // A complete persisted page can still carry only a byte-bounded suffix of live events.
        const fullPage = snapshot.complete && !history.inFlightRun;
        snapshot.complete = fullPage && snapshot.calls.size <= MAX_RETAINED_CALLS;
        for (const id of snapshot.calls.keys()) {
          if (snapshot.calls.size <= MAX_RETAINED_CALLS) {
            break;
          }
          snapshot.calls.delete(id);
        }
        let countOnly: Set<string> | undefined;
        for (const [id, item] of metrics.calls) {
          const recorded = snapshot.calls.get(id);
          if (!recorded) {
            const stale = metrics.countOnly?.has(id);
            if (
              stale &&
              fullPage &&
              !row.activeRunIds?.includes(toolStreamIdentityRunId(id) ?? "")
            ) {
              continue;
            }
            if (snapshot.calls.size >= MAX_RETAINED_CALLS) {
              snapshot.complete = false;
              continue;
            }
            snapshot.calls.set(id, item);
            if (stale) {
              (countOnly ??= new Set()).add(id);
              snapshot.complete = false;
            }
            continue;
          }
          // History owns the label unless this inspector saw a new update while waiting.
          if (previous.get(id) !== item && (recorded.phase !== "end" || item.phase === "end")) {
            const prepared = metrics.preparedCalls.has(id);
            const update = readSubagentToolEvent(
              prepared ? "item" : "tool",
              prepared ? item : { ...item, phase: item.phase === "end" ? "result" : item.phase },
              recorded,
            );
            if (update) {
              snapshot.calls.set(id, update);
            }
          }
        }
        metrics.preparedCalls.clear();
        metrics.calls = snapshot.calls;
        metrics.countOnly = countOnly;
        metrics.complete = snapshot.complete && !metrics.unidentifiedCall;
        metrics.tool = snapshot.tool;
        metrics.history = "ready";
      })
      .catch(() => {
        // Counts are optional. A new inspection or explicit refresh may retry.
      })
      .finally(() => {
        if (this.metricsRead?.controller !== controller) {
          return;
        }
        this.metricsRead = undefined;
        if (current()) {
          if (metrics.history !== "ready") {
            metrics.history = "failed";
          }
          this.publish();
        }
      });
  }

  private handleEvent(event: GatewayEventFrame): void {
    if (!this.current(this.generation)) {
      return;
    }
    if (event.event === "chat") {
      const payload = asOptionalRecord(event.payload);
      if (
        payload?.state === "error" &&
        payload.stopReason === "aborted-partial-persistence-failed" &&
        typeof payload.runId === "string" &&
        typeof payload.errorMessage === "string" &&
        this.stoppedRunIds.delete(payload.runId)
      ) {
        this.saveFailure = payload.errorMessage;
        this.publish();
      }
      return;
    }
    if (event.event === "sessions.changed") {
      const info = parseSessionChangedEvent(event.payload)?.[0];
      const inspected = this.inspectedKey;
      const envelope = asOptionalRecord(event.payload);
      const targets = this.missingInspection?.targets ?? [];
      const coversAgent = (agent: string, changed: unknown) =>
        typeof changed !== "string" || normalizeAgentId(changed) === normalizeAgentId(agent);
      if (
        inspected &&
        !this.placements.has(inspected) &&
        ((!info &&
          envelope &&
          targets.some((target) => coversAgent(target.agentId, envelope.agentId))) ||
          sessionChangedSnapshots(event.payload).some((payload) => {
            const changed = parseSessionChangedEvent(payload)?.[0];
            return (
              changed &&
              !changed.isAncestorReference &&
              targets.some(
                (target) =>
                  areUiSessionKeysEquivalent(target.key, changed.key) &&
                  coversAgent(target.agentId, changed.agentId),
              )
            );
          }))
      ) {
        // A selected off-page row has no window publication to repair its descriptor.
        // Changes during its exact read coalesce into one following read.
        if (this.missingInspection && !this.missingInspection.settled) {
          this.missingInspection.invalidated = true;
        } else {
          this.missingInspection = undefined;
          this.checkInspectedMembership();
        }
      }
      if (info && ["reset", "rewind", "branch-switch", "compact"].includes(info.reason ?? "")) {
        const row = this.sessions.find((candidate) =>
          areUiSessionKeysEquivalent(candidate.key, info.key),
        );
        if (row && this.scope) {
          historyRevisions.set(this.scope.client, historyRevision(event));
          this.metrics.delete(row.key);
          this.readMetrics();
          this.publish();
        }
      }
      return;
    }
    if (event.event !== "agent" && event.event !== "session.tool") {
      return;
    }
    const payload = asOptionalRecord(event.payload);
    const stream = payload?.stream;
    if (stream !== "tool" && stream !== "item" && stream !== "lifecycle") {
      return;
    }
    if (stream === "item" && asOptionalRecord(payload?.data)?.kind !== "tool") {
      return;
    }
    if (typeof payload?.sessionKey !== "string" || typeof payload.runId !== "string") {
      return;
    }
    const sessionKey = payload.sessionKey;
    const runId = payload.runId;
    const row = this.sessions.find(
      (candidate) =>
        areUiSessionKeysEquivalent(candidate.key, sessionKey) &&
        candidate.activeRunIds?.includes(runId) &&
        (typeof payload.agentId !== "string" ||
          normalizeAgentId(payload.agentId) === candidate.agentId),
    );
    if (!row) {
      return;
    }
    if (stream === "lifecycle") {
      this.narration.handleEvent(event);
      return;
    }
    const metrics = this.metricsFor(row);
    const fallback =
      !metrics.liveToolObserved && metrics.tool && !this.narration.read().tools.has(row.key);
    const activity = readSidebarToolActivity(stream, payload.data, metrics.tool);
    if (activity !== undefined) {
      metrics.liveToolObserved = true;
    }
    this.narration.handleEvent(event);
    const data = asOptionalRecord(payload.data);
    const callId = data?.toolCallId;
    const callIdentity =
      typeof callId === "string" ? buildToolStreamIdentity(runId, callId) : undefined;
    const item = readSubagentToolEvent(
      payload.stream,
      payload.data,
      callIdentity && !metrics.countOnly?.has(callIdentity)
        ? metrics.calls.get(callIdentity)
        : undefined,
    );
    if (!item) {
      if (fallback && activity !== undefined && !this.narration.read().tools.has(row.key)) {
        this.publish();
      }
      return;
    }
    metrics.liveToolObserved = true;
    if (!item.toolCallId?.trim()) {
      // An item identity is not an invocation identity. A later promoted frame
      // cannot prove whether it aliases a previously observed call.
      metrics.unidentifiedCall = true;
      metrics.complete = false;
      this.publish();
      return;
    }
    const id = buildToolStreamIdentity(runId, item.toolCallId);
    if (metrics.countOnly?.has(id) && item.suppressChannelProgress) {
      return;
    }
    metrics.countOnly?.delete(id);
    if (metrics.calls.size >= MAX_RETAINED_CALLS && !metrics.calls.has(id)) {
      metrics.complete = false;
    } else {
      if (payload.stream === "item") {
        metrics.preparedCalls.add(id);
      }
      metrics.calls.set(id, item);
    }
    this.publish();
  }

  private publish(): void {
    if (this.disposed) {
      return;
    }
    const tools = this.narration.read().tools;
    this.rows = this.sessions.map((session) => {
      const metrics = this.metrics.get(session.key);
      const active = isSessionRunStateActive(session);
      const tool = active
        ? (tools.get(session.key) ?? (metrics?.liveToolObserved ? undefined : metrics?.tool))
        : undefined;
      const headline =
        active && metrics
          ? selectActivityHeadline(
              [...metrics.calls]
                .filter(([identity, item]) => {
                  const runId = toolStreamIdentityRunId(identity);
                  return (
                    !metrics.countOnly?.has(identity) &&
                    runId !== undefined &&
                    session.activeRunIds?.includes(runId) &&
                    !item.hideFromChannelProgress &&
                    !item.suppressChannelProgress
                  );
                })
                .map(([, item]) => item),
              new Map(),
            )
          : undefined;
      const stopAccess = readChatSessionActionAccess(this.context.gateway.snapshot, true, {
        session,
        sessionAbortable: true,
      }).abort;
      const activeModel = session.activeModel?.trim();
      const selectedModel = session.model?.trim();
      const fallback =
        activeModel &&
        (activeModel !== selectedModel || session.activeModelProvider !== session.modelProvider);
      const modelLabel = fallback
        ? activeModel
        : session.modelDisplayName?.trim() || selectedModel || undefined;
      const modelProvider = activeModel ? session.activeModelProvider : session.modelProvider;
      return {
        session,
        modelLabel,
        modelCompactLabel:
          modelLabel &&
          compactModelName(
            modelLabel,
            (fallback ? activeModel : selectedModel) ?? "",
            modelProvider,
          ),
        modelProvider,
        depth: this.placements.get(session.key)?.depth ?? 0,
        callCount: metrics ? subagentToolCallCount(metrics) : undefined,
        activity:
          tool?.text ||
          headline?.title ||
          (active &&
          session.observerDigest?.runId &&
          session.activeRunIds?.includes(session.observerDigest.runId)
            ? session.observerDigest.headline.trim() || undefined
            : undefined),
        toolDisplayName: tool ? resolveToolDisplayIdentity(tool.name).label : undefined,
        canStop: active && session.activeRunIds?.length === 1 && stopAccess.allowed,
        stopping: this.stopping.has(session.key),
        stopAccess,
      };
    });
    this.changed();
  }

  async stop(row: SubagentsPanelRow): Promise<void> {
    const session = this.sessions.find(
      (candidate) =>
        candidate.key === row.session.key && candidate.sessionId === row.session.sessionId,
    );
    const runId = row.session.activeRunIds?.length === 1 ? row.session.activeRunIds[0] : undefined;
    const scope = this.scope;
    if (
      !session ||
      !runId ||
      !session.activeRunIds?.includes(runId) ||
      !scope ||
      !this.current(this.generation) ||
      this.stopping.has(session.key)
    ) {
      return;
    }
    const access = readChatSessionActionAccess(this.context.gateway.snapshot, true, {
      session,
      sessionAbortable: true,
    }).abort;
    if (!access.allowed) {
      this.failure = { kind: "stop", message: access.reason };
      this.publish();
      return;
    }
    const generation = this.generation;
    this.stopping.add(session.key);
    this.saveFailure = null;
    this.stoppedRunIds.add(runId);
    this.publish();
    const result = await requestChatAbort(scope.client, {
      sessionKey: session.key,
      agentId: session.agentId,
      runId,
      sessionAbortable: true,
    });
    if (!this.current(generation)) {
      return;
    }
    this.stopping.delete(session.key);
    this.failure = result.ok ? null : { kind: "stop", message: formatUiError(result.error) };
    this.publish();
    if (result.ok) {
      void this.refresh();
    }
  }

  reportStopError(error: unknown): void {
    this.failure = { kind: "stop", message: formatUiError(error) };
    this.publish();
  }

  private syncReadCompletion(): void {
    if (this.loading) {
      if (!this.readCompletion) {
        this.readCompletion = Promise.withResolvers<void>();
        this.readResult = this.readCompletion.promise;
      }
    } else {
      this.readCompletion?.resolve();
      this.readCompletion = null;
    }
  }

  private current(generation: number): boolean {
    return Boolean(
      !this.disposed &&
      generation === this.generation &&
      this.scope &&
      this.context.sessions.isConnectionScopeCurrent(this.scope),
    );
  }

  private retire(hidden = false): void {
    if (
      hidden &&
      this.scope &&
      this.children &&
      this.context.sessions.isConnectionScopeCurrent(this.scope)
    ) {
      const depths = this.children.revealedDepths();
      this.hiddenPages = depths.size ? { scope: this.scope, depths } : undefined;
    } else if (
      !hidden ||
      (this.hiddenPages && !this.context.sessions.isConnectionScopeCurrent(this.hiddenPages.scope))
    ) {
      this.hiddenPages = undefined;
    }
    this.lifetime.resolve();
    this.lifetime = Promise.withResolvers<void>();
    this.readCompletion?.resolve();
    this.readCompletion = null;
    this.readResult = Promise.resolve();
    this.generation += 1;
    this.metricsRead?.controller.abort();
    this.metricsRead = undefined;
    clearTimeout(this.nativeRefreshTimer);
    this.nativeRead = null;
    this.nativeSnapshot = undefined;
    this.nativeError = null;
    this.children?.dispose();
    this.children = null;
    this.placements.clear();
    this.scope = null;
    this.missingInspection = undefined;
    this.sessions = [];
    this.metrics.clear();
    this.stopping.clear();
    this.stoppedRunIds.clear();
    this.saveFailure = null;
    this.messageSubscriptions.clear();
    this.loading = false;
    this.hasResult = false;
    this.nextPageView = undefined;
    this.pageError = null;
    this.rosterComplete = false;
    this.loadingMore = false;
    this.failure = null;
    this.syncNarration();
  }

  dispose(): void {
    this.disposed = true;
    this.retire();
    this.narration.disconnect();
    for (const unsubscribe of this.unsubscribe) {
      unsubscribe();
    }
    this.stopVisibility?.();
  }
}
