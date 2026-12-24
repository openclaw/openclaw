import { runWithoutSessionActorStorage } from "../../../config/sessions/session-actor-storage-binding.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context-store.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import {
  runWithGatewayDetachedWorkAdmission,
  runWithGatewayDetachedWorkContinuation,
} from "../../../process/gateway-work-admission.js";
import { defaultRuntime } from "../../../runtime.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { withoutGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { isDeliverySuspended } from "./subagent-delivery-state.js";
import { resolveAnnounceDeliveryDeadline } from "./subagent-registry-cleanup.js";
import { resolveAnnounceRetryDelayMs } from "./subagent-registry-helpers.js";
import type {
  SubagentLifecycleAnnounceCleanupContext,
  SubagentLifecycleCleanupContext,
} from "./subagent-registry-lifecycle-context.js";
import { commitSubagentLifecycleMutation } from "./subagent-registry-lifecycle-persistence.js";
import { getCurrentSubagentRunOwner, subagentRuns } from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  assertSubagentRegistryWriteOutcomeKnown,
  isSubagentRegistryReadbackPending,
  SubagentRegistryWriteError,
} from "./subagent-registry-persistence.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";

export function isSubagentCompletionDeliveryAllowed(
  context: SubagentLifecycleAnnounceCleanupContext,
  observedEntry: SubagentRunRecord,
  cleanupGeneration: number,
  committedDeliveryOwner: SubagentRunRecord | undefined,
): boolean {
  const entry = getCurrentSubagentRunOwner(context.options.runs, observedEntry);
  if (!entry) {
    return false;
  }
  const committedDelivery = committedDeliveryOwner?.delivery;
  const ownsCommittedDelivery =
    committedDeliveryOwner !== undefined &&
    entry.requesterTurnRunId === committedDeliveryOwner.requesterTurnRunId &&
    entry.requesterTurnYielded === committedDeliveryOwner.requesterTurnYielded &&
    entry.requesterSettleWake?.rearmGeneration ===
      committedDeliveryOwner.requesterSettleWake?.rearmGeneration &&
    entry.requesterSettleWake?.batchRunIds?.toSorted().join("\0") ===
      committedDeliveryOwner.requesterSettleWake?.batchRunIds?.toSorted().join("\0");
  return (
    !subagentRuns.isCompletionAuthorityRetired(entry) &&
    entry.suppressCompletionDelivery !== true &&
    !isDeliverySuspended(entry) &&
    (entry.delivery?.status !== "delivered" ||
      (ownsCommittedDelivery &&
        committedDelivery?.status === "delivered" &&
        committedDelivery.generation === entry.delivery.generation &&
        committedDelivery.deliveredAt === entry.delivery.deliveredAt)) &&
    context.isCleanupAttemptCurrent(entry, cleanupGeneration)
  );
}

export const MAX_DETACHED_CLEANUP_RETRIES = 3;

type SubagentCleanupAttempt = {
  cleanupGeneration: number;
  stateContext: OpenClawStateWorkerContext;
};

export function runWithSubagentCleanupWorkAdmission<T>(run: () => Promise<T>): Promise<T> {
  return withoutGatewayToolCallerIdentity(() =>
    // Cleanup and its retries can outlive the chat that started the child.
    runWithoutSessionActorStorage(() =>
      runWithGatewayDetachedWorkContinuation(run, "subagents:lifecycle-cleanup"),
    ),
  );
}

export function scheduleResumeSubagentRun(
  context: SubagentLifecycleCleanupContext,
  entry: SubagentRunRecord,
  delayMs: number,
  cleanupGeneration?: number,
  stateContext = captureOpenClawStateWorkerContext(),
  options: { waitForRegistryOutcome?: boolean } = {},
): void {
  const params = context.options;
  const runtimeKey = getSubagentRunRuntimeKey(entry);
  const currentRun = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    const current = getCurrentSubagentRunOwner(params.runs, entry);
    if (
      options.waitForRegistryOutcome &&
      (!current || current.cleanupCompletedAt || isDeliverySuspended(current))
    ) {
      return undefined;
    }
    return current &&
      (cleanupGeneration === undefined
        ? !current.cleanupHandled
        : context.isCleanupGenerationCurrent(entry, cleanupGeneration))
      ? current
      : undefined;
  };
  if (!currentRun()) {
    return;
  }
  clearTimeout(context.scheduledResumeTimers.get(runtimeKey)?.timer);
  const timer = setTimeout(() => {
    const run =
      cleanupGeneration === undefined
        ? runWithGatewayDetachedWorkAdmission
        : runWithSubagentCleanupWorkAdmission;
    void run(async () => {
      try {
        const current = currentRun();
        if (!current) {
          return;
        }
        if (options.waitForRegistryOutcome) {
          assertSubagentRegistryWriteOutcomeKnown([current.runId], stateContext.admission);
        }
        if (current.cleanupHandled) {
          await commitSubagentLifecycleMutation(context, {
            entry,
            stateContext,
            assertCurrent() {
              if (!currentRun()) {
                throw new Error("Subagent cleanup resume owner changed.");
              }
            },
            mutate: (draft) => {
              draft.cleanupHandled = false;
            },
          });
        }
        if (context.scheduledResumeTimers.get(runtimeKey) !== scheduled || !currentRun()) {
          return;
        }
        context.scheduledResumeTimers.delete(runtimeKey);
        if (options.waitForRegistryOutcome) {
          assertSubagentRegistryWriteOutcomeKnown([current.runId], stateContext.admission);
        }
        params.resumedRuns.delete(runtimeKey);
        params.resumeSubagentRun(current.runId);
      } catch (err) {
        if (options.waitForRegistryOutcome && isSubagentRegistryReadbackPending(err)) {
          scheduleResumeSubagentRun(
            context,
            entry,
            resolveAnnounceRetryDelayMs(1),
            cleanupGeneration,
            stateContext,
            options,
          );
          return;
        }
        throw err;
      }
    })
      .catch((err: unknown) => {
        params.warn("subagent delivery resume failed", { runId: entry.runId, error: err });
      })
      .finally(() => {
        if (context.scheduledResumeTimers.get(runtimeKey) === scheduled) {
          context.scheduledResumeTimers.delete(runtimeKey);
          params.resumedRuns.delete(runtimeKey);
        }
      });
  }, delayMs);
  timer.unref();
  const scheduled = { timer };
  context.scheduledResumeTimers.set(runtimeKey, scheduled);
}

export function assertSubagentCleanupGeneration(
  context: SubagentLifecycleCleanupContext,
  entry: SubagentRunRecord,
  cleanupGeneration: number,
): void {
  if (!context.isCleanupGenerationCurrent(entry, cleanupGeneration)) {
    throw new Error("Subagent cleanup generation changed before persistence.");
  }
}

export function runDetachedCleanupAttempt(
  context: SubagentLifecycleCleanupContext,
  entry: SubagentRunRecord,
  { cleanupGeneration, stateContext }: SubagentCleanupAttempt,
  run: (releasePreparation: () => void) => Promise<void>,
): void {
  const params = context.options;
  const runId = entry.runId;
  let startCommitted = false;
  const identity = getSubagentRunRuntimeKey(entry);
  context.activeCleanupAttempts.set(
    identity,
    (context.activeCleanupAttempts.get(identity) ?? 0) + 1,
  );
  const releaseReservation = () => {
    if (!context.isCleanupGeneration(entry, cleanupGeneration)) {
      return;
    }
    context.cleanupReservations.delete(identity);
    if (!startCommitted) {
      params.resumedRuns.delete(identity);
    }
  };
  const assertCurrent = () => assertSubagentCleanupGeneration(context, entry, cleanupGeneration);
  runWithoutOwnedSessionTranscriptWrites(() => {
    const execute = async (releasePreparation: () => void) => {
      try {
        await commitSubagentLifecycleMutation(context, {
          entry,
          stateContext,
          assertCurrent,
          mutate(draft) {
            if (isSubagentPausedByYield(draft) || draft.cleanupCompletedAt) {
              throw new Error("Subagent cleanup is no longer pending.");
            }
            draft.cleanupHandled = true;
          },
        });
        startCommitted = true;
        releaseReservation();
        await run(releasePreparation);
        context.cleanupFailureCounts.delete(identity);
      } catch (err) {
        defaultRuntime.log(`[warn] subagent cleanup finalize failed (${runId}): ${String(err)}`);
        if (isSubagentRegistryReadbackPending(err)) {
          scheduleResumeSubagentRun(
            context,
            entry,
            resolveAnnounceRetryDelayMs(1),
            cleanupGeneration,
            stateContext,
            { waitForRegistryOutcome: true },
          );
          return;
        }
        if (hasSqliteWorkerOutcomeUnknown(err)) {
          throw err;
        }
        if (err instanceof SubagentRegistryWriteError && err.outcome === "committed") {
          if (err.publication === "superseded") {
            assertSubagentRegistryWriteSourceCurrent(stateContext);
            await retireSupersededCleanupIfNeeded(context, entry, cleanupGeneration);
          }
          throw err;
        }
        const current = getCurrentSubagentRunOwner(params.runs, entry);
        if (
          !current ||
          current.cleanupCompletedAt ||
          !(startCommitted
            ? context.isCleanupAttemptCurrent(entry, cleanupGeneration)
            : context.isCleanupGenerationCurrent(entry, cleanupGeneration))
        ) {
          assertSubagentRegistryWriteSourceCurrent(stateContext);
          await retireSupersededCleanupIfNeeded(context, entry, cleanupGeneration);
          return;
        }
        if (startCommitted) {
          await commitSubagentLifecycleMutation(context, {
            entry: current,
            stateContext,
            assertCurrent,
            mutate: (draft) => {
              draft.cleanupHandled = false;
            },
            onPublished: () => params.resumedRuns.delete(identity),
          });
        } else {
          releaseReservation();
        }
        const failureCount = context.incrementCleanupFailureCount(current);
        const requiredDeliveryPending =
          current.expectsCompletionMessage === true && current.delivery?.status === "pending";
        const remainingDeliveryMs = requiredDeliveryPending
          ? resolveAnnounceDeliveryDeadline(current, Date.now()) - Date.now()
          : 0;
        if (requiredDeliveryPending || failureCount <= MAX_DETACHED_CLEANUP_RETRIES) {
          scheduleResumeSubagentRun(
            context,
            current,
            remainingDeliveryMs > 0
              ? Math.min(remainingDeliveryMs, resolveAnnounceRetryDelayMs(failureCount))
              : resolveAnnounceRetryDelayMs(failureCount),
            cleanupGeneration,
            stateContext,
          );
        }
      }
    };
    void runWithSubagentCleanupWorkAdmission(() => context.runBackgroundWork(entry, execute))
      .catch((err: unknown) => {
        defaultRuntime.log(`[warn] subagent cleanup admission failed (${runId}): ${String(err)}`);
      })
      .finally(() => {
        releaseReservation();
        const active = (context.activeCleanupAttempts.get(identity) ?? 1) - 1;
        if (active > 0) {
          context.activeCleanupAttempts.set(identity, active);
        } else {
          context.activeCleanupAttempts.delete(identity);
        }
        context.pruneRetiredRuns([runId]);
      });
  });
}

export function beginSubagentCleanup(
  context: SubagentLifecycleCleanupContext,
  runId: string,
): SubagentCleanupAttempt | undefined {
  const params = context.options;
  const entry = params.runs.get(runId);
  if (
    !entry ||
    isSubagentPausedByYield(entry) ||
    entry.cleanupCompletedAt ||
    entry.cleanupHandled ||
    context.cleanupReservations.has(getSubagentRunRuntimeKey(entry))
  ) {
    return undefined;
  }
  const stateContext = captureOpenClawStateWorkerContext();
  context.cleanupReservations.add(getSubagentRunRuntimeKey(entry));
  return { cleanupGeneration: context.bumpCleanupGeneration(entry), stateContext };
}

export async function retireSupersededCleanupIfNeeded(
  context: SubagentLifecycleCleanupContext,
  entry: SubagentRunRecord,
  generation: number,
): Promise<boolean> {
  const params = context.options;
  const current = getCurrentSubagentRunOwner(params.runs, entry);
  if (
    !current ||
    !context.isCleanupGeneration(entry, generation) ||
    !context.newerGenerationOwnsSession(current)
  ) {
    return false;
  }
  await params.retireSupersededRun(current.runId, current);
  return true;
}
