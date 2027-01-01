import { racePromiseWithAbortSignal, raceWithTimeout } from "@openclaw/retry";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { getGatewayResourceProfile } from "../../infra/gateway-resource-profile.js";
import { readHostFreeMemoryBytes, readProcessMemory } from "../../infra/host-memory.js";
import type {
  CliBackendLiveSessionCapability,
  CliBackendLiveSessionCloseReason,
  CliBackendLiveSessionHandle,
} from "../../plugins/cli-backend.types.js";
import { getOwnedStdioStartupCleanup, OwnedStdioCleanupError } from "../../process/owned-stdio.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "../../process/supervisor/cancellation-policy.js";
import { createDeferredCore, type Deferred } from "../../shared/deferred.js";
import { CLI_LIVE_SESSION_BUSY_TEXT } from "../../shared/run-failure-notice.js";
import {
  CLI_LIVE_SESSION_CLEANUP_TIMEOUT_ERROR_CODE,
  CLI_LIVE_SESSION_HOST_MEMORY_ERROR_CODE,
  CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
  FailoverError,
} from "../failover/error.js";
import { AGENT_LANE_SUBAGENT } from "../lanes.js";
import { isRecordedModelFallbackStop } from "../model-fallback-stop.js";
import type { OperationalRunInstanceRef } from "../operational-run-instance.js";
import { captureAgentCleanupScope, recordAgentCleanupFailure } from "../run-cleanup-timeout.js";
import { resolveModelCallUrgency } from "../run-trigger.js";
import { preserveCliRequiredCleanupStop, runCliCleanup } from "./cleanup.js";
import { createCliFailoverError } from "./exit-error.js";
import { cliBackendLog } from "./log.js";
import type { PreparedCliRunContext } from "./types.js";

const BASE_LIVE_SESSIONS = 16;
const MAX_LIVE_SESSIONS = 64;
const BYTES_PER_LIVE_SESSION = 2 * 1024 ** 3;
const IDLE_RETIREMENT_GRACE_MS = 1_000;
const DEFAULT_MIN_FREE_MEMORY_MIB = 1024;

type CliLiveSessionOwner = {
  backendId: string;
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
};

type CliLiveSessionRecord = {
  beforeEncoding?: string;
  warmHold?: { turns: number; resumeTimer?: () => void };
  handle: CliBackendLiveSessionHandle;
  owner: PreparedCliRunContext["preparedBackend"];
  cleanup?: () => Promise<void>;
  cleanupPromise?: Promise<void>;
  slowRetirement?: boolean;
  checkingExit?: boolean;
  capture?: {
    token: string;
    key: string;
    revoke: () => void;
  };
};

type Waiter = {
  context: PreparedCliRunContext;
  signal: AbortSignal;
  foreground: boolean;
  key: string;
  checkedDetached?: boolean;
  cleanupScope?: ReturnType<typeof captureAgentCleanupScope>;
  ready: Deferred;
};

const liveSessions = new Map<string, CliLiveSessionRecord>();
const retiringSessions = new Map<string, CliLiveSessionRecord>();
const exitingProcesses = new Set<CliLiveSessionRecord>();
const unconfirmedExits = new Set<CliLiveSessionRecord>();
const pendingExitCleanups = new Set<Promise<void>>();
const disposalCleanups = new Set<Promise<void>[]>();
const retiringSessionHandles = new WeakSet<CliBackendLiveSessionHandle>();

let unconfirmedStartups = 0;
const starting = new Set<AbortSignal>();
const launching = new Set<AbortSignal | CliLiveSessionRecord>();
const slotDeadlines = new WeakMap<OperationalRunInstanceRef, number>();
const waiters: Waiter[] = [];
let recheckTimer: NodeJS.Timeout | undefined;
let exitRecheckUntil = 0;

function isForegroundStart(context: PreparedCliRunContext): boolean {
  const run = context.params;
  const userRequest =
    run.currentInboundEventKind === "user_request" ||
    (run.trigger === "user" && run.inputProvenance?.kind === "external_user");
  return (
    run.currentInboundEventKind !== "room_event" &&
    run.lane !== AGENT_LANE_SUBAGENT &&
    (userRequest || !run.sessionEntry?.swarmCollector) &&
    run.inputProvenance?.sourceTool !== "sessions_send" &&
    run.inputProvenance?.sourceTool !== "sessions_spawn" &&
    resolveModelCallUrgency(
      userRequest && run.spawnedBy ? { ...run, spawnedBy: undefined } : run,
    ) === "foreground"
  );
}

function occupiedSlots(): number {
  return (
    liveSessions.size +
    starting.size +
    exitingProcesses.size +
    unconfirmedExits.size +
    unconfirmedStartups
  );
}

function automaticSlotLimit(): number {
  const host = getGatewayResourceProfile();
  if (!host) {
    return BASE_LIVE_SESSIONS;
  }
  const capacity = Math.min(
    host.cpus * 2,
    Math.floor(host.memoryLimitBytes / BYTES_PER_LIVE_SESSION),
  );
  return Math.max(BASE_LIVE_SESSIONS, Math.min(MAX_LIVE_SESSIONS, capacity));
}

function slotLimit(context: PreparedCliRunContext, foreground: boolean): number {
  const config = getRuntimeConfigSnapshot() ?? context.params.config;
  const total = config?.agents?.defaults?.cliLiveSessionMax ?? automaticSlotLimit();
  return !foreground && total > BASE_LIVE_SESSIONS ? total - 1 : total;
}

function refuseBusyStartIfConfigured(
  context: PreparedCliRunContext,
  foreground: boolean,
  queued = false,
): void {
  if (!context.params.config?.agents?.defaults?.cliLiveSessionFailFast) {
    return;
  }
  const limit = slotLimit(context, foreground);
  let occupied = occupiedSlots() - (queued ? exitingProcesses.size : 0);
  if (occupied < limit) {
    return;
  }
  for (const record of liveSessions.values()) {
    if (isIdleCandidate(record) && --occupied < limit) {
      return;
    }
  }
  if (unconfirmedExits.size && !recheckTimer) {
    void recheckUnconfirmedExits().catch(logCleanupFailure);
  }
  throw createSlotRefusal(context, "busy");
}

function tryReserveSlot(
  context: PreparedCliRunContext,
  signal: AbortSignal,
  foreground: boolean,
  canWait = true,
): "capacity" | "memory" | "priority" | "reserved" {
  const occupied = occupiedSlots();
  if (occupied >= slotLimit(context, foreground)) {
    return "capacity";
  }
  if (!foreground && retiringSessions.size && waiters.length) {
    const replacements = new Set<string>();
    for (const entry of waiters) {
      if (entry.foreground && !entry.signal.aborted) {
        const retiring = retiringSessions.get(entry.key);
        if (retiring && !exitingProcesses.has(retiring)) {
          replacements.add(entry.key);
        }
      }
    }
    if (occupied + replacements.size >= slotLimit(context, true)) {
      return "priority";
    }
  }
  const floor = minimumFreeBytes(context);
  if (floor > 0) {
    const extra = occupied >= BASE_LIVE_SESSIONS;
    const hostFree = readHostFreeMemoryBytes();
    const free = extra ? Math.min(hostFree, readProcessMemory().availableBytes ?? 0) : hostFree;
    const required = floor + (extra ? BYTES_PER_LIVE_SESSION : 0);
    const reserved = extra ? launching.size * BYTES_PER_LIVE_SESSION : 0;
    if (free - reserved < required) {
      if (canWait) {
        if (!activeRetirementCount() && evictOneIdleSession()) {
          return "memory";
        }
        if (exitingProcesses.size || (extra && hostFree >= floor)) {
          return "memory";
        }
      }
      if (free >= required) {
        return "memory";
      }
      throw createCapacityError(
        context,
        "Host memory is too low for another CLI live session.",
        CLI_LIVE_SESSION_HOST_MEMORY_ERROR_CODE,
      );
    }
  }
  starting.add(signal);
  launching.add(signal);
  return "reserved";
}

function activeRetirementCount(): number {
  let count = 0;
  for (const record of exitingProcesses) {
    if (!record.slowRetirement) {
      count += 1;
    }
  }
  return count;
}

function evictOneIdleSession(): boolean {
  for (const record of liveSessions.values()) {
    if (isIdleCandidate(record) && evictIdleSession(record)) {
      return true;
    }
  }
  return false;
}

function isEligibleWaiter({ key, signal }: Waiter): boolean {
  return !signal.aborted && !liveSessions.has(key) && !retiringSessions.has(key);
}

function makeRoomForWaiters(eligible: Waiter[]): void {
  if (activeRetirementCount() >= waiters.length) {
    return;
  }
  if (unconfirmedExits.size > 0) {
    const demand = eligible.find((entry) => !entry.checkedDetached);
    if (demand) {
      demand.checkedDetached = true;
      void recheckUnconfirmedExits().catch(logCleanupFailure).finally(admitWaitingStarts);
      return;
    }
  }
  evictOneIdleSession();
}

function evictIdleSession(record: CliLiveSessionRecord): boolean {
  try {
    record.handle.close("idle");
    return true;
  } catch (error) {
    logCleanupFailure(error);
    return false;
  }
}

function isIdleCandidate(record: CliLiveSessionRecord): boolean {
  try {
    return !record.warmHold && !record.cleanupPromise && record.handle.isIdle();
  } catch (error) {
    logCleanupFailure(error);
    return false;
  }
}

function logCleanupFailure(error: unknown): void {
  cliBackendLog.warn(`cli live session cleanup failed: ${String(error)}`);
}

function hasPendingExitRecheck(): boolean {
  return unconfirmedExits.size > 0 && (waiters.length > 0 || performance.now() < exitRecheckUntil);
}

function clearRecheckTimer(): void {
  clearTimeout(recheckTimer);
  recheckTimer = undefined;
}

function scheduleRecheck(): void {
  if (recheckTimer || (!waiters.length && !hasPendingExitRecheck())) {
    return;
  }
  recheckTimer = setTimeout(() => {
    recheckTimer = undefined;
    if (hasPendingExitRecheck()) {
      void recheckUnconfirmedExits()
        .catch(logCleanupFailure)
        .finally(() => {
          admitWaitingStarts();
          scheduleRecheck();
        });
    }
    if (waiters.length > 0) {
      admitWaitingStarts();
    }
  }, IDLE_RETIREMENT_GRACE_MS);
  recheckTimer.unref();
}

function admitWaitingStarts(): void {
  while (waiters.length > 0) {
    const eligible = waiters.filter(isEligibleWaiter);
    const next = eligible.find((entry) => entry.foreground) ?? eligible[0];
    if (!next || next.cleanupScope) {
      return;
    }
    try {
      const result = tryReserveSlot(next.context, next.signal, next.foreground);
      if (result !== "reserved") {
        if (result === "capacity") {
          refuseBusyStartIfConfigured(next.context, next.foreground, true);
          makeRoomForWaiters(eligible);
        }
        scheduleRecheck();
        return;
      }
    } catch (error) {
      waiters.splice(waiters.indexOf(next), 1);
      next.ready.reject(error);
      continue;
    }
    waiters.splice(waiters.indexOf(next), 1);
    next.ready.resolve();
  }
  if (!hasPendingExitRecheck()) {
    clearRecheckTimer();
  }
}

async function waitForAdmission(
  entry: Waiter,
  replace: boolean,
  onWait?: (waiting: boolean) => void,
): Promise<void> {
  const { context, signal, foreground } = entry;
  const instance = context.params.admittedRunContext.operationalRunInstance;
  const now = performance.now();
  const deadline = slotDeadlines.get(instance);
  if (deadline !== undefined && deadline <= now) {
    throw createSessionLimitError(context, signal, entry.cleanupScope);
  }
  const internalDeadline = foreground
    ? undefined
    : (deadline ?? now + resolveTimeoutMs("agent.cli-session-slot", 10_000, context.params.config));
  if (internalDeadline !== undefined) {
    slotDeadlines.set(instance, internalDeadline);
  }
  const wait = async (operation: () => Promise<void>, queueDeadline?: number) => {
    signal.throwIfAborted();
    const start = performance.now();
    const remaining = Math.min(
      internalDeadline === undefined ? Infinity : internalDeadline - start,
      queueDeadline === undefined ? Infinity : (queueDeadline - start) / 2,
    );
    if (remaining === Infinity) {
      return racePromiseWithAbortSignal(operation, signal);
    }
    const expire = () => {
      slotDeadlines.set(instance, 0);
      throw createSessionLimitError(context, signal, entry.cleanupScope);
    };
    if (remaining <= 0) {
      return expire();
    }
    await raceWithTimeout(operation(), Math.ceil(remaining), expire, { signal });
  };
  onWait?.(true);
  try {
    waiters.push(entry);
    if (replace) {
      entry.cleanupScope ??= captureAgentCleanupScope();
      await wait(() => Promise.race([entry.ready.promise, restartCliLiveSession(context, signal)]));
      entry.cleanupScope = undefined;
    }
    await wait(() => {
      admitWaitingStarts();
      return entry.ready.promise;
    }, context.params.getFallbackQueueDeadlineAtMs?.());
  } finally {
    if (signal.aborted) {
      slotDeadlines.set(instance, 0);
    }
  }
  signal.throwIfAborted();
  onWait?.(false);
}

export async function prepareCliLiveSessionStart(
  context: PreparedCliRunContext,
  signal: AbortSignal,
  onWait?: (waiting: boolean) => void,
  forceNewSession = false,
): Promise<void> {
  signal.throwIfAborted();
  const key = buildCliLiveSessionKey(context);
  const live = liveSessions.has(key);
  if ((live && !forceNewSession) || starting.has(signal)) {
    return;
  }
  const retiring = retiringSessions.get(key);
  const foreground = isForegroundStart(context);
  if (!live && !retiring) {
    if (forceNewSession && context.preparedBackend.closeLiveSession) {
      await restartCliLiveSession(context, signal);
    }
    if (waiters.length > 0) {
      admitWaitingStarts();
    }
    const earlier = waiters.some(
      (entry) => (entry.foreground || !foreground) && isEligibleWaiter(entry),
    );
    const deadline = slotDeadlines.get(context.params.admittedRunContext.operationalRunInstance);
    const canWait = deadline === undefined || deadline > performance.now();
    if (!earlier && tryReserveSlot(context, signal, foreground, canWait) === "reserved") {
      if (unconfirmedExits.size && !recheckTimer) {
        void recheckUnconfirmedExits().catch(logCleanupFailure);
      }
      return;
    }
    refuseBusyStartIfConfigured(context, foreground);
  }
  const entry: Waiter = {
    key,
    context,
    signal,
    foreground,
    cleanupScope: retiring ? captureAgentCleanupScope() : undefined,
    ready: createDeferredCore(),
  };
  try {
    await waitForAdmission(entry, live || Boolean(retiring), onWait);
  } catch (error) {
    starting.delete(signal);
    launching.delete(signal);
    if (
      !signal.aborted &&
      isRecordedModelFallbackStop(error) &&
      !(
        error instanceof FailoverError && error.code === CLI_LIVE_SESSION_CLEANUP_TIMEOUT_ERROR_CODE
      )
    ) {
      slotDeadlines.delete(context.params.admittedRunContext.operationalRunInstance);
    }
    throw error;
  } finally {
    entry.cleanupScope = undefined;
    const index = waiters.indexOf(entry);
    if (index !== -1) {
      waiters.splice(index, 1);
    }
    if (!starting.has(signal)) {
      admitWaitingStarts();
    }
  }
}

export function finishCliLiveSessionTurn(signal: AbortSignal): void {
  starting.delete(signal);
  launching.delete(signal);
  admitWaitingStarts();
}

function buildCliLiveRegistryKey(owner: CliLiveSessionOwner): string {
  return `${owner.backendId}:${buildCliLiveOwnerKey(owner)}`;
}

export function buildCliLiveOwnerKey(input: Omit<CliLiveSessionOwner, "backendId">): string {
  return sha256Hex(
    JSON.stringify({
      agentId: input.agentId,
      sessionId: input.sessionId,
      sessionKey: input.sessionKey,
    }),
  );
}

function buildCliLiveSessionKey(context: PreparedCliRunContext): string {
  return buildCliLiveRegistryKey({
    backendId: context.backendResolved.id,
    agentId: context.params.agentId,
    sessionId: context.params.sessionId,
    sessionKey: context.params.sessionKey,
  });
}

export function getCliLiveSessionGeneration(owner: CliLiveSessionOwner): string | undefined {
  return liveSessions.get(buildCliLiveRegistryKey(owner))?.handle.generation;
}

export async function closeCliLiveSession(
  context: PreparedCliRunContext,
  reason: CliBackendLiveSessionCloseReason,
): Promise<void> {
  await runCliCleanup(context.params, "cli-live-session-close", async () => {
    await context.preparedBackend.closeLiveSession?.(reason);
  });
}

export async function restartCliLiveSession(
  context: PreparedCliRunContext,
  signal = context.params.abortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const key = buildCliLiveSessionKey(context);
  const record = liveSessions.get(key);
  const retiring = retiringSessions.get(key);
  await runCliCleanup(
    context.params,
    "cli-live-session-close",
    async () => {
      signal?.throwIfAborted();
      if (retiring) {
        await settleRetirement(key, retiring);
      }
      await context.preparedBackend.closeLiveSession?.("restart");
    },
    "required",
  );
  if (record) {
    await runCliCleanup(
      context.params,
      "cli-live-session-restart",
      () => {
        signal?.throwIfAborted();
        return closeRecord(record, "restart");
      },
      "required",
    );
  }
  signal?.throwIfAborted();
}

async function releaseDetachedExit(record: CliLiveSessionRecord): Promise<void> {
  launching.delete(record);
  retiringSessionHandles.delete(record.handle);
  const cleanup = Promise.resolve().then(() => record.cleanup?.());
  pendingExitCleanups.add(cleanup);
  for (const cleanups of disposalCleanups) {
    cleanups.push(cleanup);
  }
  try {
    admitWaitingStarts();
    await cleanup;
  } finally {
    pendingExitCleanups.delete(cleanup);
  }
}

function detachUnconfirmedExit(record: CliLiveSessionRecord, error: unknown): void {
  const startup =
    error instanceof OwnedStdioCleanupError ? getOwnedStdioStartupCleanup(error) : undefined;
  if (startup) {
    unconfirmedStartups++;
    void startup
      .then(async (confirmed) => {
        if (confirmed) {
          unconfirmedStartups--;
          await releaseDetachedExit(record);
        }
      })
      .catch(logCleanupFailure);
    return;
  }
  unconfirmedExits.add(record);
  exitRecheckUntil = performance.now() + GRACEFUL_CANCEL_TIMEOUT_MS;
  scheduleRecheck();
}

async function recheckUnconfirmedExits(): Promise<void> {
  const checks = Array.from(unconfirmedExits, async (record) => {
    if (record.checkingExit) {
      return;
    }
    record.checkingExit = true;
    try {
      await record.handle.waitForExit();
    } catch {
      return;
    } finally {
      record.checkingExit = false;
    }
    unconfirmedExits.delete(record);
    await releaseDetachedExit(record);
  });
  await Promise.all(checks);
}

function settleRetirement(key: string, record: CliLiveSessionRecord): Promise<void> {
  if (record.cleanupPromise) {
    return record.cleanupPromise;
  }
  exitingProcesses.add(record);
  const grace = setTimeout(() => {
    record.slowRetirement = true;
    admitWaitingStarts();
  }, IDLE_RETIREMENT_GRACE_MS);
  grace.unref();
  record.cleanupPromise = Promise.resolve().then(async () => {
    try {
      await record.handle.waitForExit();
      launching.delete(record);
    } catch (error) {
      retiringSessions.delete(key);
      detachUnconfirmedExit(record, error);
      throw error;
    } finally {
      clearTimeout(grace);
      exitingProcesses.delete(record);
      if (!retiringSessions.has(key) || record.cleanup) {
        admitWaitingStarts();
      }
    }
    try {
      if (record.cleanup) {
        await record.cleanup();
      }
    } finally {
      retiringSessionHandles.delete(record.handle);
      retiringSessions.delete(key);
      admitWaitingStarts();
    }
  });
  void record.cleanupPromise.catch(logCleanupFailure);
  return record.cleanupPromise;
}

async function closeRecord(
  record: CliLiveSessionRecord,
  reason: CliBackendLiveSessionCloseReason,
): Promise<void> {
  if (!record.cleanupPromise) {
    record.handle.close(reason);
  }
  await (record.cleanupPromise ?? record.handle.waitForExit());
}

export async function disposeAllCliLiveSessions(): Promise<void> {
  exitRecheckUntil = 0;
  clearRecheckTimer();
  for (const entry of waiters.splice(0)) {
    entry.ready.reject(new Error("CLI live sessions are shutting down."));
  }
  const cleanups = [...pendingExitCleanups];
  disposalCleanups.add(cleanups);
  try {
    const results = await Promise.allSettled([
      recheckUnconfirmedExits(),
      ...Array.from(retiringSessions, ([key, record]) => settleRetirement(key, record)),
      ...Array.from(liveSessions.values()).map((record) => closeRecord(record, "abort")),
    ]);
    while (cleanups.length) {
      results.push(...(await Promise.allSettled(cleanups.splice(0))));
    }
    const failure = results.find((result) => result.status === "rejected");
    if (failure) {
      throw failure.reason;
    }
  } finally {
    disposalCleanups.delete(cleanups);
  }
}

function retainCleanup(context: PreparedCliRunContext, record: CliLiveSessionRecord): void {
  const owner = context.preparedBackend;
  record.owner = owner;
  owner.closeLiveSession = async (reason) => {
    if (record.owner === owner || record.cleanupPromise) {
      await closeRecord(record, reason);
    }
  };
}

function createCapacityError(
  context: PreparedCliRunContext,
  message: string,
  code: string,
  userMessage?: string,
) {
  return new FailoverError(message, {
    reason: "overloaded",
    code,
    userMessage,
    provider: context.params.provider,
    model: context.modelId,
    sessionId: context.params.sessionId,
    lane: context.params.lane,
  });
}

export function createSessionLimitError(
  context: PreparedCliRunContext,
  signal?: AbortSignal,
  cleanupScope = signal
    ? waiters.find((entry) => entry.signal === signal)?.cleanupScope
    : undefined,
) {
  if (cleanupScope) {
    const failure = createCapacityError(
      context,
      "The previous CLI live session did not finish closing in time.",
      CLI_LIVE_SESSION_CLEANUP_TIMEOUT_ERROR_CODE,
    );
    cleanupScope(recordAgentCleanupFailure);
    preserveCliRequiredCleanupStop(failure);
    return failure;
  }
  return createSlotRefusal(context, "expired");
}

function createSlotRefusal(context: PreparedCliRunContext, mode: "busy" | "expired") {
  return createCapacityError(
    context,
    "Too many CLI live sessions are active.",
    CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
    mode === "busy" && context.params.config?.agents?.defaults?.cliLiveSessionFailFast
      ? CLI_LIVE_SESSION_BUSY_TEXT
      : undefined,
  );
}

export function assertCliLiveSessionCapacity(context: PreparedCliRunContext): void {
  if (
    acceptsCliLiveSession(context) &&
    !liveSessions.has(buildCliLiveSessionKey(context)) &&
    !exitingProcesses.size &&
    occupiedSlots() >= slotLimit(context, false) &&
    !Array.from(liveSessions.values()).some(isIdleCandidate)
  ) {
    throw createSlotRefusal(context, "busy");
  }
}

function minimumFreeBytes(context: PreparedCliRunContext): number {
  const minFreeMiB =
    context.params.config?.agents?.defaults?.cliLiveSessionMinFreeMiB ??
    DEFAULT_MIN_FREE_MEMORY_MIB;
  return minFreeMiB * 1024 ** 2;
}

export function acceptsCliLiveSession(context: {
  executionTarget: PreparedCliRunContext["executionTarget"];
  preparedBackend: Pick<PreparedCliRunContext["preparedBackend"], "backend">;
}): boolean {
  return (
    context.executionTarget.kind === "plugin" &&
    context.preparedBackend.backend.liveSession !== undefined &&
    context.preparedBackend.backend.output === "jsonl" &&
    context.preparedBackend.backend.input === "stdin"
  );
}

export function holdWarmCliSession(context: PreparedCliRunContext) {
  const record = liveSessions.get(buildCliLiveSessionKey(context));
  if (!record) {
    return undefined;
  }
  const hold = (record.warmHold ??= { turns: 0, resumeTimer: record.handle.holdIdleTimeout?.() });
  hold.turns++;
  return () => {
    if (--hold.turns > 0) {
      return;
    }
    record.warmHold = undefined;
    try {
      hold.resumeTimer?.();
    } catch (error) {
      logCleanupFailure(error);
    }
  };
}

export function getCliLiveSessionBeforeEncoding(context: PreparedCliRunContext) {
  const record = liveSessions.get(buildCliLiveSessionKey(context));
  return record?.beforeEncoding ?? record?.handle.fingerprint;
}

export function createCliLiveSessionCapability(params: {
  beforeEncoding?: string;
  context: PreparedCliRunContext;
  argv: readonly string[];
  argv0?: string;
  env: Record<string, string>;
  captureKey?: string;
  beginCapture: (captureKey: string | undefined) => void;
  abortSignal: AbortSignal;
  requiredGeneration?: string;
  claimResources?: () => (() => Promise<void>) | undefined;
  onProcessActivated?: (reused: boolean) => void;
  onSlotWait?: (waiting: boolean) => void;
}): CliBackendLiveSessionCapability {
  const ownerKey = buildCliLiveSessionKey(params.context);
  let canReserveOnRegister = liveSessions.has(ownerKey);
  let startedHandle: CliBackendLiveSessionHandle | undefined;
  const context = params.context;
  const managedGrant = context.preparedBackend.mcpClientGrantCapture;
  const normalizeGrantToken = params.env.OPENCLAW_MCP_TOKEN === managedGrant?.transportToken;
  const normalizeMcpConfigPath = Boolean(context.preparedBackend.mcpConfigHash);
  const skillSnapshot = context.params.skillsSnapshot;
  const skillsFingerprint = skillSnapshot
    ? sha256Hex(
        JSON.stringify({
          promptHash: sha256Hex(skillSnapshot.prompt),
          skillFilter: skillSnapshot.skillFilter,
          skills: skillSnapshot.skills,
          librarySelections: skillSnapshot.librarySelections,
          resolvedSkills: (skillSnapshot.resolvedSkills ?? []).map((skill) => ({
            name: skill.name,
            description: skill.description,
            contentHash: skill.contentHash,
            filePath: skill.filePath,
            sourceInfo: skill.sourceInfo,
          })),
          version: skillSnapshot.resolvedSkills?.every((skill) => Boolean(skill.contentHash))
            ? undefined
            : skillSnapshot.version,
        }),
      )
    : undefined;
  const omittedValueFlags = new Set(
    [
      context.preparedBackend.backend.systemPromptArg,
      context.preparedBackend.backend.systemPromptFileArg,
      "--session-id",
      "--resume",
      "-r",
    ].filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
  );
  const unstableValueFlags = new Set(
    [
      normalizeMcpConfigPath ? "--mcp-config" : undefined,
      skillsFingerprint ? "--plugin-dir" : undefined,
      skillsFingerprint ? "--plugin-dir-no-mcp" : undefined,
    ].filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
  );
  const normalizedArgv: string[] = [];
  for (let index = 0; index < params.argv.length; index += 1) {
    const value = params.argv[index] ?? "";
    if (omittedValueFlags.has(value)) {
      index += 1;
      continue;
    }
    if ([...omittedValueFlags].some((flag) => value.startsWith(`${flag}=`))) {
      continue;
    }
    if (unstableValueFlags.has(value)) {
      normalizedArgv.push("<unstable>");
      index += 1;
      continue;
    }
    if ([...unstableValueFlags].some((flag) => value.startsWith(`${flag}=`))) {
      normalizedArgv.push("<unstable>");
      continue;
    }
    normalizedArgv.push(value);
  }

  const fingerprint = sha256Hex(
    JSON.stringify({
      argv: normalizedArgv,
      argv0: params.argv0,
      workspaceDirHash: sha256Hex(context.workspaceDir),
      cwdHash: context.cwdHash ?? sha256Hex(context.cwd ?? context.workspaceDir),
      provider: context.params.provider,
      model: context.normalizedModel,
      systemPromptHash: sha256Hex(context.systemPrompt),
      agentAccountId: context.params.agentAccountId,
      authProfileIdHash: context.effectiveAuthProfileId
        ? sha256Hex(context.effectiveAuthProfileId)
        : undefined,
      authEpochHash: context.authEpoch ? sha256Hex(context.authEpoch) : undefined,
      extraSystemPromptHash: context.extraSystemPromptHash,
      promptToolNamesHash: context.promptToolNamesHash,
      mcpResumeHash: context.preparedBackend.mcpResumeHash ?? context.preparedBackend.mcpConfigHash,
      credentialFingerprint: context.preparedBackend.secretInput?.fingerprint,
      nativeLoginOwnerHash:
        context.cliHistoryAdmission?.bindsNativeLogin &&
        context.cliHistoryAdmission.accountFingerprint
          ? sha256Hex(context.cliHistoryAdmission.accountFingerprint)
          : undefined,
      skillsFingerprint,
      env: Object.keys(params.env)
        .toSorted()
        .filter((key) => key !== "OPENCLAW_MCP_CLI_CAPTURE_KEY")
        .map((key) => [
          key,
          key === "OPENCLAW_MCP_TOKEN" && normalizeGrantToken
            ? "<managed-mcp-grant>"
            : params.env[key]
              ? sha256Hex(params.env[key])
              : "",
        ]),
    }),
  );
  const grant = params.context.preparedBackend.mcpClientGrantCapture;
  if (Boolean(grant) !== Boolean(params.captureKey)) {
    throw new Error("CLI live process and current turn disagree about MCP capture ownership.");
  }

  const requiredSessionError = (code: "cli_live_session_changed" | "cli_live_session_missing") =>
    createCliFailoverError(
      "Managed CLI live session is no longer reusable.",
      "session_expired",
      {
        provider: params.context.params.provider,
        model: params.context.modelId,
        sessionId: params.context.params.sessionId,
        lane: params.context.params.lane,
      },
      { code },
    );
  const requireRegisteredRecord = (handle: CliBackendLiveSessionHandle) => {
    params.abortSignal?.throwIfAborted();
    const record = liveSessions.get(ownerKey);
    if (handle.fingerprint !== fingerprint || record?.handle !== handle) {
      throw new Error("CLI live session no longer belongs to this admitted run.");
    }
    if (params.requiredGeneration && params.requiredGeneration !== handle.generation) {
      throw requiredSessionError("cli_live_session_changed");
    }
    return record;
  };

  return Object.freeze({
    fingerprint,
    current: () => {
      params.abortSignal?.throwIfAborted();
      const handle = liveSessions.get(ownerKey)?.handle;
      if (params.requiredGeneration && handle?.generation !== params.requiredGeneration) {
        throw requiredSessionError(
          handle ? "cli_live_session_changed" : "cli_live_session_missing",
        );
      }
      if (params.requiredGeneration && handle?.fingerprint !== fingerprint) {
        throw requiredSessionError("cli_live_session_changed");
      }
      return handle;
    },
    restart: async () => {
      params.abortSignal?.throwIfAborted();
      if (params.requiredGeneration) {
        throw requiredSessionError("cli_live_session_changed");
      }
      canReserveOnRegister = false;
      await prepareCliLiveSessionStart(context, params.abortSignal, params.onSlotWait, true);
    },
    register: (handle) => {
      params.abortSignal?.throwIfAborted();
      if (retiringSessions.has(ownerKey)) {
        throw new Error("Previous CLI live session cleanup has not settled.");
      }
      if (params.requiredGeneration) {
        throw requiredSessionError("cli_live_session_changed");
      }
      if (
        handle.fingerprint !== fingerprint ||
        !handle.generation.trim() ||
        liveSessions.has(ownerKey) ||
        retiringSessionHandles.has(handle) ||
        Array.from(liveSessions.values()).some((record) => record.handle === handle)
      ) {
        throw new Error("CLI live session registration does not match its admitted owner.");
      }
      if (
        !starting.has(params.abortSignal) &&
        canReserveOnRegister &&
        !waiters.some((entry) => entry.signal === params.abortSignal)
      ) {
        const reservation = tryReserveSlot(
          context,
          params.abortSignal,
          isForegroundStart(context),
          false,
        );
        if (reservation !== "reserved") {
          throw createSlotRefusal(context, "busy");
        }
      }
      if (!starting.delete(params.abortSignal)) {
        throw new Error("CLI live session registration requires a reserved slot.");
      }
      const cleanup = params.claimResources?.();
      const record: CliLiveSessionRecord = {
        handle,
        beforeEncoding: params.beforeEncoding,
        owner: params.context.preparedBackend,
        ...(cleanup ? { cleanup } : {}),
        ...(grant && params.captureKey
          ? {
              capture: {
                token: grant.transportToken,
                key: params.captureKey,
                revoke: grant.revokeProcessToken,
              },
            }
          : {}),
      };
      liveSessions.set(ownerKey, record);
      startedHandle = handle;
      canReserveOnRegister = true;
      retainCleanup(params.context, record);
      cliBackendLog.info(
        `cli live session start: provider=${params.context.backendResolved.id} model=${params.context.normalizedModel} activeSessions=${liveSessions.size}`,
      );
    },
    activate: (handle) => {
      const record = requireRegisteredRecord(handle);
      if (Boolean(record.capture) !== Boolean(grant)) {
        throw new Error("CLI live session MCP topology changed across admitted turns.");
      }
      if (record.capture && grant) {
        grant.adoptProcessToken(record.capture.token);
        requireRegisteredRecord(handle);
        params.beginCapture(record.capture.key);
      }
      retainCleanup(params.context, record);
      params.onProcessActivated?.(handle !== startedHandle);
      liveSessions.delete(ownerKey);
      liveSessions.set(ownerKey, record);
    },
    markReady: (handle) => {
      requireRegisteredRecord(handle);
      if (handle === startedHandle && launching.delete(params.abortSignal)) {
        admitWaitingStarts();
      }
    },
    remove: (handle) => {
      const record = liveSessions.get(ownerKey);
      if (record?.handle !== handle) {
        return;
      }
      record.capture?.revoke();
      liveSessions.delete(ownerKey);
      if (launching.delete(params.abortSignal)) {
        launching.add(record);
      }
      retiringSessionHandles.add(handle);
      retiringSessions.set(ownerKey, record);
      void settleRetirement(ownerKey, record);
    },
  });
}
