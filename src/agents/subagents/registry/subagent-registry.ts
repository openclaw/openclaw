import { getRuntimeConfig } from "../../../config/config.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayDetachedWorkAdmission } from "../../../process/gateway-work-admission.js";
import { findSessionControllerOperationByRunId } from "../../../sessions/session-controller.queries.js";
import { runInDetachedAsyncContext } from "../../../shared/detached-async-context.js";
import { deliverSubagentPauseNotice, deliverSubagentResult } from "../result.js";
import { matchesSubagentChildSessionIdentity } from "./subagent-child-owner-match.js";
import { hasSubagentKill } from "./subagent-control-kill-intent.js";
import { resultsBeingRead } from "./subagent-delivery-state.js";
import { settleLateExecCompletion } from "./subagent-late-exec-completion.js";
import { SUBAGENT_ENDED_REASON_ERROR } from "./subagent-lifecycle-events.js";
import { createSubagentRegistryCompletionRuntime } from "./subagent-registry-completion-runtime.js";
import { emitSubagentProgressEndedHook } from "./subagent-registry-completion.js";
import { createSubagentRegistryContextCleanup } from "./subagent-registry-context-cleanup.js";
import {
  callSubagentRegistryGateway,
  createSubagentRegistryGatewayCaller,
  loadSubagentAnnounceModule,
  loadSubagentBrowserCleanupModule,
} from "./subagent-registry-deps.js";
import { stopEndedSubagentProcesses } from "./subagent-registry-execution-cleanup.js";
import { completeSubagentRunAttempt } from "./subagent-registry-lifecycle-completion.js";
import { subagentRegistryLog as log } from "./subagent-registry-lifecycle-log.js";
import { SubagentLifecycleController } from "./subagent-registry-lifecycle.js";
import { createSubagentRegistryListener } from "./subagent-registry-listener.js";
import {
  getSubagentChildSessionCandidates,
  getSubagentRunsForChildSession,
  getSubagentRunsForCollectorGroup,
  subagentRuns,
} from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { createSubagentRegistryPublicApi } from "./subagent-registry-public-api.js";
import {
  subscribeSubagentRegistryReadbackNeeded,
  subscribeSubagentRegistryReadbackPreparation,
  subscribeSubagentRunChanges,
} from "./subagent-registry-publication.js";
import {
  countPendingDescendantRuns,
  getLatestLiveSubagentRunByChildSessionKey,
  resolveSubagentYieldWaitSource,
} from "./subagent-registry-read.js";
import { createSubagentRegistryRestorer } from "./subagent-registry-restore.js";
import type { RegisterSubagentRunParams } from "./subagent-registry-run-launch-record.js";
import { createSubagentRunManager } from "./subagent-registry-run-manager.js";
import { clearSubagentRunsReadCacheForTest } from "./subagent-registry-state.js";
import { reconcileProvisionalSubagentKill } from "./subagent-registry-sweep-kill.js";
import {
  hasRestartResumeCustody,
  settleRestartInterruptedSubagentRun,
  settleUnreachableYieldedSubagentRun,
} from "./subagent-registry-sweep-settle.js";
import {
  createSubagentRegistrySweeper,
  retireSupersededSubagentRun as retireSupersededSubagentRunForSweep,
} from "./subagent-registry-sweeper.js";
import type { RegisterSubagentRunOptions, SubagentRunRecord } from "./subagent-registry.types.js";
import {
  isRequesterRetirementCustodyCurrent,
  isRequesterCompletionCohortCurrent,
  owesRequesterCompletion,
} from "./subagent-requester-settle-identity.js";
import {
  hasRequesterTurnYielded,
  isSubagentPausedByYield,
} from "./subagent-requester-turn-custody.js";
import {
  isClaimedByLiveRequesterTurn,
  requesterTurnEnd,
} from "./subagent-requester-turn-liveness.js";
import {
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
  latestSubagentRun,
} from "./subagent-run-generation.js";
import {
  hasSubagentRunEnded,
  isSubagentRunLive,
  isSubagentRunQueued,
  isYieldedSubagentRun,
} from "./subagent-run-liveness.js";
import { resolveSubagentWaitTimeoutMs } from "./subagent-run-timeout.js";
import {
  resolveSubagentSessionCompletion,
  resolveSubagentSessionStartedAt,
} from "./subagent-session-reconciliation.js";

export { SubagentSessionCleanupRevocationChangedError } from "./subagent-registry-lifecycle.js";
export type { SubagentRunRecord } from "./subagent-registry.types.js";
const warn = (message: string, meta?: Record<string, unknown>) => log.warn(message, meta);

const completionRetryTimers = new Set<ReturnType<typeof setTimeout>>();
let activeGatewayContextResolver: GatewayContextResolver | undefined;
const SUBAGENT_ANNOUNCE_TIMEOUT_MS = 120_000;

export async function prepareSubagentSessionCleanupRevocation(
  sessionKey: string,
  childAgentId?: string,
  assertCurrent?: () => void,
): Promise<() => void> {
  await subagentRestorer.restoreOnce(true);
  await subagentLifecycleController.revokeTerminalSessionEffects(
    getSubagentRunsForChildSession(sessionKey, childAgentId),
    assertCurrent,
  );
  return () => {
    assertCurrent?.();
    subagentLifecycleController.assertTerminalSessionEffectsRevoked(
      getSubagentRunsForChildSession(sessionKey, childAgentId),
    );
  };
}

export function scheduleSubagentRegistrySweep(params?: { delayMs?: number }) {
  subagentSweeper.schedule(params);
}

const resumedRuns = new Set<object>();
const completionRuntime = createSubagentRegistryCompletionRuntime({
  runs: subagentRuns,
  resumed: resumedRuns,
  retryTimers: completionRetryTimers,
  completeSubagentRun: (params) => completeSubagentRun(params),
  resumeRun: (runId) => resumeSubagentRun(runId),
});
const pendingLifecycle = completionRuntime.pendingLifecycle;
const clearPendingLifecycleError = pendingLifecycle.clearError;
export const completeSubagentRunWithRecovery = completionRuntime.completeSubagentRunWithRecovery;
const clearPendingLifecycleTimeout = pendingLifecycle.clearTimeout;

const contextCleanup = createSubagentRegistryContextCleanup({
  isEndedHookOwnerCurrent: (entry): boolean =>
    subagentLifecycleController.isEndedHookOwnerCurrent(entry),
});

const subagentLifecycleController = new SubagentLifecycleController({
  ...contextCleanup,
  runs: subagentRuns,
  resumedRuns,
  subagentAnnounceTimeoutMs: SUBAGENT_ANNOUNCE_TIMEOUT_MS,
  getRuntimeConfig,
  clearPendingLifecycleError,
  countPendingDescendantRuns,
  getLatestRunForChildSession: getLatestLiveSubagentRunByChildSessionKey,
  emitSubagentProgressEndedForRun: emitSubagentProgressEndedHook,
  retireSupersededRun: retireSupersededSubagentRun,
  resumeSubagentRun,
  confirmProvisionalKill: confirmProvisionalSubagentKill,
  callGateway: callSubagentRegistryGateway,
  captureSubagentCompletionReply: async (sessionKey, options) =>
    (await loadSubagentAnnounceModule()).captureSubagentCompletionReply(sessionKey, options),
  cleanupBrowserSessionsForLifecycleEnd: async (args) =>
    (await loadSubagentBrowserCleanupModule()).cleanupBrowserSessionsForLifecycleEnd(args),
  deliverSubagentResult,
  warn,
});

const {
  clearRuntimeState,
  completeCleanupBookkeeping,
  completeSubagentRun,
  settleRequesterTurnAfterSessionSpawns,
  startSubagentAnnounceCleanupFlow,
} = subagentLifecycleController;

export function resumeSubagentRun(runId: string) {
  if (!runId) {
    return;
  }
  const entry = subagentRuns.get(runId);
  if (!entry || resumedRuns.has(getSubagentRunRuntimeKey(entry))) {
    return;
  }
  if (subagentRuns.isCompletionAuthorityRetired(entry)) {
    return;
  }
  resumeFinalizedSubagentRun(runId, entry);
}

async function retireKilledSubagentObligations(entry: SubagentRunRecord): Promise<void> {
  await subagentLifecycleController.retireSubagentObligations(entry, () => {
    if (!isSameSubagentRunOwner(subagentRuns.get(entry.runId), entry)) {
      throw new Error("Killed subagent row changed before obligation retirement.");
    }
  });
}

async function detachAnsweredMessageWaitRequester(entry: SubagentRunRecord): Promise<void> {
  await subagentLifecycleController.retireSubagentObligations(
    entry,
    () => {
      if (!isSameSubagentRunOwner(subagentRuns.get(entry.runId), entry)) {
        throw new Error(
          "Answered subagent message wait lost its registry owner before requester detach.",
        );
      }
    },
    { detachRequester: true },
  );
}

const settlingKillOwners = new Map<string, { owners: number; deferred: boolean }>();

export async function withSubagentKillOwner<T>(
  runId: string,
  settle: () => Promise<T>,
): Promise<T> {
  const owner = settlingKillOwners.get(runId) ?? { owners: 0, deferred: false };
  owner.owners += 1;
  settlingKillOwners.set(runId, owner);
  try {
    return await settle();
  } finally {
    owner.owners -= 1;
    if (owner.owners === 0) {
      settlingKillOwners.delete(runId);
      const current = subagentRuns.get(runId);
      if (owner.deferred && current?.killReconciliation) {
        confirmProvisionalSubagentKill(current);
      }
    }
  }
}

function confirmProvisionalSubagentKill(entry: SubagentRunRecord): void {
  const settlements = [entry.runId, entry.requesterTurnRunId].flatMap((runId) => {
    const operation = runId ? findSessionControllerOperationByRunId(runId) : undefined;
    return operation ? [operation.ownerSettlement] : [];
  });
  void runInDetachedAsyncContext(() => confirmAfterSettlements(entry, settlements));
}

async function confirmAfterSettlements(
  entry: SubagentRunRecord,
  settlements: readonly Promise<void>[],
): Promise<void> {
  await Promise.allSettled(settlements);
  await runWithGatewayDetachedWorkAdmission(async () => {
    const current = subagentRuns.get(entry.runId);
    if (!current?.killReconciliation || !isSameSubagentRunOwner(current, entry)) {
      return;
    }
    const owner = settlingKillOwners.get(current.runId);
    if (owner) {
      owner.deferred = true;
      return;
    }
    await reconcileProvisionalSubagentKill({
      runId: current.runId,
      entry: current,
      now: Date.now(),
      runs: subagentRuns,
      completeSubagentRunWithRecovery: completionRuntime.completeSubagentRunWithRecovery,
      retireSupersededRun: retireSupersededSubagentRun,
      retireObligations: retireKilledSubagentObligations,
      startSubagentAnnounceCleanupFlow,
      getRunsForChildSession: getSubagentRunsForChildSession,
      warn,
    });
  }, "subagents:kill-confirm").catch((error: unknown) => {
    log.warn("failed to confirm provisional subagent kill", { runId: entry.runId, error });
  });
}

const waitsForParentMessage = (entry: SubagentRunRecord): boolean =>
  isSubagentPausedByYield(entry) &&
  entry.wakeOnDescendantSettle !== true &&
  entry.waitForMessage === true &&
  owesRequesterCompletion(entry);

/** A helper that waits for a message tells its parent so. That is one more saved result. */
function offerPauseNotice(paused: SubagentRunRecord): void {
  void runWithGatewayDetachedWorkAdmission(async () => {
    await requesterTurnEnd(paused);
    const entry = subagentRuns.get(paused.runId);
    if (!entry || !isSameSubagentRunOwner(entry, paused) || !waitsForParentMessage(entry)) {
      return;
    }
    await deliverSubagentPauseNotice(entry);
    resultsBeingRead.delete(entry.runId);
    if (hasRequesterTurnYielded(entry)) {
      await clearRequesterTurn(entry);
    }
  }, "subagents:pause-notice").catch((error: unknown) => {
    log.warn("subagent pause notice waits", { runId: paused.runId, error });
  });
}

/** The paused turn has gone on, so it no longer waits for this helper. */
const clearRequesterTurn = (entry: SubagentRunRecord) =>
  mutateSubagentRuns(
    [entry.runId],
    (rows) => {
      const current = rows.get(entry.runId);
      return current && isSameSubagentRunOwner(current, entry)
        ? {
            value: undefined,
            postimages: new Map([
              [
                current.runId,
                { ...current, requesterTurnRunId: undefined, requesterTurnYielded: undefined },
              ],
            ]),
          }
        : { value: undefined };
    },
    { runs: subagentRuns },
  );

function resumeFinalizedSubagentRun(runId: string, entry: SubagentRunRecord) {
  if (entry.cleanupCompletedAt) {
    return;
  }
  if (isSubagentPausedByYield(entry) && entry.wakeOnDescendantSettle !== true) {
    if (waitsForParentMessage(entry)) {
      offerPauseNotice(entry);
    }
    if (!resolveSubagentYieldWaitSource(entry)) {
      scheduleSubagentRegistrySweep({ delayMs: 0 });
    }
    return;
  }
  if (typeof entry.execution.endedAt === "number" && entry.execution.endedAt > 0) {
    if (
      entry.killReconciliation ||
      contextCleanup.suppressAnnounceForSteerRestart(entry) ||
      startSubagentAnnounceCleanupFlow(entry)
    ) {
      resumedRuns.add(getSubagentRunRuntimeKey(entry));
    }
    return;
  }

  if (!isSubagentRunLive(entry)) {
    scheduleSubagentRegistrySweep({ delayMs: 0 });
    return;
  }
  const cfg = getRuntimeConfig();
  const waitTimeoutMs = resolveSubagentWaitTimeoutMs(cfg, entry.runTimeoutSeconds);
  void subagentRunManager.waitForSubagentCompletion(runId, entry, waitTimeoutMs, true);
  resumedRuns.add(getSubagentRunRuntimeKey(entry));
}

const subagentRestorer = createSubagentRegistryRestorer({
  runs: subagentRuns,
  ensureListener: () => subagentListener.ensure(),
  warn,
});

function retireSupersededSubagentRun(
  runId: string,
  expected: SubagentRunRecord,
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  const entry = subagentRuns.get(runId);
  if (
    !entry ||
    !isSameSubagentRunOwner(entry, expected) ||
    !isRequesterRetirementCustodyCurrent(entry, expected)
  ) {
    return Promise.resolve();
  }
  const owesCompletion =
    entry.expectsCompletionMessage === true &&
    entry.suppressCompletionDelivery !== true &&
    !entry.killIntent &&
    !entry.killReconciliation;
  if (
    owesCompletion &&
    entry.execution.status === "terminal" &&
    !isClaimedByLiveRequesterTurn(entry) &&
    !entry.cleanupCompletedAt
  ) {
    startSubagentAnnounceCleanupFlow(entry);
    return Promise.resolve();
  }
  const isCurrent = () =>
    isSameSubagentRunOwner(subagentRuns.get(runId), entry) &&
    isRequesterCompletionCohortCurrent(entry, getLatestLiveSubagentRunByChildSessionKey);
  if (
    owesCompletion &&
    entry.requesterTurnRunId &&
    entry.cleanupCompletedAt === undefined &&
    isCurrent()
  ) {
    return completeCleanupBookkeeping({
      runId,
      entry,
      cleanup: entry.cleanup,
      completedAt: Date.now(),
      preserveTranscript: true,
      isCurrent,
    });
  }
  return retireSupersededSubagentRunForSweep({
    runId,
    entry,
    runs: subagentRuns,
    clearPendingLifecycleError,
    assertCurrent,
    isCurrent: (current) => {
      assertCurrent?.();
      return isRequesterRetirementCustodyCurrent(current, entry);
    },
  }).then(() => {
    if (!subagentRuns.has(runId)) {
      subagentLifecycleController.resumeAncestorCleanup(entry);
    }
  });
}

const subagentSweeper = createSubagentRegistrySweeper({
  isTerminalTailActive: subagentLifecycleController.isTerminalTailActive,
  captureChildCleanupSource: subagentLifecycleController.captureChildCleanupSource,
  countPendingDescendantRuns,
  cleanupCollectorLaunchResources: contextCleanup.cleanupCollectorLaunchResources,
  runContextEngineSubagentEnded: contextCleanup.runContextEngineSubagentEnded,
  notifyContextEngineSubagentEnded: contextCleanup.notifyContextEngineSubagentEnded,
  runs: subagentRuns,
  clearPendingLifecycleError,
  sweepPendingLifecycle: (now) => pendingLifecycle.sweepExpired(now),
  completeSubagentRunWithRecovery: completionRuntime.completeSubagentRunWithRecovery,
  startSubagentAnnounceCleanupFlow,
  callGateway: callSubagentRegistryGateway,
  retireSupersededRun: retireSupersededSubagentRun,
  retireObligations: retireKilledSubagentObligations,
  detachRequester: detachAnsweredMessageWaitRequester,
  settleLateExecCompletion,
  getRunsForChildSession: getSubagentRunsForChildSession,
  getRunsForCollectorGroup: getSubagentRunsForCollectorGroup,
  warn,
});

const subagentListener = createSubagentRegistryListener({
  runs: subagentRuns,
  pendingLifecycle,
  resumeSubagentRun: (runId) => {
    const paused = subagentRuns.get(runId);
    if (paused) {
      resumedRuns.delete(getSubagentRunRuntimeKey(paused));
      resumeSubagentRun(runId);
    }
  },
  adoptPausedSubagentRunIntoSuccessor: (entry) =>
    subagentRunManager.adoptPausedSubagentRunIntoSuccessor({
      childSessionKey: entry.childSessionKey,
      childAgentId: entry.childAgentId,
    }),
  completeSubagentRunWithRecovery: completionRuntime.completeSubagentRunWithRecovery,
  detachRequester: detachAnsweredMessageWaitRequester,
});

const subagentRunManager = createSubagentRunManager({
  acquireTerminalCompletionLock: (runId) =>
    subagentLifecycleController.acquireTerminalCompletionLock(runId),
  runs: subagentRuns,
  getChildSessionCandidates: getSubagentChildSessionCandidates,
  getRunsForChildSession: getSubagentRunsForChildSession,
  resumedRuns,
  callGateway: createSubagentRegistryGatewayCaller(() => activeGatewayContextResolver),
  getRuntimeConfig,
  ensureListener: subagentListener.ensure,
  startSweeper: subagentSweeper.start,
  stopSweeper: subagentSweeper.stopIfIdle,
  scheduleSweep: scheduleSubagentRegistrySweep,
  resumeSubagentRun,
  clearPendingLifecycleError,
  clearPendingLifecycleTimeout,
  resolveSubagentWaitTimeoutMs,
  resolveSubagentSessionCompletion,
  resolveSubagentSessionStartedAt,
  notifyContextEngineSubagentEnded: contextCleanup.notifyContextEngineSubagentEnded,
  completeCleanupBookkeeping,
  completeSubagentRun: async (params) => {
    await completionRuntime.completeSubagentRunWithRecovery(params, "subagent-wait");
  },
});

export const replaceSubagentRunAfterSteerCore = subagentRunManager.replaceSubagentRunAfterSteer;
export const claimSubagentRunKill = subagentRunManager.claimSubagentRunKill;
export const releaseSubagentRunKillClaim = subagentRunManager.releaseSubagentRunKillClaim;
export function registerSubagentRun(
  params: RegisterSubagentRunParams,
  options?: RegisterSubagentRunOptions,
): Promise<void> {
  return subagentRunManager.registerSubagentRun(
    {
      ...params,
      gatewayContextResolver: params.gatewayContextResolver ?? activeGatewayContextResolver,
    },
    options,
  );
}
export const startQueuedSubagentRun = subagentRunManager.startQueuedSubagentRun;
export const settleFailedQueuedSubagentLaunch = subagentRunManager.settleFailedQueuedSubagentLaunch;

export const adoptPausedSubagentRunForFollowUp =
  subagentRunManager.adoptPausedSubagentRunForFollowUp;
export const adoptPausedSubagentRunIntoSuccessor =
  subagentRunManager.adoptPausedSubagentRunIntoSuccessor;

async function resetSubagentRegistryForTests(opts?: { persist?: boolean }) {
  if (opts?.persist !== false) {
    await mutateSubagentRuns([...subagentRuns.keys()], (rows) => ({
      value: undefined,
      postimages: new Map([...rows.keys()].map((id) => [id, null])),
    }));
  }
  clearRuntimeState();
  for (const timer of completionRetryTimers) {
    clearTimeout(timer);
  }
  completionRetryTimers.clear();
  subagentRuns.clear();
  resumedRuns.clear();
  pendingLifecycle.clearAll();
  clearSubagentRunsReadCacheForTest();
  const sweeperRetirement = subagentSweeper.reset();
  subagentRestorer.reset();
  activeGatewayContextResolver = undefined;
  bindGatewayContextResolver(subagentRuns, undefined);
  subagentListener.reset();
  return sweeperRetirement;
}

const testing = {
  sweepOnceForTests: subagentSweeper.sweepOnce,
  runSweeperTickForTests: subagentSweeper.runTick,
} as const;

export const markSubagentRunTerminated = subagentRunManager.markSubagentRunTerminated;
export const retireSubagentObligations = subagentLifecycleController.retireSubagentObligations;

const publicApi = createSubagentRegistryPublicApi({
  runs: subagentRuns,
  restoreOnce: (context) => subagentRestorer.restoreOnce(true, context),
  settleRequesterTurn: settleRequesterTurnAfterSessionSpawns,
  markRequesterYielded: subagentLifecycleController.markRequesterTurnYielded,
});

export const getSubagentRunByRunId = publicApi.getSubagentRunByRunId;
export const prepareSubagentRunsByRunIds = publicApi.prepareSubagentRunsByRunIds;
export const listCollectorRunsForRequester = publicApi.listCollectorRunsForRequester;
export const completeCollectorLaunchCleanup = publicApi.completeCollectorLaunchCleanup;
export const recordSwarmStructuredOutput = publicApi.recordSwarmStructuredOutput;
export const listSwarmRunsForGroup = publicApi.listSwarmRunsForGroup;
export const resolveSwarmLaunchReplay = publicApi.resolveSwarmLaunchReplay;
export const countActiveRunsForSession = publicApi.countActiveRunsForSession;
export function initSubagentRegistry() {
  return subagentRestorer.restoreOnce();
}

export {
  listLiveSubagentSessions,
  resolveRootSubagentRequester,
} from "./subagent-registry-read.js";

export async function terminateLiveSubagentsForShutdown(
  resolveGatewayContext: GatewayContextResolver,
): Promise<void> {
  const gateway = resolveGatewayContext();
  const entries = [...subagentRuns.values()].filter(
    (entry) =>
      (isSubagentRunLive(entry) || isSubagentRunQueued(entry)) &&
      gateway !== undefined &&
      getGatewayContextResolver(entry)?.() === gateway,
  );
  await Promise.all(
    entries.map(async (entry) => {
      if (isSubagentRunLive(entry) && (await hasRestartResumeCustody(entry))) {
        return;
      }
      await completeSubagentRunAttempt(subagentLifecycleController, {
        runId: entry.runId,
        reason: SUBAGENT_ENDED_REASON_ERROR,
        outcome: { status: "error", error: "Gateway stopped" },
        triggerCleanup: false,
        suppressSessionEffects: true,
      });
    }),
  );
}

export function findRestartRetainedSubagentRun(childSessionKey: string) {
  const entry = latestSubagentRun(getSubagentRunsForChildSession(childSessionKey));
  if (!entry) {
    return undefined;
  }
  if (
    entry.execution.status === "running" &&
    !hasSubagentRunEnded(entry) &&
    !isSubagentRunLive(entry) &&
    !hasSubagentKill(entry)
  ) {
    return entry;
  }
  return isYieldedSubagentRun(entry) && !entry.collect && !resolveSubagentYieldWaitSource(entry)
    ? entry
    : undefined;
}

export async function adoptRestartRetainedSubagentRun(params: {
  childSessionKey: string;
  runId: string;
  interruptedRunId?: string;
  sessionEntry?: SubagentRunRecord["childSessionIdentity"];
  gatewayContextResolver?: GatewayContextResolver;
  assertCurrent?: () => void;
}): Promise<boolean> {
  const retained = findRestartRetainedSubagentRun(params.childSessionKey);
  if (
    !retained ||
    (params.interruptedRunId !== undefined &&
      !isSameSubagentRunOwner(subagentRuns.get(params.interruptedRunId), retained)) ||
    (params.sessionEntry && !matchesSubagentChildSessionIdentity(retained, params.sessionEntry))
  ) {
    return false;
  }
  return subagentRunManager.replaceSubagentRunAfterSteer({
    previousRunId: retained.runId,
    nextRunId: params.runId,
    expected: retained,
    allowEndedSource: isYieldedSubagentRun(retained),
    refreshCompletionAuthority: true,
    sessionEntry: params.sessionEntry,
    gatewayContextResolver: params.gatewayContextResolver,
    assertCurrent: params.assertCurrent,
  });
}

export async function settleRestartRetainedSubagentRun(childSessionKey: string): Promise<void> {
  const entry = findRestartRetainedSubagentRun(childSessionKey);
  if (!entry) {
    return;
  }
  if (isYieldedSubagentRun(entry)) {
    await settleUnreachableYieldedSubagentRun({
      runId: entry.runId,
      entry,
      complete: completeSubagentRunWithRecovery,
      detachRequester: detachAnsweredMessageWaitRequester,
      processStartedAt: Number.POSITIVE_INFINITY,
    });
    return;
  }
  await settleRestartInterruptedSubagentRun({
    runId: entry.runId,
    entry,
    complete: completeSubagentRunWithRecovery,
    processStartedAt: Number.POSITIVE_INFINITY,
  });
}

export async function activateSubagentRegistry(
  resolveGatewayContext: GatewayContextResolver,
): Promise<void> {
  activeGatewayContextResolver = resolveGatewayContext()?.resolveGatewayContext;
  bindGatewayContextResolver(subagentRuns, activeGatewayContextResolver);
  await subagentRestorer.activate();
  if (subagentRuns.size > 0) {
    subagentSweeper.start();
    scheduleSubagentRegistrySweep({ delayMs: 0 });
  }
}
export const settleRequesterAfterSessionSpawns = publicApi.settleRequesterAfterSessionSpawns;
export const markRequesterTurnYielded = publicApi.markRequesterTurnYielded;
export const claimSubagentYield = publicApi.claimSubagentYield;
export const listUnsettledRequesterChildren = publicApi.listUnsettledRequesterChildren;
export type { UnsettledRequesterChild } from "./subagent-registry-requester-yield.js";

const SUBAGENT_REGISTRY_TEST_HANDLE = Symbol.for("openclaw.subagentRegistryTestApi");
if (process.env.VITEST || process.env.NODE_ENV === "test") {
  (globalThis as Record<PropertyKey, unknown>)[SUBAGENT_REGISTRY_TEST_HANDLE] = {
    releaseSubagentRun: subagentRunManager.releaseSubagentRun,
    resetSubagentRegistryForTests,
    testing,
  };
}

import "./subagent-registry-maintenance.js";

subscribeSubagentRunChanges("persistence", stopEndedSubagentProcesses);
subscribeSubagentRegistryReadbackNeeded(() => scheduleSubagentRegistrySweep({ delayMs: 0 }));
subscribeSubagentRegistryReadbackPreparation((runIds) =>
  runIds.flatMap((runId) => {
    const entry = subagentRuns.get(runId);
    return entry ? [subagentLifecycleController.captureActiveCleanupForReadback(entry)] : [];
  }),
);
