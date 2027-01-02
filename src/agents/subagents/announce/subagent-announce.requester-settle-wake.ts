import { isDeepStrictEqual } from "node:util";
import { deliverGoalCommandResult } from "../../../auto-reply/reply/goal-continuation.js";
import { getRuntimeConfig } from "../../../config/config.js";
import { runWithMainThreadTaskStep } from "../../../infra/main-thread-stall.js";
import { isOperatorAuthorityUnavailable } from "../../../infra/operator-authority-error.js";
import { getSharedGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { isGatewayRestartDraining } from "../../../process/gateway-work-admission.js";
import { chatRef } from "../../../sessions/chat-ref.js";
import { isUnusedInput, retireUnusedInput } from "../../../sessions/owed.js";
import { markNetworkChildResult } from "../../../sessions/session-controller.child-result.js";
import {
  retireSessionControllerInput,
  type SessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { isCronSessionKey } from "../../../sessions/session-key-utils.js";
import { normalizeDeliveryContext } from "../../../utils/delivery-context.shared.js";
import { isAgentRunRestartAbortReason } from "../../run-termination.js";
import { resolveSubagentRequesterAgentId } from "../../subagent-requester-owner.js";
import {
  getFollowupForCohort,
  withFollowupSuccessor,
} from "../completion/session-followup-completion.js";
import { SubagentCompletionSourceChangedError } from "../completion/subagent-completion-admission.store.js";
import { settleRetiredSubagentControllerInput } from "../registry/subagent-controller-inputs.js";
import {
  hasConsumedRequesterInput,
  resolveRequesterDeliveryOutcome,
} from "../registry/subagent-delivery-state.js";
import { withSubagentProgressDraft } from "../registry/subagent-progress-draft.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { selectConnectedSettledSubagentWave } from "../registry/subagent-registry-queries.js";
import {
  getLatestLiveSubagentRunByChildSessionKey,
  listSubagentRunsForRequester,
} from "../registry/subagent-registry-read.js";
import { readAbandonedRequesterYield } from "../registry/subagent-registry-requester-yield.js";
import type {
  RequesterSettleWakeState,
  SubagentRunRecord,
} from "../registry/subagent-registry.types.js";
import { observeSubagentRequesterDelivery } from "../registry/subagent-requester-delivery.js";
import {
  buildRequesterSettleWakeIdentity,
  hasRequesterCompletionCohort,
  isSubagentObligationRetired,
  resolveCurrentRequesterSettleWakeBatch,
  settledCompletions,
} from "../registry/subagent-requester-settle-identity.js";
import { isClaimedByLiveRequesterTurn } from "../registry/subagent-requester-turn-liveness.js";
import { isSameSubagentRunOwner } from "../registry/subagent-run-generation.js";
import { isRequesterSettleMemberReady } from "../registry/subagent-run-liveness.js";
import { captureRequesterContinuationCaller } from "../requester-cron-authority.js";
import { transferRequesterFinalAttachment } from "../requester-final-attachment.js";
import { getSubagentDepthFromSessionStoreInWorker } from "../spawn/subagent-depth.js";
import { reserveSubagentControllerSource } from "./subagent-announce-controller-source.js";
import {
  isUnstartedSessionReadConflict,
  summarizeDeliveryError,
} from "./subagent-announce-delivery-retry.js";
import {
  deliverSubagentAnnouncement,
  loadRequesterSessionEntry,
} from "./subagent-announce-delivery.js";
import {
  withSubagentRequesterSource,
  captureRequesterSessionEntryCurrent,
  hasUsableSessionEntry,
} from "./subagent-announce-delivery.runtime.js";
import { resolveAnnounceOrigin } from "./subagent-announce-origin.js";
import {
  readChildCompletionFindings,
  selectCurrentRequesterCompletionRows,
} from "./subagent-announce-output.js";
import { createRequesterDescendantReader } from "./subagent-announce.requester-settle-descendants.js";
import { buildRequesterSettleWakeMessage } from "./subagent-announce.requester-settle-message.js";
import { createRequesterSettleReceiptAdmission } from "./subagent-announce.requester-settle-receipt.js";
import {
  readSharedBatchState,
  createRequesterSettleBatchCompletion,
  needsRequesterSettleFindings,
  captureRequesterRunOwner,
  isRequesterSettleDeliveryClosed,
  isRequesterStopped,
  resolveSharedYieldWakes,
  resolveRequesterSettlePolicy,
  waitForRequesterDescendants,
  type RequesterSettleWakeParams,
} from "./subagent-announce.requester-settle-state.js";

const MAX_REQUESTER_WAKE_ATTEMPTS = 3;
const REQUESTER_WAKE_RETRY_DELAY_MS = 1_000;

export async function maybeWakeRequesterAfterAllChildrenSettled(
  params: RequesterSettleWakeParams,
): Promise<boolean> {
  let input: SessionControllerInput | undefined;
  return runWithMainThreadTaskStep("subagents:requester-settle-wake", () =>
    withSubagentRequesterSource(
      params.requesterSessionKey,
      params.settledEntry.requesterAgentId,
      async (isRequesterCurrent): Promise<boolean> => {
        const guardedParams = isRequesterCurrent
          ? {
              ...params,
              isSourceCurrent: () => isRequesterCurrent() && params.isSourceCurrent(),
            }
          : params;
        return maybeWakeRequesterAfterAllChildrenSettledBound({
          ...guardedParams,
          onControllerInput: (reserved) => {
            input = reserved;
          },
        });
      },
      () => input,
    ),
  );
}

async function maybeWakeRequesterAfterAllChildrenSettledBound(
  params: Parameters<typeof maybeWakeRequesterAfterAllChildrenSettled>[0] & {
    onControllerInput: (input: SessionControllerInput) => void;
  },
): ReturnType<typeof maybeWakeRequesterAfterAllChildrenSettled> {
  if (params.signal?.aborted || !params.isSourceCurrent()) {
    return false;
  }
  const requesterSessionKey = params.requesterSessionKey.trim();
  const cfg = getRuntimeConfig();
  const requesterAgentId = resolveSubagentRequesterAgentId(cfg, params.settledEntry);
  const requesterStorePath = params.settledEntry.requesterStorePath ?? null;
  const initialState = params.settledEntry.requesterSettleWake;
  const pauseNotice =
    params.settledEntry.pauseReason === "sessions_yield" ? initialState?.pauseNotice : undefined;
  const pause = pauseNotice !== undefined;
  if (!requesterSessionKey || !initialState) {
    return false;
  }
  const readRequesterRuns = (runIds?: readonly string[]) =>
    listSubagentRunsForRequester(
      requesterSessionKey,
      { requesterAgentId, requesterStorePath },
      runIds,
    );
  const completeBatch = createRequesterSettleBatchCompletion({
    completeBatch: params.completeBatch,
    requesterAgentId,
    requesterSessionKey,
    pause,
  });
  const checkSavedInputs = async (
    runIds: Iterable<string>,
    { agentId, canonicalKey, storePath }: Awaited<ReturnType<typeof loadRequesterSessionEntry>>,
    check: typeof isUnusedInput,
  ) => {
    if (!agentId || !storePath) {
      return false;
    }
    const to = chatRef({ agentId, storePath, sessionKey: canonicalKey });
    let unused = true;
    for (const runId of runIds) {
      unused = (await check({ id: `${runId}:user`, to })) && unused;
    }
    return unused;
  };
  const readSavedInputRunIds = (batch: readonly SubagentRunRecord[]) =>
    new Set(batch.flatMap((entry) => entry.requesterSettleWake?.privateInput?.runId ?? []));
  const settleCoveredBatch = async (
    batch: readonly SubagentRunRecord[],
    requester: Awaited<ReturnType<typeof loadRequesterSessionEntry>>,
  ) => {
    await checkSavedInputs(readSavedInputRunIds(batch), requester, retireUnusedInput);
    await completeBatch(batch, readSharedBatchState(batch), { delivered: true, path: "direct" });
  };
  if (isCronSessionKey(requesterSessionKey)) {
    await completeBatch([params.settledEntry], initialState);
    return false;
  }

  const currentSettledEntry = readRequesterRuns([params.settledEntry.runId]).find(
    (entry) => entry.runId === params.settledEntry.runId,
  );
  const currentState = currentSettledEntry?.requesterSettleWake;
  if (
    !currentSettledEntry ||
    !isSameSubagentRunOwner(currentSettledEntry, params.settledEntry) ||
    !currentState ||
    currentState.rearmGeneration !== initialState.rearmGeneration
  ) {
    return false;
  }
  const frozenBatchRunIds = currentState.batchRunIds;
  const frozen = Boolean(frozenBatchRunIds?.length);
  const currentRearmGeneration = currentState.rearmGeneration;
  const hasCurrentWake = (entry: SubagentRunRecord | undefined): entry is SubagentRunRecord =>
    entry?.requesterSettleWake !== undefined &&
    entry.requesterSettleWake.rearmGeneration === currentRearmGeneration &&
    isDeepStrictEqual(entry.requesterSettleWake.batchRunIds, frozenBatchRunIds);
  let settledBatch: readonly SubagentRunRecord[];
  let pendingMembers: readonly SubagentRunRecord[] = [];
  if (pauseNotice) {
    settledBatch = [currentSettledEntry];
  } else if (frozenBatchRunIds?.length) {
    const cohort = subagentRuns.selectCompletionAuthorityBatch(
      readRequesterRuns(frozenBatchRunIds).filter(hasCurrentWake),
      currentSettledEntry,
    );
    settledBatch = cohort.filter(isRequesterSettleMemberReady);
    pendingMembers = cohort.filter((entry) => !isRequesterSettleMemberReady(entry));
  } else {
    settledBatch = selectConnectedSettledSubagentWave(
      subagentRuns.selectCompletionAuthorityBatch(
        readRequesterRuns().filter(
          (entry) =>
            hasCurrentWake(entry) &&
            isRequesterSettleMemberReady(entry) &&
            !readAbandonedRequesterYield(subagentRuns, entry),
        ),
        currentSettledEntry,
      ),
      currentSettledEntry,
    );
  }
  if (
    settledBatch.length === 0 ||
    settledBatch.some((entry) => isClaimedByLiveRequesterTurn(entry))
  ) {
    return false;
  }
  if (subagentRuns.isCompletionAuthorityRetired(currentSettledEntry)) {
    await completeBatch(settledBatch, currentState, {
      delivered: false,
      path: "none",
      error:
        "Child result delivery lost its Gateway owner. Inspect the saved child results and retry.",
    });
    return false;
  }

  const resolveGatewayContext = getSharedGatewayContextResolver(settledBatch);
  const hadGatewayContext = resolveGatewayContext ? Boolean(resolveGatewayContext()) : false;
  if (resolveGatewayContext && !hadGatewayContext) {
    return false;
  }
  const isGatewayClosed = () => {
    try {
      return hadGatewayContext && !resolveGatewayContext?.();
    } catch {
      return hadGatewayContext;
    }
  };

  const preparation = requesterAgentId
    ? resolveGatewayContext?.()?.agentDatabaseStartup?.waitForAgentPreparation(requesterAgentId, {
        signal: params.signal,
      })
    : undefined;
  if (preparation) {
    await preparation;
  }
  const batchRunIds = settledBatch.map((entry) => entry.runId).toSorted();
  const closedRunIds = (frozenBatchRunIds ?? []).filter(
    (runId) => !batchRunIds.includes(runId) && !readRequesterRuns([runId])[0]?.requesterSettleWake,
  );
  const batchSessionKeys = [...new Set(settledBatch.map((run) => run.childSessionKey))].toSorted();
  const currentCompletionRows = (rows: readonly SubagentRunRecord[]) =>
    selectCurrentRequesterCompletionRows({
      rows,
      requesterSessionKey,
      requesterAgentId,
      frozenBatch: frozen,
      latestForSession: getLatestLiveSubagentRunByChildSessionKey,
    });
  const readCurrentBatch = () =>
    resolveCurrentRequesterSettleWakeBatch({
      observed: settledBatch,
      currentRuns: readRequesterRuns(batchRunIds),
      rearmGeneration: currentRearmGeneration,
      pause,
      isClaimedByLiveRequesterTurn,
    });
  const isBatchCurrent = () => readCurrentBatch() !== undefined;
  const refreshBatch = (): boolean => {
    const current = readCurrentBatch();
    if (!current) {
      return false;
    }
    settledBatch = current;
    return true;
  };
  const selectedState = readSharedBatchState(settledBatch);

  const createDescendantReader = (
    settledEntry: SubagentRunRecord,
    batch: readonly SubagentRunRecord[],
    rootRunIds?: ReadonlySet<string>,
  ) =>
    createRequesterDescendantReader({
      requesterSessionKey,
      requesterAgentId,
      requesterStorePath,
      settledEntry,
      settledBefore: Math.min(...batch.map((entry) => entry.createdAt)),
      rootRunIds,
      signal: params.signal,
      isSourceCurrent: params.isSourceCurrent,
    });
  const readRequesterDescendants = createDescendantReader(
    currentSettledEntry,
    settledBatch,
    frozen ? new Set(batchRunIds) : undefined,
  );
  const initialDescendants = await readRequesterDescendants();
  if (!initialDescendants) {
    return false;
  }
  const waitForDescendants = (facts: NonNullable<typeof initialDescendants>) =>
    !pauseNotice && waitForRequesterDescendants(facts, frozen, params.onDescendantsPending);
  const followup =
    pauseNotice || pendingMembers.length > 0 ? undefined : getFollowupForCohort(settledBatch);
  const readRequesterRun = (
    continuationRunId?: string,
    matchesContinuation?: (entry: SubagentRunRecord, continuationRunId: string) => boolean,
  ) => {
    if (followup) {
      return undefined;
    }
    const latest = getLatestLiveSubagentRunByChildSessionKey(
      requesterSessionKey,
      undefined,
      requesterAgentId,
    );
    if (continuationRunId && latest && matchesContinuation?.(latest, continuationRunId)) {
      return latest;
    }
    return (
      getLatestLiveSubagentRunByChildSessionKey(
        requesterSessionKey,
        (entry) => entry.pauseReason === "sessions_yield",
        requesterAgentId,
      ) ?? latest
    );
  };
  const requesterRun = readRequesterRun();
  const isRequesterRunCurrent = captureRequesterRunOwner(requesterRun);
  let activeContinuationRunId: string | undefined;
  const getRequesterRun = () => readRequesterRun(activeContinuationRunId, isRequesterRunCurrent);
  const isBatchDeliveryClosed = () =>
    isRequesterSettleDeliveryClosed({
      requesterRun,
      currentRequester: getRequesterRun(),
      currentRuns: readRequesterRuns(batchRunIds),
      batch: settledBatch,
      requesterYieldBatch: selectedState.requesterYieldBatch === true,
    });
  if (isBatchDeliveryClosed()) {
    await completeBatch(settledBatch, selectedState);
    return false;
  }
  if (!pauseNotice && settledBatch.every(hasConsumedRequesterInput)) {
    await completeBatch(settledBatch, selectedState, {
      delivered: settledBatch.every((entry) => entry.delivery?.status === "delivered"),
      path: "direct",
    });
    return true;
  }
  const requiredSettled = settledBatch.filter((entry) => entry.expectsCompletionMessage === true);
  const requesterYieldedAfterDelivery =
    selectedState.afterRequesterYield === true ||
    (selectedState.requesterYieldBatch === true && selectedState.rearmGeneration !== undefined);
  const requesterDepth = await getSubagentDepthFromSessionStoreInWorker(requesterSessionKey, {
    cfg,
    agentId: requesterAgentId,
    lineageOnly: true,
  });
  if (
    !pauseNotice &&
    ((requiredSettled.every((entry) => !needsRequesterSettleFindings(entry)) &&
      (requiredSettled.length === 0 ||
        !requesterYieldedAfterDelivery ||
        pendingMembers.length > 0)) ||
      (!requesterYieldedAfterDelivery &&
        !hasRequesterCompletionCohort(currentSettledEntry) &&
        requesterDepth >= 1))
  ) {
    await completeBatch(settledBatch, selectedState);
    return false;
  }
  if (waitForDescendants(initialDescendants)) {
    return false;
  }

  const requesterCurrent = await captureRequesterSessionEntryCurrent(
    requesterSessionKey,
    requesterAgentId,
  );
  let controllerInput: SessionControllerInput | undefined;
  try {
    const requester = await loadRequesterSessionEntry(requesterSessionKey, requesterAgentId);
    const requesterEntry = requester.entry;
    if (!hasUsableSessionEntry(requesterEntry)) {
      return false;
    }
    if (
      params.isRecovering &&
      settledBatch.some(params.isRecovering) &&
      isRequesterStopped(requester)
    ) {
      if (params.isSourceCurrent() && isBatchCurrent()) {
        await completeBatch(settledBatch, selectedState);
      }
      return false;
    }

    const completionRows = currentCompletionRows(settledBatch);
    if (completionRows.length === 0) {
      await completeBatch(settledBatch, selectedState);
      return false;
    }
    const { privateRows, parentOnly, requesterBinding, admissionMarker, ...policy } =
      resolveRequesterSettlePolicy(completionRows, requesterYieldedAfterDelivery, selectedState);
    const requireVisibleReply = policy.requireVisibleReply && pendingMembers.length === 0;
    const preparedFindings = pauseNotice
      ? { text: pauseNotice.acknowledgment, turnTainted: undefined, isCurrent: () => true }
      : await readChildCompletionFindings(completionRows.filter(needsRequesterSettleFindings));
    const currentDescendants = await readRequesterDescendants();
    if (
      !currentDescendants ||
      !params.isSourceCurrent() ||
      !refreshBatch() ||
      waitForDescendants(currentDescendants)
    ) {
      return false;
    }
    let state: RequesterSettleWakeState = {
      ...readSharedBatchState(settledBatch),
      ...admissionMarker,
    };
    const buildIdentity = (retainedWake: RequesterSettleWakeState) =>
      buildRequesterSettleWakeIdentity({
        requesterSessionKey,
        requesterAgentId,
        batchRunIds,
        rearmGeneration: selectedState.rearmGeneration,
        pause,
        retainedWake,
        hasPrivateCompletion: privateRows.length > 0,
      });
    let identity = buildIdentity(state);
    let coveredBatches: SubagentRunRecord[][] = [];
    if (!pauseNotice && !followup && requesterRun?.pauseReason !== "sessions_yield") {
      const covered = await resolveSharedYieldWakes({
        batch: settledBatch,
        requester,
        readRequesterRuns: () => currentCompletionRows(readRequesterRuns()),
        hasSettledDescendants: async ({ entries, newest }) => {
          const roots = new Set(entries.map((entry) => entry.runId));
          const facts = await createDescendantReader(newest, entries, roots)();
          return facts !== undefined && !waitForRequesterDescendants(facts, true);
        },
        hasUnusedInput: ({ entries }) =>
          checkSavedInputs(readSavedInputRunIds(entries), requester, isUnusedInput),
        wakeRunIds: [identity.runId, identity.retainedRunId],
      });
      if (!covered || !params.isSourceCurrent() || !refreshBatch()) {
        return false;
      }
      const savedRunId = state.privateInput?.runId;
      if (covered.length === 0 || !savedRunId) {
        coveredBatches = covered;
      } else {
        if (!parentOnly && (await checkSavedInputs([savedRunId], requester, retireUnusedInput))) {
          state = {
            ...state,
            status: "pending",
            nextAttemptAt: Date.now(),
            privateInput: undefined,
          };
          identity = buildIdentity(state);
          coveredBatches = covered;
        }
        if (!params.isSourceCurrent() || !refreshBatch()) {
          return false;
        }
      }
    }
    const { batchKey, runId: directIdempotencyKey } = identity;
    activeContinuationRunId = directIdempotencyKey;
    const sourceReceiptAdmission = createRequesterSettleReceiptAdmission({
      requester,
      readCurrent: requesterCurrent.readCurrent,
    });
    let dispatchAccepted = false;
    const isRequesterCurrent = () => {
      if (!sourceReceiptAdmission.isRequesterCurrent()) {
        return false;
      }
      if (dispatchAccepted) {
        return true;
      }
      if (followup) {
        try {
          followup.assertCurrent();
          return true;
        } catch (error) {
          if (isOperatorAuthorityUnavailable(error)) {
            throw error;
          }
          return false;
        }
      }
      return isRequesterRunCurrent(getRequesterRun(), directIdempotencyKey);
    };
    const areCompletionRowsCurrent = () => {
      const currentRows = currentCompletionRows(readCurrentBatch() ?? []);
      return completionRows.every((observed) =>
        currentRows.some((row) => isSameSubagentRunOwner(row, observed)),
      );
    };
    const isSourceSessionEffectsAllowed = () =>
      !params.signal?.aborted &&
      params.isSourceCurrent() &&
      preparedFindings.isCurrent() &&
      !isGatewayClosed() &&
      areCompletionRowsCurrent() &&
      isRequesterCurrent() &&
      !isBatchDeliveryClosed();
    const continuationCaller = captureRequesterContinuationCaller({
      requesterSessionKey,
      requesterSessionId: requesterEntry.sessionId,
      requesterAgentId,
      batch: settledBatch,
      rearmGeneration:
        state.requesterYieldBatch && pendingMembers.length === 0
          ? state.rearmGeneration
          : undefined,
      runId: directIdempotencyKey,
      isCurrent: isSourceSessionEffectsAllowed,
      deliveryRoute: normalizeDeliveryContext(params.requesterOrigin),
    });
    const wakeRows = [...completionRows, ...coveredBatches.flat()];
    const wakeRunIds = [
      ...new Set(wakeRows.flatMap((entry) => entry.requesterSettleWake?.batchRunIds ?? [])),
    ];
    const wakeMembers = readRequesterRuns(wakeRunIds);
    const readEarlier =
      pendingMembers.length > 0 || wakeRows.some(needsRequesterSettleFindings)
        ? []
        : currentCompletionRows(wakeMembers).filter(
            (entry) =>
              entry.requesterSettleWake === undefined &&
              entry.expectsCompletionMessage === true &&
              entry.completionTarget === currentSettledEntry.completionTarget &&
              !needsRequesterSettleFindings(entry) &&
              !isSubagentObligationRetired(entry),
          );
    const requesterSessionOrigin = continuationCaller.deliveryRoute;
    const directOrigin = resolveAnnounceOrigin(requesterEntry, requesterSessionOrigin);
    const liveMessage = buildRequesterSettleWakeMessage({
      findings: preparedFindings.text,
      requireVisibleReply,
      parentOnly,
      yieldedFinalDeliverable: admissionMarker.yieldedFinalDeliverable,
      descendantsUnsettled: !pauseNotice && currentDescendants.unsettled,
      children: [...wakeRows, ...readEarlier],
      hasRemovedChildren: wakeMembers.length < wakeRunIds.length,
      pendingMembers,
      requesterIsSubagent: requesterDepth >= 1,
      completionChannel: directOrigin?.channel,
      requesterOrigin: directOrigin,
    });
    const wakeMessage =
      state.privateInput?.runId === directIdempotencyKey ? state.privateInput.message : liveMessage;
    const dispatchState = {
      ...state,
      privateInput: {
        runId: directIdempotencyKey,
        message: wakeMessage,
        ...(!parentOnly ? { privateOnly: false as const } : {}),
      },
    };
    const reservedInput = await reserveSubagentControllerSource(
      settledBatch[0]!,
      batchKey,
      directIdempotencyKey,
      continuationCaller,
      { requester, signal: params.signal },
    );
    if (!reservedInput) {
      return false;
    }
    if (preparedFindings.turnTainted && wakeMessage === liveMessage) {
      markNetworkChildResult(reservedInput);
    }
    if (reservedInput.custody.rpcAdopted) {
      return false;
    }
    controllerInput = reservedInput;
    params.onControllerInput(reservedInput);
    const retireUnadoptedInput = () => {
      if (!reservedInput.custody.rpcAdopted) {
        retireSessionControllerInput(reservedInput);
      }
    };
    const settleRevokedBatch = async (): Promise<boolean> => {
      if (
        reservedInput.abortSignal.aborted &&
        !reservedInput.custody.rpcAdopted &&
        !dispatchAccepted &&
        params.isSourceCurrent() &&
        isBatchCurrent() &&
        !isBatchDeliveryClosed() &&
        isRequesterCurrent() &&
        !isGatewayClosed()
      ) {
        await params.transitionBatch(settledBatch, state, refreshBatch);
        return true;
      }
      if (
        params.signal?.aborted ||
        isAgentRunRestartAbortReason(reservedInput.abortSignal.reason) ||
        isGatewayClosed() ||
        !isBatchCurrent()
      ) {
        return true;
      }
      const deliveryClosed = isBatchDeliveryClosed();
      if (!deliveryClosed && isRequesterCurrent()) {
        return false;
      }
      if (!deliveryClosed && sourceReceiptAdmission.isRequesterCurrent()) {
        await params.transitionBatch(settledBatch, state, refreshBatch);
        return true;
      }
      await completeBatch(settledBatch, state);
      return true;
    };
    if (
      isSourceSessionEffectsAllowed() &&
      !pauseNotice &&
      requesterAgentId &&
      state.requesterYieldBatch &&
      state.rearmGeneration !== undefined
    ) {
      transferRequesterFinalAttachment({
        requesterAgentId,
        requesterSessionKey,
        requesterSessionId: requesterEntry.sessionId,
        batchRunIds,
        rearmGeneration: state.rearmGeneration,
        requesterTurnRunId: directIdempotencyKey,
      });
    }
    const dispatchedBatchRunIds = pauseNotice
      ? dispatchState.batchRunIds
      : batchRunIds.concat(closedRunIds).toSorted();
    let dispatchPrepared = false;
    let deliveryError: unknown;
    const attemptCount =
      state.status === "dispatching" ? state.attemptCount : Math.max(1, state.attemptCount + 1);
    let delivery: Awaited<ReturnType<typeof deliverSubagentAnnouncement>>;
    const waitForRequesterDelivery =
      !pauseNotice && params.recordRequesterDelivery
        ? observeSubagentRequesterDelivery(reservedInput, (fact) =>
            params.recordRequesterDelivery!(settledBatch, fact, refreshBatch),
          )
        : undefined;
    const acceptDispatch = () => {
      dispatchAccepted = true;
      params.onAccepted?.();
    };
    try {
      const requesterDelivery = pauseNotice
        ? undefined
        : {
            state: "waiting" as const,
            runId: directIdempotencyKey,
            at: Date.now(),
            blockingRunId: reservedInput.mailbox.claim?.inputs.find(
              (source) => source !== reservedInput,
            )?.protocolRunId,
          };
      const dispatch = () => {
        const deliver = (requesterCwd?: string) =>
          deliverSubagentAnnouncement({
            requesterSessionKey,
            requesterAgentId,
            ...(requesterCwd ? { requesterCwd } : {}),
            triggerMessage: wakeMessage,
            subagentCompletions: pauseNotice ? undefined : settledCompletions(completionRows),
            requesterSessionOrigin,
            directOrigin,
            sourceSessionKey: batchSessionKeys[0],
            settleWakeSourceSessionKeys: batchSessionKeys,
            sourceTool: "subagent_settle",
            targetRequesterSessionKey: requesterSessionKey,
            requesterIsSubagent: requesterDepth >= 1,
            expectsCompletionMessage: false,
            ...requesterBinding,
            ...(!pauseNotice && requireVisibleReply ? { requireVisibleReply } : {}),
            directIdempotencyKey,
            signal: params.signal,
            resolveGatewayContext,
            isSourceSessionEffectsAllowed,
            sourceReceiptAdmission,
            controllerInput: reservedInput,
            onAccepted: acceptDispatch,
            onExecutionStarted: acceptDispatch,
            onDeliveryError: (error) => {
              deliveryError = error;
            },
            onBeforeDispatch: async () => {
              await params.transitionBatch(
                settledBatch,
                {
                  ...dispatchState,
                  batchRunIds: dispatchedBatchRunIds,
                  status: "dispatching",
                  attemptCount,
                  nextAttemptAt: undefined,
                  lastError: undefined,
                },
                refreshBatch,
                requesterDelivery,
              );
              dispatchPrepared = true;
            },
          });
        if (!isSourceSessionEffectsAllowed()) {
          throw new SubagentCompletionSourceChangedError(
            "Requester completion source changed before continuation admission.",
          );
        }
        return subagentRuns.runWithCompletionBatchAuthority(
          settledBatch,
          (authority, requesterCwd) =>
            authority?.requesterOrigin || authority?.runtimePolicySessionKey
              ? authority.runWithRequester(() => deliver(requesterCwd))
              : deliver(requesterCwd),
        );
      };
      try {
        delivery = await deliverGoalCommandResult(
          { sessionKey: requesterSessionKey, runId: directIdempotencyKey, input: reservedInput },
          () =>
            withSubagentProgressDraft(settledBatch, directIdempotencyKey, () =>
              followup
                ? withFollowupSuccessor(
                    followup.successor(settledBatch, directIdempotencyKey, () => {
                      if (!isSourceSessionEffectsAllowed()) {
                        throw new Error("Followup completion cohort changed.");
                      }
                    }),
                    dispatch,
                  )
                : dispatch(),
            ),
        );
      } finally {
        await waitForRequesterDelivery?.();
      }
    } catch (error) {
      retireUnadoptedInput();
      if (!dispatchPrepared) {
        throw error;
      }
      if (await settleRevokedBatch()) {
        return false;
      }
      delivery = { delivered: false, path: "none", error: summarizeDeliveryError(error) };
    }
    if (delivery.path !== "queued") {
      retireUnadoptedInput();
    }
    const currentBatch = readCurrentBatch() ?? settledBatch;
    const settledDelivery = resolveRequesterDeliveryOutcome(currentBatch, delivery);
    if (
      !settledDelivery.delivered &&
      (delivery.reason === "gateway_restarting" ||
        // Shutdown can reject a prepared dispatch without labeling it as a restart.
        // Leave it pending so recovery does not replay a result already added to history.
        isGatewayRestartDraining() ||
        (await settleRevokedBatch()) ||
        delivery.path === "queued")
    ) {
      return false;
    }
    if (
      !settledDelivery.delivered &&
      !parentOnly &&
      !followup &&
      attemptCount < MAX_REQUESTER_WAKE_ATTEMPTS &&
      isUnstartedSessionReadConflict(deliveryError) &&
      (await checkSavedInputs([directIdempotencyKey], requester, retireUnusedInput))
    ) {
      const nextAttemptAt = Date.now() + REQUESTER_WAKE_RETRY_DELAY_MS;
      await params.transitionBatch(
        settledBatch,
        {
          ...state,
          batchRunIds: dispatchedBatchRunIds,
          status: "pending",
          attemptCount,
          nextAttemptAt,
          privateInput: undefined,
          lastError: delivery.error,
        },
        refreshBatch,
      );
      params.onRetryPending?.(nextAttemptAt);
      return false;
    }
    try {
      if (delivery.delivered) {
        for (const batch of coveredBatches) {
          await settleCoveredBatch(batch, requester);
        }
      }
    } finally {
      await completeBatch(
        settledBatch,
        state,
        delivery,
        requesterEntry.sessionId,
        directIdempotencyKey,
      );
    }
    return settledDelivery.delivered;
  } finally {
    if (controllerInput) {
      settleRetiredSubagentControllerInput(controllerInput);
    }
    if (controllerInput?.custody.rpcAdopted) {
      void controllerInput.settlement.promise.then(
        requesterCurrent.release,
        requesterCurrent.release,
      );
    } else {
      requesterCurrent.release();
    }
  }
}
