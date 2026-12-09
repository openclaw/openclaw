import { adoptGoalContinuationReturn } from "../../../auto-reply/reply/goal-continuation-return.js";
import { matchesPersistedClientRunId } from "../../../config/sessions/terminal-status.js";
import type { PreparedSessionRun } from "../../../gateway/in-process-session-run.js";
import { captureQueuedOperatorRecoverySource } from "../../../gateway/operator-run-recovery-source.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import { captureOperatorToolGatewayContinuationContext } from "../../../gateway/server-plugin-in-process-dispatch.js";
import {
  getAgentEventLifecycleGeneration,
  isAgentEventLifecycleGenerationCurrent,
} from "../../../infra/agent-events.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayDetachedWorkContinuation } from "../../../process/gateway-work-admission.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { mergeAcceptedSessionSpawnsForRun } from "../../accepted-session-spawn.js";
import { adoptCliMcpStartup } from "../../cli-runner/completion-mcp-startup.js";
import { removeInternalSessionEffectsSession } from "../../internal-session-effects.js";
import type { AgentRunSessionTarget } from "../../run-session-target.types.js";
import { replaceRequesterCronAuthorityEntry } from "../requester-cron-authority.js";
import {
  matchesSubagentChildSessionOwner,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import { assertRequiredCompletionCustody } from "./subagent-completion-batch-authority.js";
import { retireSubagentControllerInputs } from "./subagent-controller-inputs.js";
import {
  clearDeliveryState,
  hasConsumedRequesterInput,
  normalizeSubagentRunState,
  resetRequesterSettleWakeRetry,
} from "./subagent-delivery-state.js";
import { SUBAGENT_ENDED_REASON_ERROR } from "./subagent-lifecycle-events.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  mutateSubagentRuns,
  SubagentRegistryMutationRejectedError,
} from "./subagent-registry-persistence.js";
import { getLatestSubagentRunByChildSessionKeyFromRuns } from "./subagent-registry-queries.js";
import { SubagentWaitManager } from "./subagent-registry-run-wait.js";
import type {
  RequesterSettleWakeState,
  SubagentRunRecord,
  SubagentAdmissionRejection,
  SubagentSessionEffects,
} from "./subagent-registry.types.js";
import { hasRequesterCompletionCohort } from "./subagent-requester-settle-identity.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  compareSubagentRunGeneration,
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
  nextSubagentRunGeneration,
} from "./subagent-run-generation.js";
import {
  getSubagentSessionRuntimeMs,
  getSubagentSessionStartedAt,
} from "./subagent-session-metrics.js";

const log = createSubsystemLogger("agents/subagent-registry");

function continuesPausedSubagentRun(row: SubagentRunRecord): boolean {
  return (
    row.expectsCompletionMessage !== true &&
    row.execution.status === "running" &&
    !row.collect &&
    !row.killIntent &&
    !row.killReconciliation &&
    row.suppressCompletionDelivery !== true &&
    !row.requesterSettleWake &&
    !row.requesterTurnRunId &&
    row.pauseReason === undefined
  );
}

/**
 * Deterministic replacement IDs (such as `announce:requester-settle:...`) may be retried after a
 * prior unstarted attempt settled as a terminal error on the same child session. Allow replacing
 * that dead error row while continuing to reject active, paused, unsettled, successful, or foreign
 * collisions.
 */
function canReuseSettledFailedReplacementRunId(
  existing: SubagentRunRecord,
  source: SubagentRunRecord,
): boolean {
  return (
    matchesSubagentChildSessionOwner(existing, source.childSessionKey, source.childAgentId) &&
    existing.execution.status === "terminal" &&
    existing.execution.outcome?.status === "error" &&
    existing.cleanupHandled === true &&
    !isSubagentPausedByYield(existing)
  );
}

export class SubagentRecoveryManager extends SubagentWaitManager {
  protected captureAdmissionRejection(
    entry: SubagentRunRecord,
    sessionEffects?: SubagentSessionEffects,
  ): SubagentAdmissionRejection {
    const { runId, generation, createdAt } = entry;
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const context = captureOpenClawStateWorkerContext();
    const resolver = getGatewayContextResolver(entry);
    const gateway = resolver?.();
    const isCurrent = () => {
      try {
        assertSubagentRegistryWriteSourceCurrent(context);
      } catch {
        return false;
      }
      return (
        isAgentEventLifecycleGenerationCurrent(lifecycleGeneration) &&
        isSameSubagentRunOwner(this.options.runs.get(runId), entry) &&
        entry.runId === runId &&
        entry.generation === generation &&
        entry.createdAt === createdAt &&
        getGatewayContextResolver(entry) === resolver &&
        (!resolver || (gateway !== undefined && resolver() === gateway))
      );
    };
    const assertHostCurrent = () => {
      if (!isCurrent()) {
        throw new Error("Plugin subagent admission cleanup host changed.");
      }
      sessionEffects?.assertHostCurrent();
    };
    const nativeCheck = sessionEffects?.nativeCheck;
    const completionSessionEffects: SubagentSessionEffects | undefined = sessionEffects
      ? {
          async isCurrent() {
            return isCurrent() && (await sessionEffects.isCurrent()) && isCurrent();
          },
          assertHostCurrent,
          assertCurrentEntry(current) {
            assertHostCurrent();
            sessionEffects.assertCurrentEntry(current);
          },
          ...(nativeCheck
            ? {
                nativeCheck: {
                  source: nativeCheck.source,
                  assertCurrent(current) {
                    assertHostCurrent();
                    nativeCheck.assertCurrent(current);
                  },
                },
              }
            : {}),
        }
      : undefined;
    let failure: { error: string; endedAt: number } | undefined;
    return async (error) => {
      if (!isCurrent() || this.options.runs.get(runId)?.execution.endedAt !== undefined) {
        return;
      }
      failure ??= { error, endedAt: Date.now() };
      // The committed row owes an outcome after caller authority is revoked.
      // It never started a turn, so old child history cannot supply its result.
      await this.options.completeSubagentRun({
        runId,
        expectedEntry: entry,
        endedAt: failure.endedAt,
        outcome: { status: "error", error: failure.error },
        reason: SUBAGENT_ENDED_REASON_ERROR,
        completionSnapshot: { resultText: failure.error, capturedAt: failure.endedAt },
        sessionEffects: completionSessionEffects,
        // Callers without an admitted child source may settle the registry, never its session.
        suppressSessionEffects: sessionEffects ? undefined : true,
        triggerCleanup: true,
        recoveryCurrent: { isHostCurrent: isCurrent, prepare: async () => isCurrent() },
      });
    };
  }

  protected planSupersededKillReconciliations(
    rows: ReadonlyMap<string, SubagentRunRecord>,
    next: SubagentRunRecord,
  ): Map<string, SubagentRunRecord | null> {
    const postimages = new Map<string, SubagentRunRecord | null>();
    for (const current of rows.values()) {
      if (
        !matchesSubagentChildSessionOwner(current, next.childSessionKey, next.childAgentId) ||
        current.runId === next.runId ||
        compareSubagentRunGeneration(current, next) >= 0 ||
        !current.killReconciliation
      ) {
        continue;
      }
      postimages.set(current.runId, {
        ...current,
        killReconciliation: {
          ...current.killReconciliation,
          supersededAt: Math.min(
            current.killReconciliation.supersededAt ?? next.createdAt,
            next.createdAt,
          ),
        },
      });
    }
    return postimages;
  }

  /**
   * Continues a `sessions_yield`-paused run under a new gateway runId.
   *
   * A follow-up dispatched to a paused child session is the same unit of work as
   * the run that yielded, so it must adopt that row instead of minting a sibling.
   * Registering a new row would move the requester to the child's own main session
   * and strand the original requester's paused row as merely superseded: its
   * announce stays gated on `pauseReason`, and its settle batch keeps deferring
   * because the row still counts as an unsettled descendant. Returns false when no
   * paused row owns the session, leaving ordinary registration to the caller.
   */
  readonly adoptPausedSubagentRunForFollowUp = async (params: {
    childSessionKey: string;
    startedByPluginId?: string;
    childAgentId?: string;
    runId: string;
    task: string;
    sessionEntry?: SubagentRunRecord["childSessionIdentity"];
    /** Exact paused owner captured by explicit task-resume admission. */
    expected?: SubagentRunRecord;
    gatewayContextResolver?: GatewayContextResolver;
    retainAdmission?: (reject: SubagentAdmissionRejection) => void;
    admissionSessionEffects?: SubagentSessionEffects;
    assertCurrent?: () => void;
    onPublished?: (entry: SubagentRunRecord) => void;
  }): Promise<boolean> => {
    const childSessionKey = params.childSessionKey.trim();
    const runId = params.runId.trim();
    if (!childSessionKey || !runId) {
      return false;
    }
    const childAgentId = params.childAgentId ?? params.expected?.childAgentId;
    // Select the newest paused row rather than the newest row overall: a
    // requester-bound follow-up stays a sibling at a higher generation, and
    // matching on generation alone would let that sibling hide the paused owner
    // and park its requester for good.
    const paused = getLatestSubagentRunByChildSessionKeyFromRuns(
      this.options.getRunsForChildSession(childSessionKey, childAgentId),
      childSessionKey,
      (entry) => isSubagentPausedByYield(entry),
      childAgentId,
    );
    if (!paused || (params.expected && !isSameSubagentRunOwner(paused, params.expected))) {
      return false;
    }
    let refreshCompletionAuthority: true | undefined;
    try {
      // A surviving requester owns the whole cohort, including this successor.
      subagentRuns.runWithCompletionAuthority(paused, () => undefined);
    } catch {
      refreshCompletionAuthority = true;
    }
    return this.replaceSubagentRunAfterSteer({
      assertCurrent: params.assertCurrent,
      retainAdmission: params.retainAdmission,
      admissionSessionEffects: params.admissionSessionEffects,
      onPublished: params.onPublished,
      previousRunId: paused.runId,
      nextRunId: runId,
      startedByPluginId: params.startedByPluginId,
      expected: paused,
      sessionEntry: params.sessionEntry,
      // A paused row is terminal by construction; adoption is exactly the case the
      // ended-source gate exists to keep out of unrelated replacement callers.
      allowEndedSource: true,
      refreshCompletionAuthority,
      // The original requester is idle behind its own yield, so its wake credential
      // is the only path back to it once this follow-up settles.
      preserveRequesterSettleWake: true,
      // The explicit follow-up becomes this task's current prompt.
      task: params.task,
      ...(params.gatewayContextResolver
        ? { gatewayContextResolver: params.gatewayContextResolver }
        : {}),
    });
  };

  /**
   * A follow-up admitted while the yielding turn still runs registers a sibling.
   * Whichever commit lands second hands the pause's requester, completion custody,
   * and settle-wake to that follow-up. Requester-bound follow-ups keep their own delivery.
   */
  readonly adoptPausedSubagentRunIntoSuccessor = async (params: {
    childSessionKey: string;
    childAgentId?: string;
    retainAdmission?: (reject: SubagentAdmissionRejection) => void;
    admissionSessionEffects?: SubagentSessionEffects;
    assertCurrent?: () => void;
  }): Promise<boolean> => {
    const { childSessionKey, childAgentId } = params;
    const runs = [...this.options.getRunsForChildSession(childSessionKey, childAgentId)];
    const paused = getLatestSubagentRunByChildSessionKeyFromRuns(
      runs,
      childSessionKey,
      (entry) => isSubagentPausedByYield(entry),
      childAgentId,
    );
    if (!paused) {
      return false;
    }
    const successor = runs
      .filter(
        (row) =>
          matchesSubagentChildSessionOwner(row, paused.childSessionKey, paused.childAgentId) &&
          compareSubagentRunGeneration(row, paused) > 0 &&
          continuesPausedSubagentRun(row),
      )
      .toSorted(compareSubagentRunGeneration)[0];
    if (!successor) {
      return false;
    }
    try {
      return await this.replaceSubagentRunAfterSteer({
        previousRunId: paused.runId,
        nextRunId: successor.runId,
        expected: paused,
        successor,
        allowEndedSource: true,
        preserveRequesterSettleWake: true,
        task: successor.task,
        gatewayContextResolver: getGatewayContextResolver(successor),
        assertCurrent: params.assertCurrent,
        retainAdmission: params.retainAdmission,
        admissionSessionEffects: params.admissionSessionEffects,
      });
    } catch (error) {
      log.warn("failed to adopt paused subagent run into its admitted follow-up", {
        error,
        pausedRunId: paused.runId,
        successorRunId: successor.runId,
      });
      return false;
    }
  };

  /** A direct review of the sole accepted child can finish its waiting private parent's task. */
  readonly adoptDescendantReview = async (
    child: SubagentRunRecord,
    review: PreparedSessionRun,
    assertChildCurrent: () => void,
  ): Promise<void> => {
    const instance = subagentRuns.getRequesterRunInstance(child);
    const parent = instance && this.options.runs.get(instance.runId);
    const receipt = child.delivery?.requesterDelivery;
    const requester = subagentRuns.getRequesterCompletion(child);
    const admitted = {
      sessionId: review.sessionId,
      lifecycleRevision: review.lifecycleRevision ?? undefined,
    };
    if (
      !parent ||
      !instance ||
      (requester && !isSameSubagentRunOwner(this.options.runs.get(requester.runId), parent)) ||
      parent.createdAt >= child.createdAt ||
      parent.completionTarget !== "parent" ||
      review.sessionKey !== child.requesterSessionKey ||
      !matchesSubagentChildSessionOwner(parent, review.sessionKey, child.requesterAgentId) ||
      resolveSubagentChildAuthority(parent, admitted).status !== "verified" ||
      receipt?.state !== "consumed" ||
      !receipt.runId ||
      !matchesPersistedClientRunId(receipt.runId, review.runId)
    ) {
      return;
    }
    // Completion custody binds this child to the spawning attempt across resumes.
    // An individual review cannot speak for a multi-child cohort, including a sibling
    // already cleaned up. Count the attempt's accepted receipts, not session history.
    const [spawn, sibling] = mergeAcceptedSessionSpawnsForRun(instance);
    if (!spawn || sibling || spawn.childSessionKey !== child.childSessionKey) {
      return;
    }
    const stillWaiting = () => {
      const current = this.options.runs.get(parent.runId);
      return (
        current?.wakeOnDescendantSettle === true &&
        current.execution.outcome?.status === "ok" &&
        !current.suppressCompletionDelivery &&
        !current.suppressAnnounceReason &&
        !current.cleanupCompletedAt &&
        current.delivery?.status === "pending" &&
        !hasConsumedRequesterInput(current) &&
        this.currentRunOwnsSession(parent)
      );
    };
    if (!stillWaiting()) {
      return;
    }
    await this.replaceSubagentRunAfterSteer({
      previousRunId: parent.runId,
      nextRunId: review.runId,
      expected: parent,
      onPublished: (next) => adoptCliMcpStartup(parent, next, admitted),
      allowEndedSource: true,
      preserveRequesterSettleWake: true,
      lifecycleGeneration:
        child.execution.lifecycleGeneration ?? getAgentEventLifecycleGeneration(),
      assertCurrent: () => {
        assertChildCurrent();
        if (!stillWaiting()) {
          throw new SubagentRegistryMutationRejectedError(
            "Descendant review lost its private parent",
          );
        }
      },
    });
  };

  readonly replaceSubagentRunAfterSteer = async (replaceParams: {
    startedByPluginId?: string;
    previousRunId: string;
    nextRunId: string;
    expected?: SubagentRunRecord;
    successor?: SubagentRunRecord;
    runTimeoutSeconds?: number;
    allowEndedSource?: boolean;
    /** Ordinary next turns retain the completed execution's independent delivery. */
    preserveCompletedRun?: boolean;
    /** An explicitly admitted paused follow-up owns fresh completion authority. */
    refreshCompletionAuthority?: true;
    /** Admitted identity for a new task or verification of a paused task's Goal return. */
    sessionEntry?: SubagentRunRecord["childSessionIdentity"];
    preserveFrozenResultFallback?: boolean;
    // A follow-up that continues a paused run inherits the original requester's
    // wake credential. An operator steer intentionally drops it: the operator is
    // already the live audience, so re-arming would wake a requester that is no
    // longer waiting. Without this the yielded parent loses its only wake path
    // and its settle batch defers with nothing recording why.
    preserveRequesterSettleWake?: boolean;
    transcriptTarget?: AgentRunSessionTarget;
    task?: string;
    lifecycleGeneration?: string;
    gatewayContextResolver?: GatewayContextResolver;
    retainAdmission?: (reject: SubagentAdmissionRejection) => void;
    admissionSessionEffects?: SubagentSessionEffects;
    assertCurrent?: () => void;
    onPublished?: (entry: SubagentRunRecord) => void;
  }): Promise<boolean> => {
    const previousRunId = replaceParams.previousRunId.trim();
    const nextRunId = replaceParams.nextRunId.trim();
    const { startedByPluginId } = replaceParams;
    if (!previousRunId || !nextRunId) {
      return false;
    }
    const lifecycleGeneration =
      replaceParams.lifecycleGeneration ?? getAgentEventLifecycleGeneration();
    if (!isAgentEventLifecycleGenerationCurrent(lifecycleGeneration)) {
      return false;
    }
    const assertCurrent = () => {
      replaceParams.assertCurrent?.();
      if (!isAgentEventLifecycleGenerationCurrent(lifecycleGeneration)) {
        throw new SubagentRegistryMutationRejectedError(
          "Subagent replacement lifecycle changed before commit",
        );
      }
    };
    const selected = this.options.runs.get(previousRunId);
    if (!selected) {
      return false;
    }
    const preserveCompletedRun = replaceParams.preserveCompletedRun === true;
    const refreshCompletionAuthority =
      preserveCompletedRun || replaceParams.refreshCompletionAuthority === true;
    const authority = refreshCompletionAuthority
      ? await captureOperatorToolGatewayContinuationContext(undefined, { retainRequester: true })
      : undefined;
    const newTaskSource = preserveCompletedRun
      ? (captureQueuedOperatorRecoverySource(authority?.operatorAuthority) ?? {
          kind: "unavailable" as const,
          reason: "no-source" as const,
        })
      : undefined;
    let custodyTransferred = false;
    const runIds = new Set([
      previousRunId,
      nextRunId,
      ...Array.from(
        this.options.getRunsForChildSession(selected.childSessionKey, selected.childAgentId),
        (row) => row.runId,
      ),
      ...(selected.requesterSettleWake?.batchRunIds ?? []),
    ]);
    let replacement:
      | {
          source: SubagentRunRecord;
          next: SubagentRunRecord;
          replacedFailedNext?: SubagentRunRecord;
        }
      | undefined;
    let publishedNext: SubagentRunRecord | undefined;
    try {
      if (refreshCompletionAuthority) {
        assertRequiredCompletionCustody(selected, authority);
      }
      replacement = await mutateSubagentRuns(
        [...runIds],
        (rows) => {
          const source = rows.get(previousRunId);
          if (
            !source ||
            !isSameSubagentRunOwner(source, selected) ||
            (preserveCompletedRun &&
              (source.execution.status !== "terminal" ||
                isSubagentPausedByYield(source) ||
                previousRunId === nextRunId)) ||
            (replaceParams.expected && !isSameSubagentRunOwner(source, replaceParams.expected)) ||
            (replaceParams.expected &&
              ((typeof source.execution.endedAt === "number" && !replaceParams.allowEndedSource) ||
                source.killReconciliation ||
                source.killIntent)) ||
            !isAgentEventLifecycleGenerationCurrent(lifecycleGeneration)
          ) {
            return { value: undefined };
          }
          const absorbed = replaceParams.successor ? rows.get(nextRunId) : undefined;
          const existingNext =
            !replaceParams.successor && previousRunId !== nextRunId
              ? rows.get(nextRunId)
              : undefined;
          if (replaceParams.successor) {
            if (
              !isSubagentPausedByYield(source) ||
              !absorbed ||
              !isSameSubagentRunOwner(absorbed, replaceParams.successor) ||
              compareSubagentRunGeneration(absorbed, source) <= 0 ||
              !continuesPausedSubagentRun(absorbed)
            ) {
              return { value: undefined };
            }
          } else if (existingNext && !canReuseSettledFailedReplacementRunId(existingNext, source)) {
            throw new SubagentRegistryMutationRejectedError(
              "Replacement subagent id already exists",
            );
          }
          const siblings = [
            ...this.options.getRunsForChildSession(source.childSessionKey, source.childAgentId),
          ];
          if (
            siblings.some((row) => !runIds.has(row.runId)) ||
            (source.requesterSettleWake?.batchRunIds ?? []).some((id) => !runIds.has(id))
          ) {
            throw new SubagentRegistryMutationRejectedError("Replacement subagent cohort changed");
          }
          const now = Date.now();
          const generation = nextSubagentRunGeneration(
            [...siblings, source, ...(existingNext ? [existingNext] : [])],
            source.childSessionKey,
            source.childAgentId,
          );
          const spawnMode = source.spawnMode === "session" ? "session" : "run";
          const runTimeoutSeconds =
            replaceParams.runTimeoutSeconds ?? source.runTimeoutSeconds ?? 0;
          const preserveFrozenResultFallback = replaceParams.preserveFrozenResultFallback === true;
          const sessionStartedAt = getSubagentSessionStartedAt(source) ?? now;
          const accumulatedRuntimeMs =
            getSubagentSessionRuntimeMs(
              source,
              typeof source.execution.endedAt === "number" ? source.execution.endedAt : now,
            ) ?? 0;

          // Follow-up work keeps the latest direction in the task's durable record.
          const nextTask =
            typeof replaceParams.task === "string" && replaceParams.task.length > 0
              ? replaceParams.task
              : source.task;
          // The frozen batch is addressed by runId. Adoption retires the previous id,
          // so an unmapped membership list would drop this row from its own batch and
          // let the wave complete without ever waking the requester.
          // A child-only pause notice ends with adoption; it never owns the result.
          const sourceRequesterSettleWake =
            replaceParams.preserveRequesterSettleWake && hasRequesterCompletionCohort(source)
              ? source.requesterSettleWake
              : undefined;
          const remapRequesterSettleWake = (
            wake: RequesterSettleWakeState,
          ): RequesterSettleWakeState => ({
            ...(wake === sourceRequesterSettleWake && wake.pauseNotice
              ? { ...resetRequesterSettleWakeRetry(wake), pauseNotice: undefined }
              : wake),
            ...(wake.batchRunIds
              ? {
                  batchRunIds: wake.batchRunIds
                    .map((runId) => (runId === previousRunId ? nextRunId : runId))
                    .toSorted(),
                }
              : {}),
          });
          // A reused key must not transfer the old controller's custody to a different child.
          const admittedChild =
            preserveCompletedRun &&
            replaceParams.sessionEntry?.sessionId === source.childSessionIdentity?.sessionId
              ? replaceParams.sessionEntry
              : undefined;
          const childSessionIdentity =
            admittedChild ?? absorbed?.childSessionIdentity ?? source.childSessionIdentity;
          const childAuthority = resolveSubagentChildAuthority(
            preserveCompletedRun ? { ...source, childSessionIdentity } : (absorbed ?? source),
          );
          const pluginOwnerId =
            absorbed?.execution.startedByPluginId ??
            startedByPluginId ??
            (preserveCompletedRun ? undefined : source.execution.startedByPluginId);
          const retainsLineage =
            Boolean(pluginOwnerId) &&
            Boolean(childSessionIdentity?.sessionId) &&
            !preserveCompletedRun &&
            pluginOwnerId === source.execution.startedByPluginId &&
            childSessionIdentity?.sessionId === source.childSessionIdentity?.sessionId &&
            (childSessionIdentity?.lifecycleRevision ?? null) ===
              (source.childSessionIdentity?.lifecycleRevision ?? null);
          const absorbedPredecessors =
            absorbed?.generation === undefined
              ? (absorbed?.predecessors ?? [])
              : [
                  ...(absorbed.predecessors ?? []),
                  { runId: absorbed.runId, generation: absorbed.generation },
                ];
          const next: SubagentRunRecord = normalizeSubagentRunState({
            ...source,
            runId: nextRunId,
            predecessors:
              retainsLineage && source.generation !== undefined
                ? [
                    ...(source.predecessors ?? []),
                    { runId: source.runId, generation: source.generation },
                    ...absorbedPredecessors,
                  ]
                : absorbedPredecessors.length
                  ? absorbedPredecessors
                  : undefined,
            // Completed follow-ups start a new task; steer retains its task's lineage.
            taskRunId: preserveCompletedRun ? nextRunId : (source.taskRunId ?? source.runId),
            requesterOperatorSource: preserveCompletedRun
              ? newTaskSource
              : source.requesterOperatorSource,
            requesterTurnRunId: preserveCompletedRun ? undefined : source.requesterTurnRunId,
            requesterTurnYielded: preserveCompletedRun ? undefined : source.requesterTurnYielded,
            retireAfterSettle: preserveCompletedRun ? undefined : source.retireAfterSettle,
            task: nextTask,
            generation,
            createdAt: now,
            ...(childSessionIdentity ? { childSessionIdentity } : {}),
            sessionStartedAt,
            accumulatedRuntimeMs,
            endedReason: undefined,
            pauseReason: undefined,
            waitForMessage: undefined,
            endedHookEmittedAt: undefined,
            browserCleanupDispatchedAt: undefined,
            deleteCleanupDispatchedAt: undefined,
            wakeOnDescendantSettle: undefined,
            requesterSettleWake: sourceRequesterSettleWake
              ? remapRequesterSettleWake(sourceRequesterSettleWake)
              : undefined,
            execution: {
              ...(absorbed?.execution ?? {
                status: "running",
                startedAt: now,
                lifecycleGeneration,
                transcriptTarget: replaceParams.transcriptTarget,
              }),
              ...(pluginOwnerId ? { startedByPluginId: pluginOwnerId } : {}),
              ...(childAuthority.status === "legacy-unverified"
                ? { suppressSessionEffects: true }
                : {}),
            },
            swarmLaunchPending: false,
            completion: {
              required: source.expectsCompletionMessage === true,
              fallbackResultText: preserveFrozenResultFallback
                ? source.completion?.resultText
                : undefined,
              fallbackCapturedAt: preserveFrozenResultFallback
                ? source.completion?.capturedAt
                : undefined,
            },
            cleanupCompletedAt: undefined,
            cleanupHandled: false,
            suppressAnnounceReason: undefined,
            killReconciliation: undefined,
            killIntent: undefined,
            suppressCompletionDelivery: undefined,
            spawnMode,
            archiveAtMs: undefined,
            runTimeoutSeconds,
          });
          clearDeliveryState(next);
          const postimages = this.planSupersededKillReconciliations(rows, next);
          for (const memberRunId of sourceRequesterSettleWake?.batchRunIds ?? []) {
            const member = rows.get(memberRunId);
            const wake = member?.requesterSettleWake;
            if (
              !member ||
              memberRunId === previousRunId ||
              memberRunId === nextRunId ||
              member.requesterSessionKey !== source.requesterSessionKey ||
              member.requesterAgentId !== source.requesterAgentId ||
              !wake?.batchRunIds?.includes(previousRunId) ||
              wake.rearmGeneration !== sourceRequesterSettleWake?.rearmGeneration
            ) {
              continue;
            }
            postimages.set(memberRunId, {
              ...(postimages.get(memberRunId) ?? member),
              requesterSettleWake: remapRequesterSettleWake(wake),
            });
          }
          postimages.set(nextRunId, next);
          if (preserveCompletedRun) {
            postimages.set(previousRunId, {
              ...source,
              execution: { ...source.execution, suppressSessionEffects: true },
            });
          } else if (previousRunId !== nextRunId) {
            postimages.set(previousRunId, null);
          }
          return {
            value: { source, next, ...(existingNext ? { replacedFailedNext: existingNext } : {}) },
            postimages,
            removalReason: "superseded",
          };
        },
        {
          runs: this.options.runs,
          assertCurrent: () => {
            assertCurrent();
            authority?.assertCurrent();
          },
          onPublished: (postimages, value) => {
            const next = postimages.get(nextRunId);
            if (!value || !next) {
              return;
            }
            publishedNext = next;
            bindGatewayContextResolver(
              next,
              replaceParams.gatewayContextResolver ?? getGatewayContextResolver(value.source),
            );
            replaceParams.retainAdmission?.(
              this.captureAdmissionRejection(next, replaceParams.admissionSessionEffects),
            );
            if (!preserveCompletedRun) {
              subagentRuns.transferCompletionAuthority(value.source, next);
              if (
                replaceParams.preserveRequesterSettleWake &&
                isSubagentPausedByYield(value.source)
              ) {
                const admitted =
                  replaceParams.sessionEntry ?? replaceParams.successor?.childSessionIdentity;
                adoptCliMcpStartup(value.source, next, admitted);
                adoptGoalContinuationReturn(value.source, next, admitted);
              }
            }
            if (refreshCompletionAuthority && authority) {
              // The newly admitted caller replaces predecessor custody, including
              // a retired legacy source; persisted rows alone never grant it.
              const sameRequesterTask =
                !preserveCompletedRun &&
                (next.taskRunId ?? next.runId) === (value.source.taskRunId ?? value.source.runId) &&
                next.requesterSessionKey === value.source.requesterSessionKey &&
                next.requesterAgentId === value.source.requesterAgentId &&
                next.requesterStorePath === value.source.requesterStorePath &&
                next.requesterTurnRunId === value.source.requesterTurnRunId;
              // Transfer keeps accounting metadata for this task, never its predecessor's permission.
              const requesterRunInstance = sameRequesterTask
                ? subagentRuns.getRequesterRunInstance(next)
                : undefined;
              subagentRuns.bindCompletionAuthority(
                next,
                authority,
                requesterRunInstance?.runId === next.requesterTurnRunId
                  ? requesterRunInstance
                  : undefined,
                sameRequesterTask ? subagentRuns.getRequesterCompletion(next) : undefined,
                sameRequesterTask ? subagentRuns.getProducingRunModel(next) : undefined,
              );
              custodyTransferred = true;
            }
            subagentRuns.commitOwnership(next);
            if (replaceParams.successor) {
              subagentRuns.releaseCompletionAuthority(replaceParams.successor);
            }
            if (value.replacedFailedNext) {
              subagentRuns.releaseCompletionAuthority(value.replacedFailedNext);
            }
            if (!preserveCompletedRun && previousRunId !== nextRunId) {
              // Remapped cohorts must not queue behind their replaced input.
              retireSubagentControllerInputs(value.source);
            }
            replaceParams.onPublished?.(next);
          },
        },
      );
    } catch (error) {
      log.warn("failed to persist replacement subagent run", {
        error,
        previousRunId,
        nextRunId,
      });
      if (replaceParams.lifecycleGeneration !== undefined) {
        return false;
      }
      throw error;
    } finally {
      if (!custodyTransferred) {
        authority?.release();
      }
    }
    if (!replacement) {
      return false;
    }
    const source = replacement.source;
    const next = publishedNext ?? replacement.next;
    if (!isSameSubagentRunOwner(this.options.runs.get(nextRunId), next)) {
      return true;
    }
    if (!preserveCompletedRun) {
      replaceRequesterCronAuthorityEntry({
        previous: source,
        next,
        preserve: replaceParams.preserveRequesterSettleWake === true,
      });
    }
    if (replacement.replacedFailedNext) {
      this.options.clearPendingLifecycleError(nextRunId);
      this.options.resumedRuns.delete(getSubagentRunRuntimeKey(replacement.replacedFailedNext));
    }
    if (preserveCompletedRun && !source.cleanupHandled) {
      this.options.resumedRuns.delete(getSubagentRunRuntimeKey(source));
      this.options.resumeSubagentRun(previousRunId);
    } else if (!preserveCompletedRun && previousRunId !== nextRunId) {
      this.options.clearPendingLifecycleError(previousRunId);
      this.options.resumedRuns.delete(getSubagentRunRuntimeKey(source));
      if (
        resolveSubagentChildAuthority(source).status === "verified" &&
        source.execution.transcriptTarget &&
        source.execution.transcriptTarget !== next.execution.transcriptTarget
      ) {
        const retiredTarget = source.execution.transcriptTarget;
        // The committed replacement owns cleanup beyond its caller's lifetime,
        // including when restart closes admission before this tail settles.
        void runWithGatewayDetachedWorkContinuation(
          () => removeInternalSessionEffectsSession(retiredTarget),
          "subagents:replacement-cleanup",
        ).catch((error: unknown) => {
          log.warn("failed to remove replaced subagent internal session effects", {
            previousRunId,
            nextRunId,
            error,
          });
        });
      }
    }
    this.options.ensureListener();
    // Always start sweeper — session-mode runs (no archiveAtMs) also need TTL cleanup.
    this.options.startSweeper();
    void this.waitForSubagentCompletion(nextRunId, next);
    return true;
  };
}
