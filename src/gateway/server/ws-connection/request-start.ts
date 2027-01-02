import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  hasNonEmptyString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  type RequestFrame,
  type SessionsPatchParams,
  validateChatAbortParams,
  validateSessionsAbortParams,
} from "../../../../packages/gateway-protocol/src/index.js";
import { getCurrentControllerEmbeddedRun } from "../../../agents/embedded-agent-runner/run-state.js";
import { isEmbeddedRunHandleInProgress } from "../../../agents/embedded-agent-runner/runs.probes.js";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../../../config/sessions/session-sqlite-target-paths.js";
import { isPerAgentSessionStoreConfig } from "../../../config/sessions/session-store-config.js";
import { isConfiguredSessionStoreAgentId } from "../../../config/sessions/targets-configured-agents.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import { onGatewayWorkMetricsChanged } from "../../../infra/gateway-work-metrics-events.js";
import { runWithMainThreadTask } from "../../../infra/main-thread-stall.js";
import { getSqliteDatabaseAdmissionSourceForPath } from "../../../infra/sqlite-database-admission.js";
import { runOutsideGatewayRootWorkAdmission } from "../../../process/gateway-work-admission.js";
import { parseAgentSessionKey } from "../../../routing/session-key.js";
import type { ReplyOperation } from "../../../sessions/session-controller.contracts.js";
import {
  selectRpcSourceForExactStop,
  getRpcSourceIdentity,
  isEnqueuedRpcSource,
  isRpcSourceExecuting,
} from "../../../sessions/session-controller.rpc-sources.js";
import {
  findSessionControllerEntry,
  getSessionControllerEntryForOperation,
  hasReplyOperationExecutionStarted,
} from "../../../sessions/session-controller.state.js";
import { captureSessionTarget } from "../../../sessions/session-controller.target.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { SESSION_PATCH_ADDRESS_KEYS } from "../../server-methods/session-unread-ack.js";
import {
  resolveScopedAbortKey,
  resolveSessionKeyAgentId,
} from "../../server-methods/sessions-abort-target.js";
import type { GatewayContextResolver } from "../../server-methods/types.js";
import {
  browserSessionQueueEffect,
  isSessionStopTarget,
  sessionMutationPatch,
  sessionQueueTargetPolicy,
} from "../../session-method-policy.js";
import {
  resolveChatSendSessionKey,
  selectRequestedSessionAgentId,
} from "../../session-request-agent.js";
import { getSessionRowProjection } from "../../session-row-projection-access.js";
import { captureGatewayScopeMatcher } from "../../session-runtime-scope.js";
import { resolveSessionStoreKey } from "../../session-store-key.js";
import { resolveSessionSubscriptionKey } from "../../session-subscription-keys.js";
import { sessionSuggestionQueueMode } from "../../session-suggestion-queue-mode.js";

type StartBudget = {
  count: number;
  bytes: number;
  maxCount: number;
  maxBytes: number;
  maxConnectionCount: number;
  connections: Map<string, StartConnection>;
};
type StartConnection = { id: string; count: number };
type RequestStart = {
  grant: () => void;
  reject: (error: Error) => void;
  expiresAt: number;
  preparation: boolean;
  independentRead: boolean;
  priority: boolean;
  interrupt: boolean;
  browserStart?: BrowserRequestStart;
  settled: Promise<void>;
  signal?: AbortSignal;
  budget: StartBudget;
  frameBytes: number;
  connection: StartConnection;
};

function startBudget(maxCount: number, maxBytes: number, maxConnectionCount: number): StartBudget {
  return { count: 0, bytes: 0, maxCount, maxBytes, maxConnectionCount, connections: new Map() };
}

const MAX_CONTROL_FRAME_BYTES = 4096;
const MAX_RESERVED_STOPS = 16;
const budgets = {
  work: startBudget(1024, 50 * 1024 * 1024, 256),
  control: startBudget(1024, 1024 * 1024, 16),
  stop: startBudget(MAX_RESERVED_STOPS, MAX_RESERVED_STOPS * MAX_CONTROL_FRAME_BYTES, 1),
};
type BudgetKind = keyof typeof budgets;
let reservedStopReceipts = 0;
const pending: RequestStart[] = [];
const MAX_STARTS_PER_TURN = 64;
const MAX_LIVE_STOP_OWNER_CANDIDATES = 32;
const START_WORK_BUDGET_MS = 12;
const MAX_CONCURRENT_PREPARATIONS = 4;
const MAX_QUEUE_WAIT_MS = 30_000;
let preparations = 0;
let notifyQueueChanged: (() => void) | undefined;
let active = false;

export class GatewayRequestStartTimeoutError extends Error {
  constructor() {
    super("The server could not start the request within 30 seconds. Please try again.");
  }
}

async function grantStarts(): Promise<void> {
  let turnStartedAt = 0;
  let turnStarts = MAX_STARTS_PER_TURN;
  while (pending.length > 0) {
    const now = performance.now();
    const blockedConnections = new Map<string, "preparation" | "mutation">();
    let earliestDeadline = Infinity;
    let waitingForWorkChange = false;
    const waitForExecution = () => {
      waitingForWorkChange = true;
    };
    const index = pending.findIndex((work) => {
      earliestDeadline = Math.min(earliestDeadline, work.expiresAt);
      if (work.signal?.aborted || now >= work.expiresAt) {
        return true;
      }
      if (work.browserStart?.waiting?.(waitForExecution)) {
        waitingForWorkChange ||= work.browserStart.dependsOnExact === true;
        return false;
      }
      const blockedBy = blockedConnections.get(work.connection.id);
      if (
        (work.preparation && preparations >= MAX_CONCURRENT_PREPARATIONS) ||
        (!work.independentRead &&
          blockedBy &&
          !(
            work.browserStart?.scoped &&
            (!work.browserStart.effect || blockedBy === "preparation")
          ) &&
          !(work.interrupt && (work.browserStart || blockedBy === "preparation")))
      ) {
        if (!work.independentRead && blockedBy !== "mutation") {
          blockedConnections.set(
            work.connection.id,
            work.preparation || work.browserStart?.effect ? "preparation" : "mutation",
          );
        }
        return false;
      }
      return true;
    });
    if (index === -1) {
      const changed = createDeferredCore();
      notifyQueueChanged = changed.resolve;
      const unlisten = waitingForWorkChange
        ? onGatewayWorkMetricsChanged(() => changed.resolve())
        : undefined;
      const timeout = setTimeout(
        changed.resolve,
        Math.max(0, earliestDeadline - performance.now()),
      );
      await racePromiseWithAbortSignal(changed.promise, pending[0]!.signal).catch(() => {});
      unlisten?.();
      clearTimeout(timeout);
      notifyQueueChanged = undefined;
      continue;
    }
    const current = pending[index]!;
    const yieldTurn =
      turnStarts > 0 &&
      (current.preparation ||
        turnStarts >= MAX_STARTS_PER_TURN ||
        performance.now() - turnStartedAt >= START_WORK_BUDGET_MS);
    const reselect =
      yieldTurn &&
      (current.browserStart?.dependsOnExact ||
        (current.interrupt && current.browserStart?.waiting));
    if (!reselect) {
      pending.splice(index, 1);
      current.budget.count--;
      current.budget.bytes -= current.frameBytes;
      current.connection.count--;
      if (current.connection.count === 0) {
        current.budget.connections.delete(current.connection.id);
      }
    }
    if (yieldTurn) {
      await nextTurn();
      turnStartedAt = performance.now();
      turnStarts = 0;
      if (reselect) {
        continue;
      }
    }
    turnStarts++;
    if (performance.now() >= current.expiresAt) {
      current.reject(new GatewayRequestStartTimeoutError());
      continue;
    }
    if (current.preparation && !current.signal?.aborted) {
      preparations++;
      void current.settled.then(() => {
        preparations--;
        notifyQueueChanged?.();
      });
    }
    current.browserStart?.onStart?.();
    current.grant();
    await new Promise<void>(queueMicrotask);
  }
  active = false;
}

function classifyRequestStart(
  frameBytes: number,
  request: Pick<RequestFrame, "method" | "params">,
  browserStop: boolean,
) {
  const params = asOptionalRecord(request.params);
  const preparation =
    (request.method === "sessions.subscribe" &&
      Object.keys(params ?? {}).some((key) => key !== "includeMessageBodies")) ||
    request.method === "models.list" ||
    (request.method === "sessions.messages.subscribe" &&
      (params?.includeApprovals === true || params?.initialHistory !== undefined));
  const interrupt =
    frameBytes <= MAX_CONTROL_FRAME_BYTES && (request.method === "sessions.abort" || browserStop);
  const healthPing = frameBytes <= MAX_CONTROL_FRAME_BYTES && request.method === "health.ping";
  const priority =
    interrupt ||
    healthPing ||
    (frameBytes <= MAX_CONTROL_FRAME_BYTES &&
      (request.method === "gateway.suspend.prepare" ||
        request.method === "gateway.suspend.status" ||
        request.method === "gateway.suspend.resume" ||
        request.method === "gateway.suspend.handoff" ||
        request.method === "gateway.restart.request" ||
        request.method === "update.status" ||
        request.method === "update.run"));
  const independentRead =
    healthPing ||
    (request.method === "health" && params?.probe !== true) ||
    request.method === "models.list" ||
    request.method === "chat.history" ||
    request.method === "board.get" ||
    request.method === "sessions.resolve" ||
    request.method === "sessions.describe" ||
    request.method === "sessions.list" ||
    request.method === "sessions.catalog.list" ||
    request.method === "users.list" ||
    request.method === "agents.list" ||
    request.method === "agent.identity.get" ||
    request.method === "plugins.controlUi.list" ||
    request.method === "cron.list" ||
    request.method === "push.web.vapidPublicKey" ||
    request.method === "sessions.github.options" ||
    request.method === "progressCard.get" ||
    request.method === "controlUi.sessionPullRequests.subscribe" ||
    request.method === "workboard.cards.list" ||
    request.method === "workboard.boards.list" ||
    request.method === "github.preview" ||
    request.method === "gateway.suspend.status" ||
    request.method === "update.status";
  const control =
    priority ||
    (frameBytes <= MAX_CONTROL_FRAME_BYTES &&
      (request.method === "sessions.messages.unsubscribe" ||
        (request.method === "sessions.messages.subscribe" &&
          params?.includeApprovals !== true &&
          params?.initialHistory === undefined)));
  return { preparation, interrupt, priority, independentRead, control };
}

function selectStartBudget(
  policy: ReturnType<typeof classifyRequestStart>,
  request: Pick<RequestFrame, "method" | "params">,
  available: (kind: BudgetKind) => boolean,
  nativeChatStop = false,
): BudgetKind | undefined {
  const preferred = policy.control ? "control" : "work";
  if (available(preferred)) {
    return preferred;
  }
  if (nativeChatStop && available("control")) {
    return "control";
  }
  if (!policy.interrupt || !available("stop")) {
    return undefined;
  }
  const params = request.params;
  const eligible =
    request.method === "sessions.abort"
      ? validateSessionsAbortParams(params) &&
        (hasNonEmptyString(params.key) || hasNonEmptyString(params.runId))
      : request.method === "chat.abort" && validateChatAbortParams(params);
  return eligible ? "stop" : undefined;
}

type BrowserRequestStart = {
  policy: ReturnType<typeof classifyRequestStart>;
  scoped?: boolean;
  effect?: BrowserReceipt["effect"];
  onQueued?: () => void;
  waiting?: (onExecutionWait?: () => void) => boolean;
  dependsOnExact?: boolean;
  release?: () => void;
  onStart?: () => void;
  takeSessionInterventionDecision?: () => (() => void) | undefined;
  onQueueClearApplied?: () => void;
  onLabelCommitted?: () => void;
  onMessageSubscriptionApplied?: () => void;
};

type BrowserReceipt = {
  started?: boolean;
  config?: OpenClawConfig;
  targets?: BrowserQueueTarget[];
  scopedStop?: boolean;
  executingExact?: boolean;
  interventionTurn?: ReturnType<typeof liveSessionTurn>;
  exactTurn?: ReplyOperation | "unresolved";
  labelStore?: string | null;
  subscriptionId?: string;
  waitsOnlyForObservers?: (parked: Set<BrowserReceipt>) => boolean;
  refreshExact?: () => boolean;
  effect?: ReturnType<typeof browserSessionQueueEffect>;
  independentRead?: boolean;
};

const SINGLE_QUEUE_PATCH_FIELDS: ReadonlySet<string> = new Set([
  ...SESSION_PATCH_ADDRESS_KEYS,
  "label",
  "autoLabel",
  "icon",
  "color",
  "boardFace",
  "boardPresentation",
  "communication",
  "snoozedUntil",
  "unread",
  "expectedMarkedUnreadAt",
  "thinkingLevel",
  "fastMode",
  "verboseLevel",
  "traceLevel",
  "reasoningLevel",
  "responseUsage",
] satisfies (keyof SessionsPatchParams)[]);

function singleSessionQueueTargetKey(
  method: string,
  params: Record<string, unknown> | undefined,
): string | undefined {
  const policy = sessionQueueTargetPolicy(method);
  if (
    !params ||
    !policy?.queueTarget ||
    (policy.queueTarget === "patch" &&
      Object.keys(params).some((field) => !SINGLE_QUEUE_PATCH_FIELDS.has(field)))
  ) {
    return undefined;
  }
  const field = policy.fields?.[0];
  return field && normalizeOptionalString(params[field]);
}

type BrowserQueueTarget = {
  agentId: string;
  key: string;
  observerKey: string;
  store?: string;
};

function queueTargetsOverlap(a: BrowserQueueTarget, b: BrowserQueueTarget) {
  return a.key === b.key && (!a.store || !b.store || a.store === b.store);
}

function sameBrowserTarget(a: BrowserQueueTarget, b: BrowserQueueTarget) {
  return (
    a.key === b.key &&
    a.observerKey === b.observerKey &&
    (a.key !== "global" || (a.store !== undefined && a.store === b.store))
  );
}

function browserQueueTarget(
  cfg: OpenClawConfig,
  key: string | undefined,
  agentId: string | undefined,
  resolveGatewayContext: GatewayContextResolver | undefined,
  purpose?: "send" | "label" | "messages",
  sourceStore?: string,
): BrowserQueueTarget | undefined {
  if (!key) {
    return undefined;
  }
  const selected = selectRequestedSessionAgentId(cfg, key, agentId);
  if (!selected.ok || !isConfiguredSessionStoreAgentId(cfg, selected.agentId)) {
    return undefined;
  }
  const canonicalKey = resolveSessionStoreKey({
    cfg,
    sessionKey: purpose === "send" ? resolveChatSendSessionKey(cfg, key, selected.agentId) : key,
    storeAgentId: selected.agentId,
  });
  if (purpose !== "messages" && canonicalKey === "global" && cfg.session?.scope !== "global") {
    return undefined;
  }
  const target: BrowserQueueTarget = {
    agentId: selected.agentId,
    key: canonicalKey,
    observerKey: resolveSessionSubscriptionKey(canonicalKey, selected.agentId),
  };
  if ((purpose !== "messages" && canonicalKey === "global") || purpose === "label") {
    const configured = resolveSessionStorePathCore(cfg.session?.store, selected);
    const locator = sourceStore ?? configured;
    const store = resolveUnsuffixedSqliteTargetFromSessionStorePath(locator);
    const direct = store.agentId || store.shared;
    const projection =
      !direct || purpose === "label"
        ? getSessionRowProjection(resolveGatewayContext?.())
        : undefined;
    const path =
      projection || !direct
        ? projection?.selectedSessionStore(cfg, locator, selected.agentId, canonicalKey)
        : store.path;
    if (path) {
      const fixed = !isPerAgentSessionStoreConfig(cfg.session?.store) && locator === configured;
      target.store =
        getSqliteDatabaseAdmissionSourceForPath(path)?.canonicalPath ??
        (store.agentId || (store.shared && fixed) ? path : undefined);
    }
  }
  return target;
}

function liveSessionTurn(
  cfg: OpenClawConfig,
  target: BrowserQueueTarget,
  resolveGatewayContext: GatewayContextResolver | undefined,
) {
  try {
    const projection = getSessionRowProjection(resolveGatewayContext?.());
    const scope = captureSessionTarget({
      storeScope: resolveSessionStorePathCore(cfg.session?.store, target),
      physicalPaths: projection?.physicalPaths,
      sessionKey: target.key,
      agentId: target.agentId,
    });
    const owner = findSessionControllerEntry(target.key, scope, MAX_LIVE_STOP_OWNER_CANDIDATES);
    const operation = owner?.active;
    return owner?.target?.agentId === target.agentId &&
      operation &&
      !operation.result &&
      !operation.abortSignal.aborted &&
      captureGatewayScopeMatcher(resolveGatewayContext)(operation)
      ? operation
      : undefined;
  } catch {
    return undefined;
  }
}

function exactRpcTurn(source: ReturnType<typeof selectRpcSourceForExactStop>) {
  return source === "unresolved"
    ? source
    : source && source !== "reserved"
      ? source.input.claim?.operation
      : undefined;
}

function browserQueueReceipt(
  method: string,
  rawKey: string | undefined,
  params: Record<string, unknown> | undefined,
  purpose: "label" | "messages" | undefined,
  getConfig: () => OpenClawConfig,
  resolveGatewayContext?: GatewayContextResolver,
): BrowserReceipt {
  const sessionAbort = method === "sessions.abort";
  const exactRun =
    (sessionAbort || (method === "chat.abort" && rawKey && params?.discardPendingInput !== true)) &&
    typeof params?.runId === "string" &&
    params.runId;
  if (!rawKey && !exactRun) {
    return {};
  }
  try {
    const cfg = getConfig();
    const agentId = normalizeOptionalString(params?.agentId);
    const requestedTarget = browserQueueTarget(
      cfg,
      sessionAbort ? resolveScopedAbortKey({ cfg, key: rawKey, agentId }) : rawKey,
      agentId,
      resolveGatewayContext,
      method === "chat.send" ? "send" : purpose,
    );
    const needsRunOwnerMatch =
      sessionAbort &&
      rawKey !== undefined &&
      params?.runId !== undefined &&
      !agentId &&
      !parseAgentSessionKey(rawKey);
    const scoped = requestedTarget !== undefined && !needsRunOwnerMatch;
    if (!exactRun) {
      return scoped ? { config: cfg, targets: [requestedTarget] } : {};
    }
    const receipt: BrowserReceipt = { config: cfg, scopedStop: scoped };
    receipt.refreshExact = () => {
      receipt.targets = undefined;
      receipt.executingExact = false;
      receipt.exactTurn = undefined;
      let enqueued = false;
      try {
        const source = selectRpcSourceForExactStop(
          exactRun,
          resolveGatewayContext,
          MAX_LIVE_STOP_OWNER_CANDIDATES,
        );
        receipt.exactTurn = exactRpcTurn(source);
        if (typeof source === "string") {
          return enqueued;
        }
        if (source) {
          enqueued = isEnqueuedRpcSource(source);
          if (!source.input.target || (sessionAbort && rawKey && !requestedTarget)) {
            return enqueued;
          }
        }
        const native =
          !source && (params?.sessionId === undefined || typeof params.sessionId === "string")
            ? getCurrentControllerEmbeddedRun(exactRun, params?.sessionId)
            : undefined;
        const rpcIdentity = source && getRpcSourceIdentity(source);
        const identity = rpcIdentity ?? native;
        if (!identity?.sessionKey) {
          return enqueued;
        }
        const ownerAgent =
          native && sessionAbort
            ? resolveSessionKeyAgentId(native.sessionKey, cfg)
            : identity.agentId;
        const ownerScope = native && getSessionControllerEntryForOperation(native.operation).target;
        const runTarget = browserQueueTarget(
          cfg,
          identity.sessionKey,
          ownerAgent,
          resolveGatewayContext,
          undefined,
          rpcIdentity?.storePath ?? ownerScope?.physicalStorePath ?? ownerScope?.storeScope,
        );
        if (!runTarget) {
          return enqueued;
        }
        const selected =
          requestedTarget ??
          ((native && sessionAbort) || (!rawKey && agentId)
            ? browserQueueTarget(
                cfg,
                rawKey ?? identity.sessionKey,
                agentId ?? ownerAgent,
                resolveGatewayContext,
              )
            : undefined);
        const matches = selected !== undefined && sameBrowserTarget(selected, runTarget);
        if (((!rawKey && agentId) || needsRunOwnerMatch || native) && !matches) {
          return enqueued;
        }
        if (
          native &&
          ((rawKey && native.sessionKey !== rawKey && native.sessionKey !== runTarget.key) ||
            (sessionAbort && !ownerAgent) ||
            !isEmbeddedRunHandleInProgress(native.handle) ||
            liveSessionTurn(cfg, runTarget, resolveGatewayContext) !== native.operation)
        ) {
          return enqueued;
        }
        if (native) {
          receipt.exactTurn = native.operation;
        }
        receipt.executingExact =
          (!rawKey || matches) &&
          (native
            ? hasReplyOperationExecutionStarted(native.operation)
            : isRpcSourceExecuting(source));
        receipt.targets =
          sessionAbort && requestedTarget && !matches ? [requestedTarget, runTarget] : [runTarget];
      } catch {
        return enqueued;
      }
      return enqueued;
    };
    return receipt;
  } catch {
    return {};
  }
}

export function createBrowserStopOrder() {
  const pendingStarts = new Set<BrowserReceipt>();
  const mutations = new Set<BrowserReceipt>();
  const receiptCounts = { work: 0, control: 0, stop: 0 };
  let pendingObservers = 0;
  return (
    frameBytes: number,
    request: Pick<RequestFrame, "method" | "params">,
    browserStop: boolean,
    getConfig: () => OpenClawConfig,
    resolveGatewayContext?: GatewayContextResolver,
  ): BrowserRequestStart | null => {
    const policy = classifyRequestStart(frameBytes, request, browserStop);
    const params = asOptionalRecord(request.params);
    const effect = browserSessionQueueEffect(request.method, params);
    const startOnly = effect === "start-only";
    const orderedFamily = effect !== undefined && effect !== "read" && !startOnly;
    if (policy.independentRead && (effect === undefined || effect === "read")) {
      return { policy };
    }
    policy.independentRead ||= effect === "read" || effect === "download-grants";
    const budget = selectStartBudget(
      policy,
      request,
      (kind) =>
        receiptCounts[kind] < budgets[kind].maxConnectionCount &&
        (kind !== "stop" || reservedStopReceipts < MAX_RESERVED_STOPS),
    );
    if (!budget) {
      return null;
    }
    const stop = request.method === "sessions.abort" || request.method === "chat.abort";
    const writesLabel = sessionMutationPatch(request.method, params)?.label !== undefined;
    const receipt: BrowserReceipt =
      !effect || effect === "messages"
        ? browserQueueReceipt(
            request.method,
            effect === "messages"
              ? normalizeOptionalString(params?.key)
              : singleSessionQueueTargetKey(request.method, params),
            params,
            effect === "messages" ? "messages" : writesLabel ? "label" : undefined,
            getConfig,
            resolveGatewayContext,
          )
        : {};
    if (writesLabel) {
      receipt.labelStore = receipt.targets?.[0]?.store ?? null;
    }
    if (effect === "messages") {
      pendingObservers++;
      receipt.subscriptionId =
        typeof params?.subscriptionId === "string" ? params.subscriptionId : undefined;
    }
    receipt.effect = effect;
    receipt.independentRead = policy.independentRead;
    const scopedWrite = !stop && !effect && receipt.targets !== undefined;
    const ordinaryStop = stop && !policy.interrupt;
    const before = orderedFamily || ordinaryStop || scopedWrite ? pendingStarts : mutations;
    const removesQueuedInput =
      (request.method === "sessions.abort" &&
        typeof params?.key === "string" &&
        params.runId === undefined &&
        params.clearQueued === true) ||
      (request.method === "chat.abort" &&
        typeof params?.sessionKey === "string" &&
        (params.runId === undefined || params.discardPendingInput === true));
    const sharesLabelStore = (earlier: BrowserReceipt) =>
      writesLabel &&
      earlier.labelStore !== undefined &&
      (!receipt.labelStore ||
        !earlier.labelStore ||
        receipt.config !== earlier.config ||
        receipt.labelStore === earlier.labelStore);
    const overlaps = (earlier: BrowserReceipt) => {
      if (sharesLabelStore(earlier)) {
        return true;
      }
      if (ordinaryStop && earlier.effect === "messages") {
        return true;
      }
      if (
        !ordinaryStop &&
        (receipt.targets || receipt.scopedStop) &&
        earlier.effect === "start-only"
      ) {
        return false;
      }
      return (
        !earlier.targets ||
        !receipt.targets ||
        earlier.config !== receipt.config ||
        earlier.targets.some((a) =>
          receipt.targets?.some((b) =>
            earlier.effect === "messages"
              ? a.observerKey === b.observerKey
              : queueTargetsOverlap(a, b),
          ),
        )
      );
    };
    const dependencies =
      effect === "read"
        ? []
        : Array.from(before).filter((earlier) => {
            if (orderedFamily) {
              return (
                earlier.effect === effect &&
                (effect !== "messages" ||
                  (earlier.subscriptionId === receipt.subscriptionId && overlaps(earlier)))
              );
            }
            return (
              (!scopedWrite || mutations.has(earlier) || earlier.effect === "messages") &&
              !earlier.independentRead &&
              (earlier.refreshExact || receipt.refreshExact || overlaps(earlier))
            );
          });
    const dependsOnExact =
      !orderedFamily &&
      dependencies.length > 0 &&
      (receipt.refreshExact !== undefined || dependencies.some((earlier) => earlier.refreshExact));
    pendingStarts.add(receipt);
    receiptCounts[budget]++;
    if (budget === "stop") {
      reservedStopReceipts++;
    }
    if (!policy.preparation && (!effect || startOnly)) {
      mutations.add(receipt);
    }
    let decisionOwned = false;
    const release = () => {
      if (pendingStarts.delete(receipt)) {
        dependencies.length = 0;
        if (effect === "messages") {
          pendingObservers--;
        }
        receiptCounts[budget]--;
        if (budget === "stop") {
          reservedStopReceipts--;
        }
        mutations.delete(receipt);
        notifyQueueChanged?.();
      }
    };
    const waiting = (parked?: Set<BrowserReceipt>, onTurnWait?: () => void) =>
      dependencies.some((earlier) => {
        if (
          !before.has(earlier) ||
          (earlier.started &&
            (startOnly ||
              (stop && earlier.effect === "messages") ||
              (earlier.labelStore !== undefined && !sharesLabelStore(earlier)))) ||
          parked?.has(earlier)
        ) {
          return false;
        }
        const turn = earlier.interventionTurn;
        if (turn && (!stop || turn.result || turn.abortSignal.aborted)) {
          return false;
        }
        if (turn && typeof params?.runId === "string") {
          const exactTurn = receipt.refreshExact
            ? receipt.exactTurn
            : exactRpcTurn(
                selectRpcSourceForExactStop(
                  params.runId,
                  resolveGatewayContext,
                  MAX_LIVE_STOP_OWNER_CANDIDATES,
                ),
              );
          if (exactTurn !== "unresolved" && exactTurn !== turn) {
            return false;
          }
        }
        if (dependsOnExact) {
          earlier.refreshExact?.();
          if (!overlaps(earlier)) {
            return false;
          }
        }
        if (turn) {
          onTurnWait?.();
        }
        return true;
      });
    const steersPendingInput = request.method === "chat.steerNow";
    const queueMode =
      request.method === "chat.send"
        ? params?.queueMode
        : request.method === "session.suggestions.resolve"
          ? sessionSuggestionQueueMode(params?.resolution)
          : undefined;
    const intervenes =
      queueMode === "steer" ||
      queueMode === "interrupt" ||
      request.method === "sessions.steer" ||
      request.method === "sessions.steerActive";
    const needsLiveTurn = steersPendingInput || intervenes;
    let queued = false;
    if (scopedWrite && !needsLiveTurn) {
      receipt.waitsOnlyForObservers = (parked) => queued && waiting() && !waiting(parked);
    }
    return {
      policy,
      scoped: !stop && receipt.targets !== undefined,
      effect,
      dependsOnExact,
      onQueued: receipt.waitsOnlyForObservers
        ? () => {
            queued = true;
          }
        : undefined,
      waiting: dependencies.length
        ? (onExecutionWait) => {
            receipt.refreshExact?.();
            const target = receipt.targets?.length === 1 ? receipt.targets[0] : undefined;
            if (
              !pendingObservers ||
              !stop ||
              !policy.interrupt ||
              removesQueuedInput ||
              !target ||
              !receipt.config ||
              (!receipt.refreshExact && params?.runId !== undefined)
            ) {
              return waiting(undefined, onExecutionWait);
            }
            if (!waiting(undefined, onExecutionWait)) {
              return false;
            }
            const parked = new Set<BrowserReceipt>();
            for (const earlier of pendingStarts) {
              if (earlier === receipt) {
                break;
              }
              if (
                earlier.config === receipt.config &&
                earlier.targets?.[0] &&
                (earlier.effect === "messages"
                  ? earlier.targets[0].observerKey === target.observerKey
                  : sameBrowserTarget(earlier.targets[0], target) &&
                    earlier.waitsOnlyForObservers?.(parked))
              ) {
                parked.add(earlier);
              }
            }
            if (waiting(parked, onExecutionWait)) {
              return true;
            }
            const turn =
              !receipt.refreshExact &&
              liveSessionTurn(receipt.config, target, resolveGatewayContext);
            const executing = receipt.refreshExact
              ? receipt.executingExact
              : turn && hasReplyOperationExecutionStarted(turn);
            if (!executing) {
              onExecutionWait?.();
            }
            return !executing;
          }
        : undefined,
      onStart: () => {
        const queuedExact = receipt.refreshExact?.();
        receipt.refreshExact = undefined;
        if (intervenes && receipt.targets?.[0] && receipt.config) {
          receipt.interventionTurn = liveSessionTurn(
            receipt.config,
            receipt.targets[0],
            resolveGatewayContext,
          );
        }
        if (
          effect === "messages" ||
          removesQueuedInput ||
          queuedExact ||
          writesLabel ||
          steersPendingInput ||
          receipt.interventionTurn
        ) {
          receipt.started = true;
        } else {
          release();
        }
      },
      takeSessionInterventionDecision: intervenes
        ? () => {
            if (!receipt.interventionTurn || decisionOwned || !pendingStarts.has(receipt)) {
              return undefined;
            }
            decisionOwned = true;
            return release;
          }
        : undefined,
      onLabelCommitted: writesLabel ? release : undefined,
      onMessageSubscriptionApplied: effect === "messages" ? release : undefined,
      onQueueClearApplied: removesQueuedInput || receipt.refreshExact ? release : undefined,
      release: () => {
        if (!decisionOwned) {
          release();
        }
      },
    };
  };
}

export function scheduleGatewayRequestStart(
  frameBytes: number,
  request: Pick<RequestFrame, "method" | "params">,
  connId: string,
  settled: Promise<void>,
  signal?: AbortSignal,
  browserStart?: BrowserRequestStart | null,
): Promise<void> | null {
  if (browserStart === null) {
    return null;
  }
  return runOutsideGatewayRootWorkAdmission(() => {
    const policy = browserStart?.policy ?? classifyRequestStart(frameBytes, request, false);
    const nativeChatStop =
      !browserStart &&
      frameBytes <= MAX_CONTROL_FRAME_BYTES &&
      request.method === "chat.abort" &&
      validateChatAbortParams(request.params) &&
      isSessionStopTarget(request.method, request.params);
    const kind = selectStartBudget(
      policy,
      request,
      (candidate) => {
        const budget = budgets[candidate];
        return (
          budget.count < budget.maxCount &&
          budget.bytes + frameBytes <= budget.maxBytes &&
          (budget.connections.get(connId)?.count ?? 0) < budget.maxConnectionCount
        );
      },
      nativeChatStop,
    );
    if (!kind) {
      return null;
    }
    const { preparation, interrupt, priority } = policy;
    const independentRead =
      policy.independentRead ||
      (!browserStart &&
        browserSessionQueueEffect(request.method, asOptionalRecord(request.params)) === "read");
    const budget = budgets[kind];
    const connection = budget.connections.get(connId);
    const { promise, resolve: grant, reject } = createDeferredCore();
    const queuedConnection = connection ?? { id: connId, count: 0 };
    budget.count++;
    budget.bytes += frameBytes;
    queuedConnection.count++;
    budget.connections.set(connId, queuedConnection);
    const insertion = priority
      ? pending.findLastIndex(
          (work) =>
            work.priority ||
            (!independentRead &&
              work.connection.id === connId &&
              !(interrupt && (work.preparation || work.independentRead))),
        ) + 1
      : pending.length;
    browserStart?.onQueued?.();
    pending.splice(insertion, 0, {
      grant,
      reject,
      expiresAt: performance.now() + MAX_QUEUE_WAIT_MS,
      preparation,
      independentRead,
      priority,
      interrupt: interrupt || nativeChatStop,
      browserStart,
      settled,
      signal,
      budget,
      frameBytes,
      connection: queuedConnection,
    });
    if (!active) {
      active = true;
      void runWithMainThreadTask("gateway:rpc:queue", grantStarts);
    } else {
      notifyQueueChanged?.();
    }
    return promise;
  });
}
