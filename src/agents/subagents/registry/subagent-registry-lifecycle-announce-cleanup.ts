import { materializeErrorStack } from "../../../infra/error-graph-internal.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { defaultRuntime } from "../../../runtime.js";
import { retireSessionControllerInput } from "../../../sessions/session-controller.mailbox.js";
import { isSessionRunActive } from "../../../sessions/session-controller.queries.js";
import { normalizeDeliveryContext } from "../../../utils/delivery-context.shared.js";
import { resolveSubagentRequesterAgentId } from "../../subagent-requester-owner.js";
import { reserveSubagentCompletionControllerSource } from "../announce/subagent-announce-controller-source.js";
import { loadSessionEntryByKey } from "../announce/subagent-announce-delivery.runtime.js";
import {
  acceptsAnnounceDeliveryResult,
  resolveAnnounceCleanupOutcome,
} from "../announce/subagent-announce-obligation.js";
import {
  matchesSubagentChildSessionOwner,
  resolveRecordedRequester,
  resolveSubagentChildAgentId,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import {
  ensureDeliveryState,
  getDeliveryLastError,
  hasConsumedRequesterInput,
  isDeliverySuspended,
  clearSubagentPendingDelivery,
  loadPendingFinalDeliveryPayload,
  recordRequesterDelivery,
  recordRequesterHandoff,
  resolveRequesterDeliveryOutcome,
} from "./subagent-delivery-state.js";
import { resolveAnnounceDeliveryDeadline } from "./subagent-registry-cleanup.js";
import { resolveAnnounceRetryDelayMs } from "./subagent-registry-helpers.js";
import {
  retireSupersededCleanupIfNeeded,
  beginSubagentCleanup,
  runDetachedCleanupAttempt,
  runWithSubagentCleanupWorkAdmission,
  isSubagentCompletionDeliveryAllowed,
  scheduleResumeSubagentRun,
} from "./subagent-registry-lifecycle-cleanup.js";
import type { SubagentLifecycleAnnounceCleanupContext } from "./subagent-registry-lifecycle-context.js";
import {
  formatAnnounceDeliveryError,
  hasPriorRequesterDeliveryMirror,
  recordAnnounceDeliveryResult,
} from "./subagent-registry-lifecycle-delivery.js";
import { finalizeSubagentCleanup } from "./subagent-registry-lifecycle-finalize-cleanup.js";
import { buildSafeLifecycleErrorMeta } from "./subagent-registry-lifecycle-log.js";
import { commitSubagentLifecycleMutation } from "./subagent-registry-lifecycle-persistence.js";
import { scheduleRequesterSettleWake } from "./subagent-registry-lifecycle-wake.js";
import { getCurrentSubagentRunOwner, subagentRuns } from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  assertSubagentRegistryWriteOutcomeKnown,
} from "./subagent-registry-persistence.js";
import { buildSubagentSessionListReadIndex } from "./subagent-registry-read.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { observeSubagentRequesterDelivery } from "./subagent-requester-delivery.js";
import { hasRequesterCompletionCohort } from "./subagent-requester-settle-identity.js";
import { hasRequesterTurnYielded } from "./subagent-requester-turn-custody.js";
import { isClaimedByLiveRequesterTurn } from "./subagent-requester-turn-liveness.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";
import { deleteSubagentSessionForCleanup } from "./subagent-session-cleanup.js";

type RunSubagentAnnounceFlow =
  (typeof import("../announce/subagent-announce.js"))["runSubagentAnnounceFlow"];
type SubagentAnnounceFlowOutcome = Awaited<ReturnType<RunSubagentAnnounceFlow>>;

export const resumeAncestorCleanup = (
  context: SubagentLifecycleAnnounceCleanupContext,
  settledEntry: SubagentRunRecord,
) => {
  const params = context.options;
  const visited = [settledEntry];
  const wakeSiblings = (settled: SubagentRunRecord) => {
    const requesterAgent = resolveRecordedRequester(settled);
    for (const entry of params.runs.values()) {
      if (
        entry.runId !== settled.runId &&
        entry.requesterSettleWake &&
        entry.requesterSessionKey === settled.requesterSessionKey &&
        resolveRecordedRequester(entry) === requesterAgent &&
        (entry.requesterStorePath ?? null) === (settled.requesterStorePath ?? null)
      ) {
        scheduleRequesterSettleWake(context, entry.runId, entry);
      }
    }
  };
  wakeSiblings(settledEntry);
  let requesterSessionKey = settledEntry.requesterSessionKey;
  let requesterAgentId = settledEntry.requesterAgentId;
  while (
    requesterSessionKey &&
    !visited.some((entry) =>
      matchesSubagentChildSessionOwner(entry, requesterSessionKey, requesterAgentId),
    )
  ) {
    const entry = params.getLatestRunForChildSession(
      requesterSessionKey,
      undefined,
      requesterAgentId,
    );
    if (!entry || params.runs.get(entry.runId) !== entry) {
      break;
    }
    visited.push(entry);
    requesterSessionKey = entry.requesterSessionKey;
    requesterAgentId = entry.requesterAgentId;
    const { runId } = entry;
    if (entry.requesterSettleWake) {
      scheduleRequesterSettleWake(context, runId, entry);
    }
    wakeSiblings(entry);
    if (
      typeof entry.execution.endedAt !== "number" ||
      entry.cleanupCompletedAt ||
      entry.cleanupHandled ||
      context.cleanupFailureCounts.has(getSubagentRunRuntimeKey(entry)) ||
      isDeliverySuspended(entry) ||
      params.suppressAnnounceForSteerRestart(entry)
    ) {
      continue;
    }
    params.resumedRuns.delete(getSubagentRunRuntimeKey(entry));
    params.resumeSubagentRun(runId);
  }
};

export const startSubagentAnnounceCleanupFlow = (
  context: SubagentLifecycleAnnounceCleanupContext,
  observedEntry: SubagentRunRecord,
): boolean => {
  const params = context.options;
  const publishedEntry = getCurrentSubagentRunOwner(params.runs, observedEntry);
  if (!publishedEntry || resolveSubagentChildAuthority(publishedEntry).status === "mismatch") {
    return false;
  }
  let entry = publishedEntry;
  let runId = entry.runId;
  const runtimeKey = getSubagentRunRuntimeKey(observedEntry);
  if (entry.killReconciliation) {
    return false;
  }
  const cleanup = entry.cleanup;
  const skipRequesterDelivery = entry.suppressCompletionDelivery === true;
  if (
    entry.completionTarget === "parent" &&
    isClaimedByLiveRequesterTurn(entry) &&
    !skipRequesterDelivery &&
    entry.delivery?.status !== "delivered"
  ) {
    return false;
  }
  const checkDescendants = skipRequesterDelivery && entry.wakeOnDescendantSettle === true;
  let suppressSessionEffects = !context.sessionEffectsHostCurrent(entry);
  const attempt = beginSubagentCleanup(context, runId);
  if (!attempt) {
    return false;
  }
  const { cleanupGeneration, stateContext } = attempt;
  const runCleanup = (run: (releasePreparation: () => void) => Promise<void>) =>
    runDetachedCleanupAttempt(context, entry, attempt, run);
  const assertPersistenceCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    const current = getCurrentSubagentRunOwner(params.runs, entry);
    assertSubagentRegistryWriteOutcomeKnown([current?.runId ?? runId], stateContext.admission);
  };
  const assertCurrent = () => {
    assertPersistenceCurrent();
    if (!context.isCleanupGenerationCurrent(entry, cleanupGeneration)) {
      throw new Error("Subagent cleanup generation changed before persistence.");
    }
    const current = getCurrentSubagentRunOwner(params.runs, entry);
    if (current) {
      entry = current;
      runId = current.runId;
    }
  };
  const commit = async (
    mutate: (draft: SubagentRunRecord, current: SubagentRunRecord) => void | false,
    onPublished?: (published: SubagentRunRecord) => void,
  ) => {
    entry = await commitSubagentLifecycleMutation(context, {
      entry,
      stateContext,
      mutate,
      assertCurrent,
      onPublished,
    });
  };
  const alreadyDelivered = () =>
    typeof entry.delivery?.announcedAt === "number" ||
    entry.delivery?.status === "delivered" ||
    hasConsumedRequesterInput(entry);
  const finalizeDelivered = (options?: { skipRequesterDelivery: boolean }) =>
    finalizeSubagentCleanup(context, entry, cleanup, "delivered", cleanupGeneration, stateContext, {
      skipAnnounce: true,
      ...options,
    });
  const suppressChildSessionEffects = async () => {
    suppressSessionEffects = true;
    await commit((draft) => {
      if (draft.execution.suppressSessionEffects === true) {
        return false;
      }
      draft.execution.suppressSessionEffects = true;
      return undefined;
    });
  };
  const childSessionEffectsAllowed = () => {
    assertCurrent();
    if (!suppressSessionEffects && !context.sessionEffectsHostCurrent(entry)) {
      suppressSessionEffects = true;
    }
    return !suppressSessionEffects && context.isCleanupAttemptCurrent(entry, cleanupGeneration);
  };
  const prepareChildSessionEffects = async () => {
    assertCurrent();
    const suppress = !suppressSessionEffects && (await context.shouldSuppressSessionEffects(entry));
    assertPersistenceCurrent();
    if (!context.isCleanupAttemptCurrent(entry, cleanupGeneration)) {
      return false;
    }
    if (suppress || suppressSessionEffects) {
      await suppressChildSessionEffects();
    }
    return childSessionEffectsAllowed();
  };
  const deferChildDeletion = async (insertedMarker?: number) => {
    await commit(
      (draft) => {
        draft.cleanupHandled = false;
        if (insertedMarker !== undefined && draft.deleteCleanupDispatchedAt === insertedMarker) {
          draft.deleteCleanupDispatchedAt = undefined;
        }
      },
      () => params.resumedRuns.delete(runtimeKey),
    );
    scheduleResumeSubagentRun(
      context,
      entry,
      resolveAnnounceRetryDelayMs(1),
      cleanupGeneration,
      stateContext,
    );
    return false;
  };
  const cleanupChildSession = async () => {
    if (cleanup === "delete" && (await prepareChildSessionEffects())) {
      const currentSession = await loadSessionEntryByKey(
        entry.childSessionKey,
        resolveSubagentChildAgentId(entry),
      );
      if (await prepareChildSessionEffects()) {
        const childAuthority = resolveSubagentChildAuthority(entry, currentSession ?? null);
        if (childAuthority.status !== "verified") {
          await suppressChildSessionEffects();
        } else {
          const sessionId = childAuthority.sessionIdentity.sessionId;
          const deletionCurrent = () =>
            childSessionEffectsAllowed() &&
            !isSessionRunActive(sessionId) &&
            buildSubagentSessionListReadIndex(Date.now(), [
              entry.childSessionKey,
            ]).countPendingDescendantRuns(entry.childSessionKey) === 0;
          const prepareDeletion = async () => {
            if (!(await prepareChildSessionEffects()) || isSessionRunActive(sessionId)) {
              return false;
            }
            const pending = await params.countPendingDescendantRuns(
              entry.childSessionKey,
              assertCurrent,
            );
            return deletionCurrent() && pending === 0;
          };
          if (!(await prepareDeletion())) {
            if (childSessionEffectsAllowed()) {
              return deferChildDeletion();
            }
            return true;
          }
          let insertedMarker: number | undefined;
          await commit((draft) => {
            if (draft.deleteCleanupDispatchedAt === undefined) {
              insertedMarker = Date.now();
              draft.deleteCleanupDispatchedAt = insertedMarker;
            }
          });
          const sessionCleanup = await deleteSubagentSessionForCleanup({
            callGateway: params.callGateway,
            gatewayBinding: { resolveGatewayContext: getGatewayContextResolver(entry) },
            isCurrent: deletionCurrent,
            prepareCurrent: prepareDeletion,
            childSessionKey: entry.childSessionKey,
            childAgentId: childAuthority.childAgentId,
            spawnMode: entry.spawnMode,
            expectedSessionId: childAuthority.sessionIdentity.sessionId,
            expectedLifecycleRevision: childAuthority.sessionIdentity.lifecycleRevision,
            onError: (error) =>
              params.warn("sessions.delete failed during subagent cleanup", {
                error: buildSafeLifecycleErrorMeta(error),
                runId,
                childSessionKey: entry.childSessionKey,
              }),
          });
          if (sessionCleanup === "deferred") {
            return deferChildDeletion(insertedMarker);
          }
          if (sessionCleanup === "failed") {
            throw new Error("subagent session cleanup did not complete");
          }
          if (sessionCleanup === "changed") {
            await suppressChildSessionEffects();
          }
        }
      }
    }
    return true;
  };
  if (!checkDescendants && alreadyDelivered()) {
    runCleanup(async () => {
      if (!(await cleanupChildSession())) {
        return;
      }
      await finalizeDelivered();
    });
    return true;
  }
  if (entry.expectsCompletionMessage === false || skipRequesterDelivery) {
    runCleanup(async () => {
      await Promise.resolve();
      assertPersistenceCurrent();
      if (!context.isCleanupAttemptCurrent(entry, cleanupGeneration)) {
        await retireSupersededCleanupIfNeeded(context, entry, cleanupGeneration);
        return;
      }
      if (
        checkDescendants &&
        (await params.countPendingDescendantRuns(entry.childSessionKey, assertCurrent)) > 0
      ) {
        assertCurrent();
        await commit(
          (draft) => {
            draft.cleanupHandled = false;
          },
          () => params.resumedRuns.delete(runtimeKey),
        );
        if ((await params.countPendingDescendantRuns(entry.childSessionKey, assertCurrent)) === 0) {
          assertCurrent();
          params.resumeSubagentRun(runId);
        }
        return;
      }
      if (checkDescendants && alreadyDelivered()) {
        if (!(await cleanupChildSession())) {
          return;
        }
        await finalizeDelivered();
        return;
      }
      if (!(await cleanupChildSession())) {
        return;
      }
      assertPersistenceCurrent();
      if (!context.isCleanupAttemptCurrent(entry, cleanupGeneration)) {
        await retireSupersededCleanupIfNeeded(context, entry, cleanupGeneration);
        return;
      }
      await finalizeDelivered({ skipRequesterDelivery });
    });
    return true;
  }
  const { requesterDisplayKey: _requesterDisplayKey, ...pendingPayload } =
    loadPendingFinalDeliveryPayload(entry);
  const requesterOrigin = normalizeDeliveryContext(pendingPayload.requesterOrigin);
  const requesterSettleGeneration = entry.requesterSettleWake?.rearmGeneration;
  const requesterOwnsCompletion = () => {
    assertCurrent();
    return hasRequesterTurnYielded(entry) || hasRequesterCompletionCohort(entry);
  };
  const requesterTookCompletion = (current: SubagentRunRecord) =>
    hasRequesterTurnYielded(current) ||
    (current.completionTarget === "parent" &&
      current.requesterSettleWake?.requesterYieldBatch === true) ||
    current.requesterSettleWake?.rearmGeneration !== requesterSettleGeneration;
  let latestDeliveryError = getDeliveryLastError(entry);
  let committedDeliveryOwner: SubagentRunRecord | undefined;
  let waitForRequesterDelivery: (() => Promise<void> | undefined) | undefined;
  const finalizeAnnounceCleanup = async (announceOutcome: SubagentAnnounceFlowOutcome) => {
    assertPersistenceCurrent();
    if (!context.isCleanupAttemptCurrent(entry, cleanupGeneration)) {
      await retireSupersededCleanupIfNeeded(context, entry, cleanupGeneration);
      return;
    }
    assertCurrent();
    const mirrorResultText = entry.completion?.resultText;
    const mirrorStartedAt = entry.execution.startedAt;
    const deliveryMirrorAt =
      announceOutcome !== "delivered" && entry.delivery?.status !== "delivered"
        ? await hasPriorRequesterDeliveryMirror(params, entry)
        : undefined;
    assertPersistenceCurrent();
    if (!context.isCleanupAttemptCurrent(entry, cleanupGeneration)) {
      await retireSupersededCleanupIfNeeded(context, entry, cleanupGeneration);
      return;
    }
    assertCurrent();
    let shouldCreditPriorDelivery = entry.delivery?.status === "delivered";
    if (deliveryMirrorAt !== undefined) {
      await commit((draft) => {
        shouldCreditPriorDelivery = draft.delivery?.status === "delivered";
        if (
          draft.completion?.resultText !== mirrorResultText ||
          draft.execution.startedAt !== mirrorStartedAt
        ) {
          return false;
        }
        ensureDeliveryState(draft).deliveredAt ??= deliveryMirrorAt;
        shouldCreditPriorDelivery = true;
        return undefined;
      });
    }
    const handedOff = requesterTookCompletion(entry);
    if (shouldCreditPriorDelivery || handedOff) {
      latestDeliveryError = undefined;
    }
    if (announceOutcome !== "delivered" && latestDeliveryError) {
      await commit((draft) => {
        if (draft.delivery?.status !== "delivered" && !requesterTookCompletion(draft)) {
          ensureDeliveryState(draft).lastError = latestDeliveryError;
        }
      });
    }
    // Stop may retire delivery after this announcement attempt has begun.
    if (
      entry.suppressCompletionDelivery === true &&
      cleanup === "delete" &&
      !(await cleanupChildSession())
    ) {
      return;
    }
    await finalizeSubagentCleanup(
      context,
      entry,
      cleanup,
      resolveAnnounceCleanupOutcome(announceOutcome, {
        delivered: shouldCreditPriorDelivery,
        handedOff,
      }),
      cleanupGeneration,
      stateContext,
    );
  };

  const announceParams: Parameters<RunSubagentAnnounceFlow>[0] = {
    ...pendingPayload,
    runTimeoutSeconds: entry.runTimeoutSeconds,
    requesterAgentId: resolveSubagentRequesterAgentId(params.getRuntimeConfig(), entry),
    requesterOrigin,
    timeoutMs: params.subagentAnnounceTimeoutMs,
    cleanup: suppressSessionEffects ? "keep" : cleanup,
    roundOneReply: entry.completion?.resultText ?? undefined,
    fallbackReply: entry.completion?.fallbackResultText ?? undefined,
    endedReason: entry.endedReason,
    wakeOnDescendantSettle: pendingPayload.wakeOnDescendantSettle === true,
    suppressChildSessionEffects: suppressSessionEffects,
    isChildSessionEffectsAllowed: childSessionEffectsAllowed,
    prepareChildSessionEffects,
    isCompletionDeliveryAllowed: () => {
      assertPersistenceCurrent();
      return (
        isSubagentCompletionDeliveryAllowed(
          context,
          entry,
          cleanupGeneration,
          committedDeliveryOwner,
        ) && subagentRuns.runWithCompletionAuthority(entry, () => true)
      );
    },
    isCompletionOwnedByRequesterYield: requesterOwnsCompletion,
    onBeforeDeleteChildSession:
      cleanup === "delete"
        ? async () => {
            if (!childSessionEffectsAllowed()) {
              return false;
            }
            await commit((draft) => {
              if (
                draft.completion?.required === true &&
                draft.delivery?.status !== "delivered" &&
                draft.delivery?.status !== "failed" &&
                draft.delivery?.status !== "discarded" &&
                draft.delivery?.status !== "not_required"
              ) {
                const delivery = ensureDeliveryState(draft);
                delivery.createdAt ??= Date.now();
                delivery.payload = loadPendingFinalDeliveryPayload(draft);
              }
              draft.deleteCleanupDispatchedAt ??= Date.now();
            });
            return childSessionEffectsAllowed();
          }
        : undefined,
    onDeliveryResult: async (observedDelivery) => {
      await waitForRequesterDelivery?.();
      assertPersistenceCurrent();
      if (!context.isCleanupAttemptCurrent(entry, cleanupGeneration)) {
        const retiredEntry = entry;
        const retiredRunId = runId;
        void runWithSubagentCleanupWorkAdmission(async () => {
          assertSubagentRegistryWriteSourceCurrent(stateContext);
          await retireSupersededCleanupIfNeeded(context, retiredEntry, cleanupGeneration);
        }).catch((error: unknown) => {
          defaultRuntime.log(
            `[warn] subagent superseded cleanup retirement failed (${retiredRunId}): ${String(error)}`,
          );
        });
        return;
      }
      assertCurrent();
      if (observedDelivery.requesterReview) {
        await params.adoptDescendantReview(entry, observedDelivery.requesterReview, assertCurrent);
        assertCurrent();
      }
      const delivery = resolveRequesterDeliveryOutcome([entry], observedDelivery);
      if (
        !acceptsAnnounceDeliveryResult(delivery, {
          delivered: entry.delivery?.status === "delivered",
          handedOff: requesterTookCompletion(entry),
        })
      ) {
        return;
      }
      await commit(
        (draft, previous) => {
          if (
            !acceptsAnnounceDeliveryResult(delivery, {
              delivered: draft.delivery?.status === "delivered",
              handedOff: requesterTookCompletion(draft),
            })
          ) {
            return false;
          }
          recordAnnounceDeliveryResult(draft, delivery, params.runs);
          const deliveryState = ensureDeliveryState(draft);
          latestDeliveryError =
            delivery.delivered || delivery.reason === "completion_handoff_pending"
              ? undefined
              : formatAnnounceDeliveryError(delivery);
          if (delivery.delivered) {
            deliveryState.status = "delivered";
            deliveryState.announcedAt = deliveryState.deliveredAt ?? Date.now();
            clearSubagentPendingDelivery(draft);
          } else {
            deliveryState.lastError = latestDeliveryError;
          }
          if (
            !delivery.delivered &&
            previous.delivery?.lastError === latestDeliveryError &&
            previous.delivery?.lastDropReason === deliveryState.lastDropReason &&
            previous.delivery?.disposition === deliveryState.disposition &&
            previous.delivery?.enqueuedAt === deliveryState.enqueuedAt &&
            previous.delivery?.status === deliveryState.status
          ) {
            return false;
          }
          return undefined;
        },
        delivery.delivered
          ? (published) => {
              committedDeliveryOwner = published;
            }
          : undefined,
      );
    },
    resolveGatewayContext: getGatewayContextResolver(entry),
  };
  runCleanup(async (releasePreparation) => {
    assertCurrent();
    let announceOutcome: SubagentAnnounceFlowOutcome = "undelivered";
    const deadline = new AbortController();
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let controllerInput: Awaited<ReturnType<typeof reserveSubagentCompletionControllerSource>>;
    const expireDelivery = () => {
      const now = Date.now();
      const remainingMs = resolveAnnounceDeliveryDeadline(entry, now) - now;
      if (remainingMs > 0) {
        deadlineTimer = setTimeout(expireDelivery, remainingMs);
        deadlineTimer.unref();
        return;
      }
      const reason = Object.assign(new Error("subagent announce delivery expired"), {
        abortCause: "announce-expired",
      });
      materializeErrorStack(reason);
      deadline.abort(reason);
    };
    expireDelivery();
    try {
      if (entry.expectsCompletionMessage === true && !requesterOwnsCompletion()) {
        controllerInput = await reserveSubagentCompletionControllerSource(entry, undefined, {
          signal: deadline.signal,
        });
        assertCurrent();
        if (!controllerInput) {
          throw new Error("Subagent completion requester is unavailable");
        }
        waitForRequesterDelivery = observeSubagentRequesterDelivery(controllerInput, (fact) =>
          commit((draft) => recordRequesterDelivery(draft, fact)),
        );
        const blockingRunId = controllerInput.mailbox.claim?.inputs.find(
          (source) => source !== controllerInput,
        )?.protocolRunId;
        await commit((draft) => recordRequesterHandoff(draft, blockingRunId));
      }
      announceOutcome = await subagentRuns.runWithCompletionAuthority(entry, (authority) => {
        const deliver = () =>
          params.runSubagentAnnounceFlow({
            ...announceParams,
            controllerInput,
            childAgentId: entry.childAgentId,
            childSessionIdentity: entry.childSessionIdentity,
            signal: deadline.signal,
            onAccepted: releasePreparation,
            onExecutionStarted: () => {
              releasePreparation();
              clearTimeout(deadlineTimer);
            },
          });
        return authority?.requesterOrigin || authority?.runtimePolicySessionKey
          ? authority.runWithRequester(deliver)
          : deliver();
      });
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        throw error;
      }
      defaultRuntime.log(
        `[warn] Subagent announce flow failed during cleanup for run ${runId}: ${String(error)}`,
      );
    } finally {
      clearTimeout(deadlineTimer);
      if (controllerInput && !controllerInput.custody.rpcAdopted) {
        retireSessionControllerInput(controllerInput);
      }
    }
    assertPersistenceCurrent();
    await finalizeAnnounceCleanup(announceOutcome);
  });
  return true;
};
