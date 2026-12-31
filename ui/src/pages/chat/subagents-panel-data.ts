import { readMissingScopeErrorDetails } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  NativeSubagentsSnapshot,
  SubagentRecoveryAction,
  SubagentRecoveryResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { createStandaloneSidebarNarration } from "../../components/app-sidebar-session-narration.ts";
import { readSidebarToolActivity } from "../../components/sidebar-tool-activity.ts";
import { t } from "../../i18n/index.ts";
import { resolveToolDisplayIdentity } from "../../lib/chat/tool-display-identity.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import { compactModelName } from "../../lib/model-compact-name.ts";
import { listen } from "../../lib/reactive/listener.ts";
import type { SessionMethodAccess } from "../../lib/session-method-access.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { childSessionListQuery } from "../../lib/sessions/child-session-data.ts";
import type { SessionCapability, SessionMessageSubscription } from "../../lib/sessions/index.ts";
import {
  areUiSessionKeysEquivalent,
  normalizeAgentId,
  resolveUiConversationIdentity,
  resolveUiSessionRowAgentId,
} from "../../lib/sessions/session-key.ts";
import { readSessionChangedEvent } from "../../lib/sessions/session-row-reconcile.ts";
import type { SessionConnectionScope } from "../../lib/sessions/session-types.ts";
import { requestChatAbort } from "./chat-abort-request.ts";
import { requestSharedHistory } from "./chat-history-request.ts";
import { historySessionId, isHistoryCursor } from "./chat-history-snapshot.ts";
import { readChatSessionActionAccess } from "./chat-session-action-access.ts";
import { selectActivityHeadline } from "./components/chat-activity-headline-selection.ts";
import {
  readSubagentActivitySnapshot,
  readSubagentToolEvent,
  subagentToolCallCount,
  type SubagentActivitySnapshot,
} from "./subagents-panel-activity.ts";
import {
  SubagentsPanelChildren,
  type ChildView,
  type SubagentsPanelChildrenSnapshot,
  type SubagentsPanelDepths,
} from "./subagents-panel-children.ts";
import { SubagentsPanelSelection } from "./subagents-panel-selection.ts";
import { buildToolStreamIdentity, toolStreamIdentityRunId } from "./tool-stream-identity.ts";

const MAX_RETAINED_CALLS = 1024;

const historyRevisions = new WeakMap<GatewayBrowserClient, string>();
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

type SubagentsPanelInput = {
  sessionKey: string;
  agentId: string;
  presented: boolean;
  includeDescendants?: boolean;
  mobile?: boolean;
};

type RecoveryRead = {
  reading?: SessionConnectionScope;
  readError?: string;
  unavailable?: boolean;
};

type Recovery = RecoveryRead & {
  owner: string;
  request: {
    key: string;
    agentId: string;
    parentKey: string;
    sessionId: string;
    lastRunId?: string;
  };
  version: string;
  result?: SubagentRecoveryResult;
  pending?: boolean;
  checks: RecoveryCheck[];
  reason?: string;
};

type RecoveryCheck = RecoveryRead & {
  version: string;
  owner: string;
  request: Recovery["request"];
  operation: SubagentRecoveryAction;
  target: NonNullable<SubagentRecoveryResult["target"]>;
  pending?: { scope: SessionConnectionScope; offer: SubagentRecoveryResult };
  outcome?: SubagentRecoveryResult;
};

function needsRecoveryRecheck({ readError, result }: Recovery): boolean {
  return Boolean(
    readError || (result?.status === "unconfirmed" && (!result.target || !result.operation)),
  );
}

function matchesRecoveryCheck(
  result: Pick<SubagentRecoveryResult, "operation" | "target">,
  check: RecoveryCheck,
): boolean {
  const { target } = result;
  return (
    result.operation === check.operation &&
    target?.runId === check.target.runId &&
    target.taskRunId === check.target.taskRunId &&
    target.generation === check.target.generation &&
    target.createdAt === check.target.createdAt
  );
}

function matchesRecoveryReceipt(result: SubagentRecoveryResult, check: RecoveryCheck): boolean {
  return (
    (result.status === "accepted" || result.status === "rejected") &&
    matchesRecoveryCheck(result, check)
  );
}

type Metrics = SubagentActivitySnapshot & {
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
  nextPageViews: readonly ChildView[] = [];
  get hasMore(): boolean {
    return this.nextPageViews.length > 0;
  }
  pageError: string | null = null;
  get hasCompleteRoster(): boolean {
    return this.selection.complete;
  }
  loadingMore = false;
  readonly selection: SubagentsPanelSelection;
  recovery?: Recovery;
  private readonly unresolved = new Set<RecoveryCheck>();
  private recoveryAccount?: string;
  private readonly transferring = new Map<string, { row: GatewaySessionRow; parentKey: string }>();
  private hiddenPages?: { scope: SessionConnectionScope; depths: SubagentsPanelDepths };

  private input: SubagentsPanelInput | null = null;
  private scope: ReturnType<SessionCapability["captureConnectionScope"]> = null;
  private children: SubagentsPanelChildren | null = null;
  private readonly depths = new Map<string, number>();
  private generation = 0;
  private nativeRead: Promise<void> | null = null;
  private nativeRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private sessions: GatewaySessionRow[] = [];
  private metrics = new Map<string, Metrics>();
  private inspectedKey: string | null = null;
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
    this.selection = new SubagentsPanelSelection(context.sessions, () => {
      this.syncRecovery();
      changed();
    });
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
      this.unresolved.clear();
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
    const account = JSON.stringify([scope.client.gatewayUrl, scope.client.recoveryScope]);
    if (this.recoveryAccount !== account) {
      this.unresolved.clear();
      this.recoveryAccount = account;
    }
    this.scope = scope;
    const generation = this.generation;
    this.loading = true;
    this.failure = null;
    this.syncReadCompletion();
    const saved = this.hiddenPages;
    this.hiddenPages = undefined;
    const query = this.childQuery(this.input);
    this.children = new SubagentsPanelChildren(this.context.sessions, {
      revealedDepths:
        saved && this.context.sessions.isConnectionScopeCurrent(saved.scope)
          ? saved.depths
          : undefined,
      query,
      includeDescendants: this.input.includeDescendants === true,
      isCurrent: () => this.current(generation),
      changed: (snapshot) => this.applyList(snapshot),
    });
    this.selection.attach(
      {
        agentId: this.input.agentId,
        includeDescendants: this.input.includeDescendants === true,
        query,
      },
      scope,
      this.children,
    );
    this.children.start();
    void this.readNative();
  }

  async retryPage(): Promise<void> {
    await this.children?.retryPage();
  }
  async loadMore(view: ChildView): Promise<void> {
    await this.children?.loadMore(view);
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
      ...(parent.sessionKey === "global" ? { subagentRequesterAgentId: parent.agentId } : {}),
    };
  }

  async refresh(): Promise<void> {
    const generation = this.generation;
    if (!this.current(generation)) {
      return;
    }
    const inspected = this.inspectedKey === null ? undefined : this.metrics.get(this.inspectedKey);
    if (inspected?.history === "failed") {
      inspected.history = "unread";
      this.readMetrics();
    }
    this.failure = null;
    await Promise.all([this.children?.refresh() ?? Promise.resolve(), this.readNative()]);
    if (this.current(generation)) {
      this.selection.refresh();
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
          ...(query.subagentRequesterAgentId ? { agentId: query.subagentRequesterAgentId } : {}),
          includeNativeSubagents: true,
        });
        if (!this.current(generation)) {
          return;
        }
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
            this.nativeRefreshTimer = setTimeout(() => void this.readNative(), 5_000);
          }
        }
      }
    });
    this.nativeRead = pending;
    return pending;
  }

  private previousRows(snapshot: SubagentsPanelChildrenSnapshot): Map<string, GatewaySessionRow> {
    const previous = new Map(this.sessions.map((row) => [row.key, row]));
    for (const [key, held] of this.transferring) {
      previous.set(key, held.row);
    }
    const present = new Set(snapshot.rows.map(({ session }) => session.key));
    for (const [key, row] of previous) {
      const held = this.transferring.get(key);
      if (!present.has(key) && !snapshot.error) {
        const parentKey = held?.parentKey ?? this.selection.parentOf(key);
        if (row.sessionId && parentKey && this.children?.isRevalidating(parentKey)) {
          if (!held) {
            this.transferring.set(key, { row, parentKey });
          }
          previous.delete(key);
          continue;
        }
      }
      this.transferring.delete(key);
    }
    return previous;
  }

  private applyList(snapshot: SubagentsPanelChildrenSnapshot): void {
    const previous = this.previousRows(snapshot);
    this.selection.accept(snapshot);
    this.syncRecovery();
    this.nextPageViews = snapshot.nextPageViews;
    this.pageError = snapshot.pageError;
    this.loadingMore = snapshot.loadingMore;
    this.loading = snapshot.loading;
    this.failure = snapshot.error ? { kind: "read", message: snapshot.error } : null;
    this.hasResult = snapshot.hasResult;
    this.syncReadCompletion();
    const sampledAt = Date.now();
    this.depths.clear();
    this.sessions = snapshot.rows.map(({ session: row, depth }) => {
      this.depths.set(row.key, depth);
      const held = previous.get(row.key);
      previous.delete(row.key);
      const sameRun = held && runIdentity(held) === runIdentity(row);
      if (!sameRun) {
        const metrics = this.metrics.get(row.key);
        if (metrics && row.sessionId && row.sessionId === held?.sessionId) {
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
    for (const removedKey of previous.keys()) {
      this.metrics.delete(removedKey);
    }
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

  inspect(key: string | null): void {
    if (this.inspectedKey !== key) {
      this.inspectedKey = key;
      const metrics = key ? this.metrics.get(key) : undefined;
      if (metrics?.history === "failed") {
        metrics.history = "unread";
      }
      this.syncNarration();
      this.readMetrics();
    }
  }

  private syncRecovery(): void {
    const selected = this.selection.target;
    const row = this.selection.selectedSession;
    const parentKey = this.selection.selectedParentKey;
    if (
      !selected ||
      !this.input ||
      !row?.sessionId ||
      !parentKey ||
      row.key !== selected.key ||
      resolveUiSessionRowAgentId(row, selected.agentId) !== selected.agentId ||
      !this.current(this.generation)
    ) {
      this.recovery = undefined;
      return;
    }
    const request = {
      ...selected,
      parentKey,
      sessionId: row.sessionId,
      ...(row.lastRunId ? { lastRunId: row.lastRunId } : {}),
    };
    const owner = JSON.stringify([
      this.input.sessionKey,
      this.input.agentId,
      parentKey,
      selected.key,
      selected.agentId,
      row.sessionId,
      row.lifecycleRevision,
    ]);
    const version = JSON.stringify([
      owner,
      runIdentity(row),
      row.subagentRunState,
      row.hasActiveSubagentRun,
      row.sharingRole,
      row.yieldWaitReasons,
      row.endedAt,
    ]);
    const previous = this.recovery;
    if (previous?.version === version) {
      return;
    }
    for (const check of this.unresolved) {
      if (check.request.key === request.key && check.owner !== owner) {
        this.unresolved.delete(check);
      }
    }
    const checks = this.checksFor(owner);
    const recovery: Recovery = {
      owner,
      request,
      version,
      checks: previous?.owner === owner && checks.length ? previous.checks : checks,
    };
    this.recovery = recovery;
    for (const check of checks) {
      if (check.pending && !this.context.sessions.isConnectionScopeCurrent(check.pending.scope)) {
        check.pending = undefined;
      }
      if (!check.pending && previous?.owner !== owner) {
        void this.readRecovery(recovery, check);
      }
    }
    const pending = checks.find((check) => check.pending && check.version === version)?.pending;
    if (pending) {
      recovery.pending = true;
      recovery.result = pending.offer;
      return;
    }
    const alreadySubmitted = request.lastRunId
      ? checks.some((check) => check.target.runId === request.lastRunId)
      : row.subagentRunState !== "paused" &&
        !row.yieldWaitReasons?.includes("message") &&
        checks.some((check) => check.version === version);
    if (!alreadySubmitted) {
      void this.readRecovery(recovery);
    }
  }

  private checksFor(owner: string): RecoveryCheck[] {
    return [...this.unresolved].filter((check) => check.owner === owner);
  }

  private trackRecovery(
    recovery: Recovery,
    target: RecoveryCheck["target"],
    operation: SubagentRecoveryAction,
    pending?: RecoveryCheck["pending"],
  ): RecoveryCheck {
    const { owner, request, version } = recovery;
    const check = { owner, request, version, target, operation, pending };
    this.unresolved.add(check);
    recovery.checks = pending ? this.checksFor(owner) : [...recovery.checks, check];
    return check;
  }

  get recoveryOffer() {
    const recovery = this.recovery;
    const result = recovery?.result;
    if (!recovery || result?.status !== "available" || !result.target || !result.actions.length) {
      return undefined;
    }
    const blocked = recovery.checks.some(
      (check) =>
        check.target.runId === result.target?.runId &&
        (!check.outcome || check.outcome.status === "accepted"),
    );
    return recovery.pending || !blocked ? result : undefined;
  }

  get recoveryFeedback() {
    const recovery = this.recovery;
    if (!recovery) {
      return undefined;
    }
    const checks = recovery.checks.filter((check) => !check.pending && !check.outcome);
    const unavailable = recovery.unavailable || checks.some((check) => check.unavailable);
    const retry = needsRecoveryRecheck(recovery);
    const messages = recovery.checks.flatMap(({ operation, target, outcome, pending }) => {
      if (pending || (!outcome && checks.length !== 1)) {
        return [];
      }
      const message = !outcome
        ? t("chat.subagentsPanel.recovery.uncertain")
        : outcome.status === "accepted"
          ? t("chat.subagentsPanel.recovery.accepted")
          : formatUiExternalText(outcome.reason, t("chat.subagentsPanel.recovery.refused"));
      return recovery.checks.length === 1
        ? message
        : t("chat.subagentsPanel.recovery.outcome", {
            action: t(`chat.subagentsPanel.recovery.${operation}`),
            generation: String(target.generation),
            message,
          });
    });
    if (checks.length > 1) {
      messages.push(
        t("chat.subagentsPanel.recovery.unconfirmedCount", { count: String(checks.length) }),
      );
    }
    if (recovery.reason && !messages.includes(recovery.reason)) {
      messages.push(recovery.reason);
    }
    return {
      messages,
      error: unavailable
        ? t("sessionsView.actionUnavailable")
        : recovery.readError || checks.find((check) => check.readError)?.readError,
      recheck: !unavailable && (retry || checks.length > 0),
      checking: (!retry || Boolean(recovery.reading)) && checks.every((check) => check.reading),
    };
  }

  private settleRecovery(
    check: RecoveryCheck,
    result: SubagentRecoveryResult,
    submitted?: Recovery,
  ): void {
    if (!this.unresolved.delete(check)) {
      return;
    }
    check.outcome = result;
    const current = this.recovery;
    if (!current || current.owner !== check.owner || !this.current(this.generation)) {
      return;
    }
    if (current.pending && current.result?.target?.runId === check.target.runId) {
      current.pending = false;
      current.result = undefined;
    }
    if (!current.reading && this.needsAvailability(current, check, submitted)) {
      void this.readRecovery(current);
    }
    this.changed();
  }

  private needsAvailability(
    current: Recovery,
    check: RecoveryCheck,
    submitted?: Recovery,
  ): boolean {
    if (!check.outcome || current.readError || current.unavailable) {
      return false;
    }
    if (current.result?.status === "unconfirmed") {
      return check.outcome.status === "rejected" && matchesRecoveryCheck(current.result, check);
    }
    const displayedRun =
      current.request.lastRunId ??
      current.checks.findLast((entry) => entry.version === current.version)?.target.runId;
    if (current.result?.target || (displayedRun && displayedRun !== check.target.runId)) {
      return false;
    }
    if (current.result) {
      return current.result.status === "inspect-only" && Boolean(current.result.reason);
    }
    return (
      displayedRun === check.target.runId &&
      (check.outcome.status === "stale" ||
        (check.outcome.status === "rejected" &&
          (Boolean(check.outcome.target) || submitted !== current)))
    );
  }

  private async readRecovery(recovery: Recovery, check?: RecoveryCheck): Promise<void> {
    const { scope, generation } = this;
    const read = check ?? recovery;
    if (
      !scope ||
      !this.current(generation) ||
      (read.reading && this.context.sessions.isConnectionScopeCurrent(read.reading))
    ) {
      return;
    }
    read.reading = scope;
    read.unavailable = false;
    read.readError = undefined;
    const unsettled = check ? [] : this.checksFor(recovery.owner);
    try {
      const result = await scope.client.request<SubagentRecoveryResult>(
        "sessions.subagentRecovery",
        {
          ...(check?.request ?? recovery.request),
          action: "inspect",
          ...(check ? { target: check.target, operation: check.operation } : {}),
        },
      );
      if (this.disposed || !this.context.sessions.isConnectionScopeCurrent(scope)) {
        return;
      }
      if (check) {
        if (matchesRecoveryReceipt(result, check)) {
          this.settleRecovery(check, result);
        } else if (result.status === "rejected" && !result.operation && !result.target) {
          check.readError = formatUiExternalText(result.reason);
        }
        return;
      }
      if (this.recovery !== recovery || !this.current(generation)) {
        return;
      }
      const pending = result.status === "unconfirmed" ? result : result.pending;
      if (
        pending?.target &&
        pending.operation &&
        !recovery.checks.some((entry) => matchesRecoveryCheck(pending, entry))
      ) {
        this.trackRecovery(recovery, pending.target, pending.operation);
      }
      if (result.status === "unconfirmed" && result.target && result.operation) {
        recovery.result = result;
        recovery.reason = undefined;
      } else if (
        result.target &&
        recovery.request.lastRunId &&
        recovery.request.lastRunId !== result.target.runId
      ) {
        recovery.reason = t("chat.subagentsPanel.recovery.refused");
      } else {
        recovery.result = result;
        if (result.status === "rejected" && unsettled.length) {
          recovery.readError = formatUiExternalText(
            result.reason,
            t("chat.subagentsPanel.recovery.refused"),
          );
        } else {
          recovery.reason = formatUiExternalText(
            result.reason,
            result.status === "rejected"
              ? t("chat.subagentsPanel.recovery.refused")
              : result.status === "unconfirmed"
                ? t("chat.subagentsPanel.recovery.uncertain")
                : "",
          );
        }
      }
    } catch (error) {
      if (!this.context.sessions.isConnectionScopeCurrent(scope)) {
        return;
      }
      if (
        error instanceof GatewayRequestError &&
        !error.retryable &&
        ((error.gatewayCode === "INVALID_REQUEST" &&
          error.message === "unknown method: sessions.subagentRecovery") ||
          (error.gatewayCode === "FORBIDDEN" &&
            readMissingScopeErrorDetails(error.details)?.missingScope === "operator.admin"))
      ) {
        read.unavailable = true;
      } else if (
        check ||
        unsettled.length ||
        !(error instanceof GatewayRequestError && error.gatewayCode === "FORBIDDEN")
      ) {
        read.readError = formatUiError(error);
      }
    } finally {
      if (read.reading === scope) {
        read.reading = undefined;
        if (this.recovery?.owner === recovery.owner && this.current(this.generation)) {
          if (
            this.recovery === recovery &&
            unsettled.some((entry) => this.needsAvailability(recovery, entry))
          ) {
            void this.readRecovery(recovery);
          }
          this.changed();
        }
      }
    }
  }

  refreshRecovery(): void {
    const current = this.recovery;
    if (!current || !this.recoveryFeedback?.recheck) {
      return;
    }
    for (const check of this.checksFor(current.owner)) {
      if (!check.pending) {
        void this.readRecovery(current, check);
      }
    }
    if (needsRecoveryRecheck(current)) {
      void this.readRecovery(current);
    }
    this.changed();
  }

  async recover(offer: SubagentRecoveryResult, action: SubagentRecoveryAction): Promise<void> {
    const { scope, generation, recovery } = this;
    if (
      !scope ||
      !this.current(generation) ||
      !recovery ||
      this.selection.selectedSession?.sessionId !== recovery.request.sessionId ||
      this.selection.selectedParentKey !== recovery.request.parentKey ||
      recovery.pending ||
      this.recoveryOffer !== offer ||
      !offer.target ||
      !offer.actions.includes(action)
    ) {
      return;
    }
    const check = this.trackRecovery(recovery, offer.target, action, { scope, offer });
    recovery.pending = true;
    recovery.reason = undefined;
    this.changed();
    let response: SubagentRecoveryResult | undefined;
    try {
      response = await scope.client.request<SubagentRecoveryResult>("sessions.subagentRecovery", {
        ...recovery.request,
        action,
        target: offer.target,
      });
    } catch (error) {
      if (
        error instanceof GatewayRequestError &&
        ["FORBIDDEN", "INVALID_REQUEST"].includes(error.gatewayCode)
      ) {
        response = { status: "rejected", actions: [], reason: formatUiError(error) };
      }
    }
    if (
      this.disposed ||
      !this.context.sessions.isConnectionScopeCurrent(scope) ||
      !this.unresolved.has(check)
    ) {
      return;
    }
    check.pending = undefined;
    const current = this.recovery;
    if (
      response &&
      (matchesRecoveryReceipt(response, check) ||
        response.status === "stale" ||
        (response.status === "rejected" && !response.target && !response.operation))
    ) {
      this.settleRecovery(check, response, recovery);
    } else if (current?.owner === check.owner) {
      if (current.result === offer) {
        current.pending = false;
        current.result = undefined;
      }
      void this.readRecovery(current, check);
      this.changed();
    }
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

  private metricsFor(key: string): Metrics {
    const held = this.metrics.get(key);
    if (held) {
      return held;
    }
    const metrics: Metrics = {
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
    const metrics = row && this.metricsFor(row.key);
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
      .catch(() => {})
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
      const info = readSessionChangedEvent(event.payload);
      this.selection.handleSessionChange(event.payload, info);
      if (this.recovery && !this.selection.selectedSession) {
        this.recovery = undefined;
        this.changed();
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
    const metrics = this.metricsFor(row.key);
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
        depth: this.depths.get(session.key) ?? 0,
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
    this.recovery = undefined;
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
    this.transferring.clear();
    this.selection.retire();
    this.nextPageViews = [];
    this.pageError = null;
    this.loadingMore = false;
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
    this.depths.clear();
    this.scope = null;
    this.sessions = [];
    this.metrics.clear();
    this.stopping.clear();
    this.stoppedRunIds.clear();
    this.saveFailure = null;
    this.messageSubscriptions.clear();
    this.loading = false;
    this.hasResult = false;
    this.failure = null;
    this.syncNarration();
  }

  dispose(): void {
    this.disposed = true;
    this.unresolved.clear();
    this.retire();
    this.narration.disconnect();
    for (const unsubscribe of this.unsubscribe) {
      unsubscribe();
    }
    this.stopVisibility?.();
  }
}
