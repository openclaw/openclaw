import { materializeErrorStack } from "../../../infra/error-graph-internal.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { defaultRuntime } from "../../../runtime.js";
import { retireSessionControllerInput } from "../../../sessions/session-controller.mailbox.js";
import { normalizeDeliveryContext } from "../../../utils/delivery-context.shared.js";
import { isContinuationFoldHoldPersistenceError } from "../../subagent-announce.continuation.accounting.js";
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
import { MIN_ANNOUNCE_RETRY_DELAY_MS } from "./subagent-registry-helpers.js";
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
import {
  finalizeSubagentCleanup,
  hasUnresolvedContinuationElection,
  needsContinuationElectionCheck,
} from "./subagent-registry-lifecycle-finalize-cleanup.js";
import { buildSafeLifecycleErrorMeta } from "./subagent-registry-lifecycle-log.js";
import { commitSubagentLifecycleMutation } from "./subagent-registry-lifecycle-persistence.js";
import { scheduleRequesterSettleWake } from "./subagent-registry-lifecycle-wake.js";
import { getCurrentSubagentRunOwner, subagentRuns } from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  assertSubagentRegistryWriteOutcomeKnown,
} from "./subagent-registry-persistence.js";
import { isSubagentSpawnArmed } from "./subagent-registry-spawn-acceptance.js";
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
    // Descendant settlement is the event that re-evaluates an ancestor's owed wake.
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
      params.suppressAnnounceForSteerRestart(entry) ||
      // F5 (H1): an armed ancestor is not given up or resumed by the walk.
      isSubagentSpawnArmed(entry)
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
    // Restores and unrelated cleanup must not publish a provisional kill.
    // The kill's confirmation re-enters here.
    return false;
  }
  if (entry.spawnAcceptance) {
    // G1 (H1): no delivery while the spawn's acceptance is unconfirmed; the
    // confirmation flush re-enters here, and a rollback suppresses delivery.
    return false;
  }
  const cleanup = entry.cleanup;
  const skipRequesterDelivery = entry.suppressCompletionDelivery === true;
  // The live spawning turn decides between individual review and a yielded batch.
  // Keep private results durable without admitting a competing requester turn.
  if (
    entry.completionTarget === "parent" &&
    isClaimedByLiveRequesterTurn(entry) &&
    !skipRequesterDelivery &&
    entry.delivery?.status !== "delivered"
  ) {
    return false;
  }
  // A terminal delivery failure closes upward delivery, not live descendants.
  // Their completion callback re-enters this same cleanup path without a timer.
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
  const continuationEnabled =
    params.getRuntimeConfig().agents?.defaults?.continuation?.enabled === true;
  if (
    !checkDescendants &&
    alreadyDelivered() &&
    !needsContinuationElectionCheck(entry, continuationEnabled)
  ) {
    runCleanup(() => finalizeDelivered());
    return true;
  }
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
  if (
    (entry.expectsCompletionMessage === false || skipRequesterDelivery) &&
    !needsContinuationElectionCheck(entry, continuationEnabled)
  ) {
    runCleanup(async () => {
      // This driver is detached. Yield once so synchronous successor
      // registration can invalidate it before sessions.delete is submitted.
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
      if (
        checkDescendants &&
        alreadyDelivered() &&
        !needsContinuationElectionCheck(entry, continuationEnabled)
      ) {
        await finalizeDelivered();
        return;
      }
      if (cleanup === "delete" && (await prepareChildSessionEffects())) {
        const currentSession = await loadSessionEntryByKey(
          entry.childSessionKey,
          resolveSubagentChildAgentId(entry),
        );
        if (await prepareChildSessionEffects()) {
          const childAuthority = resolveSubagentChildAuthority(entry, currentSession ?? null);
          if (childAuthority.status !== "verified") {
            // Without both lifecycle identities, key-only deletion could remove
            // a successor that reused this child session after cleanup yielded.
            await suppressChildSessionEffects();
          } else {
            const sessionCleanup = await deleteSubagentSessionForCleanup({
              callGateway: params.callGateway,
              gatewayBinding: { resolveGatewayContext: getGatewayContextResolver(entry) },
              isCurrent: childSessionEffectsAllowed,
              prepareCurrent: prepareChildSessionEffects,
              childSessionKey: entry.childSessionKey,
              childAgentId: childAuthority.childAgentId,
              spawnMode: entry.spawnMode,
              expectedSessionId: childAuthority.sessionIdentity.sessionId,
              expectedLifecycleRevision: childAuthority.sessionIdentity.lifecycleRevision,
              // Fence late yields only after continuation guards settle, at the
              // exact handoff to sessions.delete. This durable boundary prevents a
              // late yield from reviving a run after deletion may already have
              // reached the gateway.
              onBeforeDispatch: async () => {
                await commit((draft) => {
                  draft.deleteCleanupDispatchedAt ??= Date.now();
                });
              },
              onError: (error) =>
                params.warn("sessions.delete failed during subagent cleanup", {
                  error: buildSafeLifecycleErrorMeta(error),
                  runId,
                  childSessionKey: entry.childSessionKey,
                }),
            });
            if (sessionCleanup === "failed") {
              throw new Error("subagent session cleanup did not complete");
            }
            if (sessionCleanup === "changed") {
              await suppressChildSessionEffects();
            }
          }
        }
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
  // Existing cohort ownership blocks competing sends but does not settle this attempt's delivery.
  const requesterTookCompletion = (current: SubagentRunRecord) =>
    hasRequesterTurnYielded(current) ||
    (current.completionTarget === "parent" &&
      current.requesterSettleWake?.requesterYieldBatch === true) ||
    current.requesterSettleWake?.rearmGeneration !== requesterSettleGeneration;
  let latestDeliveryError = getDeliveryLastError(entry);
  let committedDeliveryOwner: SubagentRunRecord | undefined;
  let waitForRequesterDelivery: (() => Promise<void> | undefined) | undefined;
  const finalizeAnnounceCleanup = async (
    announceOutcome: SubagentAnnounceFlowOutcome,
    continuationElectionResolved = false,
    durableBracketDecision = false,
    requesterIdentityUnproven = false,
  ) => {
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
    // Requester-settle can commit delivery while the mirror lookup is pending.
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
    const identityUnproven = requesterIdentityUnproven || announceOutcome === "requester_unproven";
    await finalizeSubagentCleanup(
      context,
      entry,
      identityUnproven ? "keep" : cleanup,
      resolveAnnounceCleanupOutcome(announceOutcome, {
        delivered: shouldCreditPriorDelivery,
        handedOff,
      }),
      cleanupGeneration,
      stateContext,
      {
        continuationElectionResolved,
        durableBracketDecision,
        ...(identityUnproven ? { skipRequesterDelivery: true } : {}),
      },
    );
  };

  const announceParams: Parameters<RunSubagentAnnounceFlow>[0] = {
    ...pendingPayload,
    runTimeoutSeconds: entry.runTimeoutSeconds,
    // Legacy rows predate requesterAgentId; derive the durable owner as upstream does.
    requesterAgentId:
      pendingPayload.requesterAgentId ??
      resolveSubagentRequesterAgentId(params.getRuntimeConfig(), entry),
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
        // Transfer the task before this child becomes delivered and unblocks ancestor cleanup.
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
    // Idle completion has no ambient request scope. Missing entry ownership
    // fails closed instead of widening authority to another live Gateway.
    resolveGatewayContext: getGatewayContextResolver(entry),
  };
  runCleanup(async (releasePreparation) => {
    assertCurrent();
    let continuationElectionResolved = false;
    let durableBracketDecision = false;
    let requesterIdentityUnproven = false;
    let announceOutcome: SubagentAnnounceFlowOutcome = hasUnresolvedContinuationElection(entry)
      ? "election_unresolved"
      : "undelivered";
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
      // Same plain Error as before; the cause names this deadline at the Gateway cancel owner.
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
      // The registry already owns this completion's admitted source. Starting
      // the requester turn inside the announce flow owns its next admission.
      announceOutcome = await subagentRuns.runWithCompletionAuthority(entry, (authority) => {
        const deliver = () =>
          params.runSubagentAnnounceFlow({
            ...announceParams,
            controllerInput,
            childAgentId: entry.childAgentId,
            childSessionIdentity: entry.childSessionIdentity,
            ...(() => {
              if (entry.completion?.usageAbsentAtTerminal) {
                return { childUsageAbsentAtTerminal: true };
              }
              const recordedUsage = entry.completion?.usage ?? entry.collectorCompletion?.usage;
              return recordedUsage
                ? {
                    childUsageTokens: recordedUsage.inputTokens + recordedUsage.outputTokens,
                  }
                : {};
            })(),
            ...(hasUnresolvedContinuationElection(entry)
              ? { hasPendingContinuationElection: true }
              : {}),
            ...(alreadyDelivered() ||
            entry.expectsCompletionMessage === false ||
            skipRequesterDelivery
              ? { suppressRequesterPost: true }
              : {}),
            onContinuationElectionUnresolved: async () => {
              announceOutcome = "election_unresolved";
              await commit((draft) => {
                if (draft.continuationElectionPending === true) {
                  return false;
                }
                draft.continuationElectionPending = true;
                return undefined;
              });
            },
            onContinuationElectionResolved: (info) => {
              continuationElectionResolved = true;
              if (info?.durableBracketDecision) {
                durableBracketDecision = true;
              }
            },
            onRequesterIdentityUnproven: () => {
              requesterIdentityUnproven = true;
            },
            signal: deadline.signal,
            onAccepted: releasePreparation,
            // Delivery expiry bounds admission; the requester owns its execution budget.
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
      if (isContinuationFoldHoldPersistenceError(error)) {
        defaultRuntime.log(
          `[warn] Subagent continuation fold hold persistence failed during cleanup for run ${runId}; leaving cleanup incomplete and retryable: ${String(error)}`,
        );
        await commit(
          (draft) => {
            const deliveryState = ensureDeliveryState(draft);
            if (deliveryState.status !== "in_progress") {
              deliveryState.status = "pending";
            }
            deliveryState.lastAttemptAt = Date.now();
            deliveryState.lastError = String(error);
            draft.cleanupHandled = false;
          },
          () => params.resumedRuns.delete(runtimeKey),
        );
        scheduleResumeSubagentRun(
          context,
          entry,
          MIN_ANNOUNCE_RETRY_DELAY_MS,
          cleanupGeneration,
          stateContext,
        );
        return;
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
    await finalizeAnnounceCleanup(
      announceOutcome,
      continuationElectionResolved,
      durableBracketDecision,
      requesterIdentityUnproven,
    );
  });
  return true;
};
