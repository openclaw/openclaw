import {
  asDateTimestampMs,
  isFutureDateTimestampMs,
  resolveDateTimestampMs,
} from "@openclaw/normalization-core/number-coercion";
import { readAgentRunAbortCause } from "../agents/run-termination.js";
import {
  resolveAgentRunExpiresAtMs,
  resolveChatRunExpiresAtMs,
} from "../gateway/chat-run-deadline.js";
import { chatRunBelongsToAgent } from "../gateway/chat-run-owner.js";
import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { captureGatewayScopeMatcher } from "../gateway/session-runtime-scope.js";
import { registerAgentRunDeadlineRenewer } from "../infra/agent-run-deadline.js";
import { notifyGatewayWorkMetricsChanged } from "../infra/gateway-work-metrics-events.js";
import { getGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { monotonicNow, remainingMonotonicMs } from "../shared/monotonic-time.js";
import { getSessionControllerSourceIdentity } from "./session-controller.identity.js";
import {
  cancelHeldAgentInputs,
  holdSessionControllerSourceWithdrawal,
  markSessionControllerInputRetiring,
  saveQueuedAgentStop,
} from "./session-controller.mailbox-source.js";
import {
  isSessionControllerSourceQueued,
  retireSessionControllerInput,
  type SessionControllerInput,
} from "./session-controller.mailbox.js";
import type { RpcSourceRef, RpcSourceTiming } from "./session-controller.rpc-sources.types.js";
import {
  findSessionControllerEntries,
  getSessionControllerEntryForOperation,
  hasReplyOperationExecutionStarted,
  isCurrentSessionControllerOperation,
  type SessionControllerEntry,
} from "./session-controller.state.js";
import {
  cancelCapturedSessionControllerSource,
  captureSessionControllerStop,
} from "./session-controller.stop.js";
import {
  protocolInputs,
  rpcSourceRemovalByRef,
  rpcSourcesByOwner,
  rpcSourcesByRunId,
} from "./session-controller.storage.js";
import type { SessionTarget } from "./session-controller.target.js";
export type { RpcSourceAdapter, RpcSourceRef } from "./session-controller.rpc-sources.types.js";

export type RpcSourceIdentity = ReturnType<typeof getSessionControllerSourceIdentity>;

export function getRpcSourceIdentity(ref: RpcSourceRef): RpcSourceIdentity {
  return getSessionControllerSourceIdentity(ref.input);
}

export function getRpcSourceLifecycleGeneration(ref: RpcSourceRef): string | undefined {
  return ref.input.claim?.operation?.lifecycleGeneration ?? ref.adapter.lifecycleGeneration;
}

export function updateRpcSourceSessionId(ref: RpcSourceRef, sessionId: string): void {
  const normalized = sessionId.trim();
  if (!normalized) {
    return;
  }
  ref.input.sourceSessionId = normalized;
  ref.input.claim?.operation?.updateSessionId(normalized);
}

function removeRpcSource(runId: string, ref: RpcSourceRef): boolean {
  const sources = rpcSourcesByRunId.get(runId);
  if (!sources?.delete(ref)) {
    return false;
  }
  if (sources.size === 0) {
    rpcSourcesByRunId.delete(runId);
  }
  const owner = ref.input.mailbox.owner;
  const ownerSources = rpcSourcesByOwner.get(owner);
  if (ownerSources?.delete(ref) && ownerSources.size === 0) {
    rpcSourcesByOwner.delete(owner);
  }
  notifyGatewayWorkMetricsChanged(owner.aliases);
  const onRemoved = rpcSourceRemovalByRef.get(ref);
  rpcSourceRemovalByRef.delete(ref);
  try {
    onRemoved?.();
  } catch {}
  return true;
}

export function getRpcSource(runId: string): RpcSourceRef | undefined {
  const sources = rpcSourcesByRunId.get(runId);
  return sources?.size === 1 ? sources.values().next().value : undefined;
}

export function getRpcSourceForSignal(
  runId: string,
  signal: AbortSignal,
): RpcSourceRef | undefined {
  return [...(rpcSourcesByRunId.get(runId) ?? [])].find(
    (source) => source.input.abortSignal === signal,
  );
}

export function getRpcSourceForGateway(
  runId: string,
  resolveGatewayContext: GatewayContextResolver | undefined,
  target?: SessionTarget,
): RpcSourceRef | undefined {
  const matchesGateway = captureGatewayScopeMatcher(resolveGatewayContext);
  const owners = target && new Set(findSessionControllerEntries(target.sessionKey, target));
  const sources = [...(rpcSourcesByRunId.get(runId) ?? [])].filter(
    (source) => matchesGateway(source.input) && (!owners || owners.has(source.input.mailbox.owner)),
  );
  return sources.length === 1 ? sources[0] : undefined;
}

export function isRpcSourceRegistered(ref: RpcSourceRef): boolean {
  const runId = ref.input.protocolRunId;
  return runId !== undefined && rpcSourcesByRunId.get(runId)?.has(ref) === true;
}

export function hasRpcSourceForController(runId: string, ref: RpcSourceRef): boolean {
  const matchesGateway = captureGatewayScopeMatcher(getGatewayContextResolver(ref.input));
  return [...(rpcSourcesByRunId.get(runId) ?? [])].some(
    (source) =>
      source.input.mailbox.owner === ref.input.mailbox.owner && matchesGateway(source.input),
  );
}

function reservedRpcInput(
  runId: string,
  matchesGateway?: (owner: object) => boolean,
  limit = Infinity,
): SessionControllerInput | "unresolved" | undefined {
  const inputs = protocolInputs.get(runId);
  if (!inputs) {
    return undefined;
  }
  if (inputs.size > limit) {
    return "unresolved";
  }
  let match: SessionControllerInput | undefined;
  for (const input of inputs) {
    if (
      input.protocolRunId !== runId ||
      (matchesGateway && !matchesGateway(input)) ||
      input.phase === "consumed" ||
      input.retirementRequested ||
      input.custody.cancellationRetired
    ) {
      continue;
    }
    if (match) {
      return "unresolved";
    }
    match = input;
  }
  return match;
}

export function getReservedRpcSourceInput(
  runId: string,
  gateway?: { resolveGatewayContext: GatewayContextResolver | undefined },
): SessionControllerInput | undefined {
  if (
    gateway ? getRpcSourceForGateway(runId, gateway.resolveGatewayContext) : hasRpcSource(runId)
  ) {
    return undefined;
  }
  const input = reservedRpcInput(
    runId,
    gateway && captureGatewayScopeMatcher(gateway.resolveGatewayContext),
  );
  return input === "unresolved" ? undefined : input;
}

export function selectRpcSourceForExactStop(
  runId: string,
  resolveGatewayContext: GatewayContextResolver | undefined,
  limit: number,
): RpcSourceRef | "reserved" | "unresolved" | undefined {
  if ((rpcSourcesByRunId.get(runId)?.size ?? 0) > limit) {
    return "unresolved";
  }
  const source = getRpcSourceForGateway(runId, resolveGatewayContext);
  if (source) {
    return source;
  }
  const input = reservedRpcInput(runId, captureGatewayScopeMatcher(resolveGatewayContext), limit);
  return input === "unresolved" ? input : input && "reserved";
}

export function hasRpcSource(runId: string): boolean {
  return (rpcSourcesByRunId.get(runId)?.size ?? 0) > 0;
}

export function hasUnretiredRpcSource(
  runId: string,
  resolveGatewayContext: GatewayContextResolver | undefined,
): boolean {
  const ref = getRpcSourceForGateway(runId, resolveGatewayContext);
  return (
    ref !== undefined &&
    ref.input.phase !== "consumed" &&
    !ref.input.retirementRequested &&
    !ref.input.custody.cancellationRetired &&
    !ref.input.abortSignal.aborted
  );
}

export function listRpcSourceEntries(): Array<[runId: string, ref: RpcSourceRef]> {
  const entries: Array<[string, RpcSourceRef]> = [];
  for (const [runId, sources] of rpcSourcesByRunId) {
    for (const ref of sources) {
      entries.push([runId, ref]);
    }
  }
  return entries;
}

export function forEachRpcSource(visit: (ref: RpcSourceRef, runId: string) => void): void {
  rpcSourcesByRunId.forEach((sources, runId) => {
    for (const ref of sources) {
      visit(ref, runId);
    }
  });
}

export function listRpcSourceEntriesForOwners(
  owners: Iterable<SessionControllerEntry>,
): Array<[runId: string, ref: RpcSourceRef]> {
  const entries: Array<[string, RpcSourceRef]> = [];
  const seenOwners = new Set<SessionControllerEntry>();
  for (const owner of owners) {
    if (seenOwners.has(owner)) {
      continue;
    }
    seenOwners.add(owner);
    const ownerSources = rpcSourcesByOwner.get(owner);
    if (!ownerSources) {
      continue;
    }
    for (const [ref, runId] of ownerSources) {
      if (rpcSourcesByRunId.get(runId)?.has(ref)) {
        entries.push([runId, ref]);
      }
    }
  }
  return entries;
}

export function listRpcSourceEntriesForTarget(
  target: SessionTarget,
): Array<[runId: string, ref: RpcSourceRef]> {
  return listRpcSourceEntriesForOwners(findSessionControllerEntries(target.sessionKey, target));
}

export function registerRpcSource(runId: string, ref: RpcSourceRef, onRemoved?: () => void): void {
  if (ref.input.protocolRunId !== runId) {
    throw new Error("RPC source protocol ID does not match its index key");
  }
  const sources = rpcSourcesByRunId.get(runId) ?? new Set<RpcSourceRef>();
  const matchesGateway = captureGatewayScopeMatcher(getGatewayContextResolver(ref.input));
  if ([...sources].some((source) => matchesGateway(source.input))) {
    throw new Error(`RPC source already registered for run ${runId}`);
  }
  sources.add(ref);
  rpcSourcesByRunId.set(runId, sources);
  const owner = ref.input.mailbox.owner;
  let ownerSources = rpcSourcesByOwner.get(owner);
  if (!ownerSources) {
    ownerSources = new Map();
    rpcSourcesByOwner.set(owner, ownerSources);
  }
  ownerSources.set(ref, runId);
  ref.input.custody.rpcAccepted = true;
  notifyGatewayWorkMetricsChanged(owner.aliases);
  if (onRemoved) {
    rpcSourceRemovalByRef.set(ref, onRemoved);
  }
  const settled = () => removeRpcSource(runId, ref);
  void ref.input.settlement.promise.then(settled, settled);
}

export function retireRpcSource(runId: string, expected?: RpcSourceRef): boolean {
  const ref = expected ?? getRpcSource(runId);
  if (
    !ref ||
    ref.input.protocolRunId !== runId ||
    rpcSourcesByRunId.get(runId)?.has(ref) !== true
  ) {
    return false;
  }
  if (
    ref.adapter.projectSessionTerminalPending === true &&
    !ref.adapter.projectSessionTerminalPersistence
  ) {
    markSessionControllerInputRetiring(ref.input);
    return true;
  }
  retireSessionControllerInput(ref.input);
  if (ref.input.phase === "consumed" && !ref.input.mailbox.entries.includes(ref.input)) {
    removeRpcSource(runId, ref);
  }
  return true;
}

export function isRpcSourceQueued(ref: RpcSourceRef | undefined): boolean {
  return (
    ref !== undefined &&
    isSessionControllerSourceQueued(ref.input) &&
    !ref.input.custody.cancellationRetired &&
    !ref.input.abortSignal.aborted
  );
}

export function isEnqueuedRpcSource(ref: RpcSourceRef): boolean {
  return ref.input.custody.enqueued === true && isRpcSourceQueued(ref);
}

export function isRpcSourceWaitingForTurn(ref: RpcSourceRef): boolean {
  return (
    isRpcSourceQueued(ref) &&
    !ref.input.claim &&
    ref.input.phase !== "injecting" &&
    !ref.input.retirementRequested &&
    !ref.adapter.terminalOutcomeObserved &&
    ref.adapter.projectSessionTerminalObservedAt === undefined &&
    ref.adapter.projectSessionTerminalPending !== true &&
    ref.adapter.projectSessionTerminalPersistence === undefined &&
    ref.adapter.projectSessionTerminalPersisted !== true
  );
}

export async function saveQueuedAgentStops<T>(
  inputs: Iterable<SessionControllerInput>,
  cancel: (failures: unknown[]) => T,
  assertCurrent?: () => void,
  onSaved?: (runId: string) => void,
): Promise<Awaited<T>> {
  const failures: unknown[] = [];
  const held: SessionControllerInput[] = [];
  const holds: ReturnType<typeof holdSessionControllerSourceWithdrawal>[] = [];
  for (const input of inputs) {
    const runId = input.protocolRunId;
    const entry = runId && getRpcSourceForSignal(runId, input.abortSignal);
    if (
      !entry ||
      entry.adapter.kind !== "agent" ||
      !entry.adapter.stopQueuedInput ||
      !isRpcSourceWaitingForTurn(entry)
    ) {
      continue;
    }
    try {
      holds.push(holdSessionControllerSourceWithdrawal(input));
      held.push(input);
      await saveQueuedAgentStop(entry.adapter.stopQueuedInput, () => {
        assertCurrent?.();
        return isRpcSourceRegistered(entry) && isRpcSourceWaitingForTurn(entry);
      });
      onSaved?.(runId);
    } catch (error) {
      failures.push(error);
    }
  }
  return await cancelHeldAgentInputs(holds, held, () => cancel(failures));
}

export function isRpcSourceExecuting(ref: RpcSourceRef | undefined): boolean {
  const claim = ref?.input.claim;
  const operation = claim?.operation;
  return (
    ref !== undefined &&
    operation !== undefined &&
    !claim?.released &&
    !operation.result &&
    isCurrentSessionControllerOperation(operation) &&
    hasReplyOperationExecutionStarted(operation) &&
    !operation.abortSignal.aborted &&
    !ref.input.abortSignal.aborted
  );
}

export function isRpcSourceActive(ref: RpcSourceRef | undefined): boolean {
  return isRpcSourceExecuting(ref) && getRpcSourceProjectSessionActive(ref) !== false;
}

export function resolveRpcSourceSessionProgressState(
  ref: RpcSourceRef | undefined,
): "queued" | "running" | undefined {
  if (
    !ref ||
    ref.input.phase === "consumed" ||
    ref.input.retirementRequested ||
    ref.input.custody.cancellationRetired ||
    ref.input.abortSignal.aborted ||
    getRpcSourceProjectSessionActive(ref) === false
  ) {
    return undefined;
  }
  const claim = ref.input.claim;
  const operation = claim?.operation;
  if (
    (claim === undefined && ref.input.custody.rpcAccepted !== true) ||
    claim?.released ||
    operation?.result ||
    (operation !== undefined &&
      (!isCurrentSessionControllerOperation(operation) || operation.abortSignal.aborted))
  ) {
    return undefined;
  }
  return ref.input.phase === "waiting" || operation?.phase === "waiting_for_global_lane"
    ? "queued"
    : "running";
}

export function getRpcSourceProjectSessionActive(
  ref: RpcSourceRef | undefined,
): boolean | undefined {
  if (
    ref?.adapter.projectSessionTerminalPending === true ||
    ref?.adapter.projectSessionTerminalPersisted === true
  ) {
    return false;
  }
  const operation = ref?.input.claim?.operation;
  const attachment = operation && getSessionControllerEntryForOperation(operation).attachment;
  if (attachment && attachment.operation === operation) {
    return attachment.projectSessionActive;
  }
  return ref?.input.retirementRequested === true ? false : undefined;
}

export function setRpcSourceProjectSessionActive(
  ref: RpcSourceRef,
  active: boolean | undefined,
): void {
  const operation = ref.input.claim?.operation;
  if (!operation) {
    return;
  }
  const entry = getSessionControllerEntryForOperation(operation);
  if (entry.active !== operation) {
    return;
  }
  if (entry.attachment?.operation === operation) {
    entry.attachment.projectSessionActive = active;
  } else {
    entry.attachment = { operation, projectSessionActive: active };
  }
  notifyGatewayWorkMetricsChanged(entry.aliases);
}

export function setRpcSourceTerminalProjection(
  ref: RpcSourceRef,
  pending: boolean | undefined,
  persisted = ref.adapter.projectSessionTerminalPersisted,
): void {
  const adapter = ref.adapter;
  const wasTerminal =
    adapter.projectSessionTerminalPending || adapter.projectSessionTerminalPersisted;
  adapter.projectSessionTerminalPending = pending;
  adapter.projectSessionTerminalPersisted = persisted;
  if (Boolean(wasTerminal) !== Boolean(pending || persisted)) {
    notifyGatewayWorkMetricsChanged(ref.input.mailbox.owner.aliases);
  }
}

export function getRpcSourceStartedAt(ref: RpcSourceRef): number | undefined {
  if (ref.adapter.timing) {
    return ref.adapter.timing.startedAtMs;
  }
  const operation = ref.input.claim?.operation;
  return operation && hasReplyOperationExecutionStarted(operation)
    ? operation.startedAtMs
    : undefined;
}

/** @internal Exposed for unit tests only. */
export function getRpcSourceExpiresAt(ref: RpcSourceRef): number | undefined {
  return ref.adapter.timing?.expiresAtMs;
}

function canStartRpcSource(ref: RpcSourceRef): boolean {
  return (
    isRpcSourceRegistered(ref) &&
    ref.input.phase !== "consumed" &&
    !ref.input.retirementRequested &&
    !ref.input.custody.cancellationRetired &&
    !ref.input.abortSignal.aborted &&
    !ref.adapter.abortStopReason &&
    !ref.adapter.terminalOutcomeObserved &&
    !ref.adapter.projectSessionTerminalPending &&
    !ref.adapter.projectSessionTerminalPersisted &&
    ref.adapter.projectSessionTerminalObservedAt === undefined
  );
}

export function initializeRpcSourceTiming(
  ref: RpcSourceRef,
  params: {
    timeoutMs: number;
    now?: number;
    expiresAtMs?: number;
    fixedDeadline?: boolean;
    onQueueTimeout?: () => void;
  },
): void {
  if (ref.adapter.timing) {
    throw new Error("RPC source timing is already initialized");
  }
  const runId = ref.input.protocolRunId;
  if (runId === undefined || !isRpcSourceRegistered(ref)) {
    throw new Error("RPC source timing requires a registered source");
  }
  const now = params.now ?? Date.now();
  let queueTimer: ReturnType<typeof setTimeout> | undefined;
  let queueExpired = false;
  const cancelQueueDeadline = () => {
    clearTimeout(queueTimer);
    queueTimer = undefined;
  };
  const timing: RpcSourceTiming = {
    queuedAtMs: resolveDateTimestampMs(now, 0),
    expiresAtMs:
      params.expiresAtMs === undefined
        ? (ref.adapter.kind === "agent" ? resolveAgentRunExpiresAtMs : resolveChatRunExpiresAtMs)({
            now,
            timeoutMs: params.timeoutMs,
          })
        : (asDateTimestampMs(params.expiresAtMs) ?? 0),
    queueDeadlineAtMs: params.onQueueTimeout ? monotonicNow() + params.timeoutMs : undefined,
    timeoutMs: params.timeoutMs,
    cancelQueueDeadline,
    expireQueue() {
      if (!queueExpired && timing.startedAtMs === undefined && canStartRpcSource(ref)) {
        queueExpired = true;
        cancelQueueDeadline();
        params.onQueueTimeout?.();
      }
    },
  };
  ref.adapter.timing = timing;
  if (!canStartRpcSource(ref)) {
    return;
  }
  const unregisterDeadline = registerAgentRunDeadlineRenewer(runId, () => {
    if (params.fixedDeadline || !canStartRpcSource(ref) || timing.startedAtMs === undefined) {
      return false;
    }
    const renewedAt = Date.now();
    if (!isFutureDateTimestampMs(timing.expiresAtMs, { nowMs: renewedAt })) {
      return false;
    }
    const expiresAtMs = resolveAgentRunExpiresAtMs({ now: renewedAt, timeoutMs: timing.timeoutMs });
    if (expiresAtMs <= timing.expiresAtMs) {
      return false;
    }
    timing.expiresAtMs = expiresAtMs;
    return true;
  });
  const dispose = () => {
    cancelQueueDeadline();
    unregisterDeadline();
    ref.input.abortSignal.removeEventListener("abort", dispose);
  };
  ref.input.abortSignal.addEventListener("abort", dispose, { once: true });
  void ref.input.settlement.promise.then(dispose, dispose);
  if (timing.queueDeadlineAtMs !== undefined && canStartRpcSource(ref)) {
    queueTimer = setTimeout(
      timing.expireQueue,
      Math.max(0, remainingMonotonicMs(timing.queueDeadlineAtMs)),
    );
    queueTimer.unref();
  }
}

export function markRpcSourceExecutionStarted(ref: RpcSourceRef): boolean {
  const timing = ref.adapter.timing;
  if (!timing || timing.startedAtMs !== undefined || !canStartRpcSource(ref)) {
    return false;
  }
  const now = Date.now();
  if (
    timing.queueDeadlineAtMs !== undefined &&
    remainingMonotonicMs(timing.queueDeadlineAtMs) <= 0
  ) {
    timing.expireQueue();
    return false;
  }
  timing.startedAtMs = now;
  timing.cancelQueueDeadline();
  if (ref.adapter.kind === "agent" && isFutureDateTimestampMs(timing.expiresAtMs, { nowMs: now })) {
    timing.expiresAtMs = resolveAgentRunExpiresAtMs({ now, timeoutMs: timing.timeoutMs });
  }
  notifyGatewayWorkMetricsChanged(ref.input.mailbox.owner.aliases);
  return true;
}

export function requestRpcSourceCancellation(
  ref: RpcSourceRef,
  reason: unknown,
  assertCurrent: () => void = () => {},
): boolean {
  const capture = captureSessionControllerStop({ inputs: [ref.input] });
  return cancelCapturedSessionControllerSource(capture, {
    reason,
    cause: readAgentRunAbortCause(reason),
    assertCurrent,
  }).abortedInputs.includes(ref.input);
}

export function listRpcSourceEntriesForSession(params: {
  sessionKeys: Iterable<string>;
  sessionIds?: Iterable<string | undefined>;
  requiredSessionId?: string;
  agentId?: string;
  defaultAgentId?: string;
  queuedOnly?: boolean;
  storeScope?: string;
  resolveGatewayContext?: GatewayContextResolver;
}): Array<{ runId: string; entry: RpcSourceRef }> {
  const keys = new Set(params.sessionKeys);
  const ids = new Set(params.sessionIds ?? []);
  const matchesGateway = Object.hasOwn(params, "resolveGatewayContext")
    ? captureGatewayScopeMatcher(params.resolveGatewayContext)
    : () => true;
  return listRpcSourceEntries().flatMap(([runId, entry]) => {
    const identity = getRpcSourceIdentity(entry);
    const matches =
      (params.storeScope === undefined || entry.input.target?.storeScope === params.storeScope) &&
      matchesGateway(entry.input) &&
      (!params.queuedOnly || isRpcSourceQueued(entry)) &&
      (keys.has(identity.sessionKey) || ids.has(identity.sessionId)) &&
      (params.requiredSessionId === undefined ||
        (keys.has(identity.sessionKey) && identity.sessionId === params.requiredSessionId)) &&
      (!params.agentId ||
        chatRunBelongsToAgent(
          {
            agentId: identity.agentId,
            sessionKey: identity.sessionKey,
            defaultAgentId: params.defaultAgentId,
          },
          params.agentId,
        ));
    return matches ? [{ runId, entry }] : [];
  });
}
