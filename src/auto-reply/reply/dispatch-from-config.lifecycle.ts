import crypto from "node:crypto";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import {
  combineAgentRunTerminalOutcomes,
  type AgentRunTerminalOutcome,
} from "../../channels/turn/agent-run-terminal-outcome.js";
import {
  isSessionWorkStartInvalidatedError,
  SessionWorkStartChangedError,
} from "../../config/sessions/lifecycle.js";
import { isRecoverableTerminalSessionStatus } from "../../config/sessions/terminal-status.js";
import { matchesSessionTranscriptRef } from "../../config/sessions/transcript-store-identity.js";
import { logVerbose } from "../../globals.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import {
  setExecRequestOwnersUnansweredUserReply,
  type ExecRequestOwner,
} from "../../infra/exec-request-context.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withSessionControllerSource } from "../../sessions/session-controller.context.js";
import {
  type ReplyOperation,
  waitForReplyBarrierSettlement,
  getSessionControllerOperation,
} from "../../sessions/session-controller.js";
import type { SessionEffectRef } from "../../sessions/session-controller.lifecycle.js";
import { deferSessionControllerClaimBeforeExecution } from "../../sessions/session-controller.mailbox-claim.js";
import {
  claimSessionControllerTask,
  releaseSessionControllerClaim,
  tryClaimSessionControllerTask,
  trackSessionControllerSourceWork,
} from "../../sessions/session-controller.mailbox.js";
import { waitForReplyOperationSourceRelease } from "../../sessions/session-controller.settlement.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { observeAgentRunStart } from "../agent-run-start.js";
import {
  isNativeCommandTurn,
  isExplicitFollowupCommandTurn,
  resolveCommandTurnTargetSessionKey,
} from "../command-turn-context.js";
import {
  isExplicitCommandTurnContext,
  resolveDetectedCommandTurnContext,
} from "../command-turn-detection.js";
import { isActiveRunSafeCommandTurn } from "../commands-registry.js";
import { waitForReplyDispatcherSettlement } from "../dispatch-dispatcher.js";
import {
  clearMailboxChannelInput,
  stageMailboxChannelInput,
  readMailboxChannelInput,
} from "./channel-queued-input.js";
import {
  createAbortAwareDispatcher,
  DispatchReplyOperationAbortedError,
  isDispatchReplyOperationAbortedError,
} from "./dispatch-from-config.abort.js";
import { deferLifecycleBlockedDispatchClaim } from "./dispatch-from-config.claim-retry.js";
import {
  resolveDispatchResetAdmission,
  shouldLetSlackRoutedThreadBypassBusyReplyOperation,
} from "./dispatch-from-config.context.js";
import { createReplyTurnLedger } from "./dispatch-from-config.turn-ledger.js";
import type {
  DispatchFromConfigParams,
  DispatchReplyOperationCoordinatorParams,
} from "./dispatch-from-config.types.js";
import { restoreArchivedDispatchSession } from "./dispatch-session-archive.js";
import { DispatchSessionRefreshRequiredError } from "./dispatch-session-refresh-error.js";
import { isExplicitSteerCommandTurn } from "./explicit-steer-routing.js";
import type { ReplyDispatchDeliveryOutcome } from "./reply-dispatch-outcome.types.js";
import { waitForReplyDispatcherIdle } from "./reply-dispatcher.js";
import { resolveReplyOperationRunState } from "./reply-operation-run-state.js";
import { readReplySourceInput } from "./reply-source-binding.js";
import { createReplyTurnAdmissionWaiter } from "./reply-turn-admission-wait.js";
import { admitReplyTurn, runWithReplyOperationLifecycleAdmission } from "./reply-turn-admission.js";
import { resolveReplyTurnKind } from "./reply-turn-kind.js";
import { isUnauthorizedTextSlashCommand } from "./source-reply-delivery-mode.js";

type DispatchReplyOperationAcquisition =
  | { status: "ready" }
  | { status: "busy" }
  | { status: "aborted" };

export function createDispatchReplyOperationCoordinator(
  params: DispatchReplyOperationCoordinatorParams,
) {
  let dispatchReplyOperation: ReplyOperation | undefined;
  let admittedExpectedSessionId: string | undefined;
  let admittedDatabaseIncarnation: string | undefined;
  let dispatchAbortOperation: ReplyOperation | undefined;
  let preDispatchAbortOperation: ReplyOperation | undefined;
  let preDispatchLifecycleAdmission: SessionEffectRef | undefined;
  let removePreDispatchLifecycleAbortListener: (() => void) | undefined;
  let preDispatchLifecycleAbortController: AbortController | undefined;
  let dispatchLifecycleAbortController: AbortController | undefined;
  let preDispatchLifecycleInterrupted = false;
  let dispatchResetTriggered = false;
  const dispatchLifecycleWork = {
    owner: new Set<Promise<void>>(),
    delivery: new Set<Promise<void>>(),
  };

  const trackDispatchLifecycleWork = (
    work: Promise<unknown>,
    phase: "owner" | "delivery" = "owner",
  ) => {
    const input = readReplySourceInput(params.replyOptions);
    if (input && (phase === "owner" || !input.claim?.operation)) {
      trackSessionControllerSourceWork(
        input,
        work.catch((error: unknown) => {
          if (
            !(error instanceof DispatchSessionRefreshRequiredError) &&
            (!input.abortSignal.aborted || error !== input.abortSignal.reason)
          ) {
            throw error;
          }
        }),
      );
    }
    const pending = dispatchLifecycleWork[phase];
    const settled = work.then(
      () => {},
      () => {},
    );
    pending.add(settled);
    void settled.then(() => {
      pending.delete(settled);
    });
  };

  const waitForDispatchDelivery = async (): Promise<void> => {
    await Promise.allSettled(Array.from(dispatchLifecycleWork.delivery));
    await waitForReplyDispatcherIdle(params.dispatcher);
  };
  const waitForDispatchSettlement = async (): Promise<void> => {
    await Promise.allSettled(Array.from(dispatchLifecycleWork.delivery));
    await waitForReplyDispatcherSettlement(params.dispatcher);
  };

  const releasePreDispatchLifecycleAdmission = async (
    afterWorkBarrier?: () => PromiseLike<unknown>,
  ): Promise<void> => {
    removePreDispatchLifecycleAbortListener?.();
    removePreDispatchLifecycleAbortListener = undefined;
    const admission = preDispatchLifecycleAdmission;
    const preDispatchAbortController = preDispatchLifecycleAbortController;
    const dispatchAbortController = dispatchLifecycleAbortController;
    preDispatchLifecycleAdmission = undefined;
    if (!admission) {
      return;
    }
    const pendingWork = [...dispatchLifecycleWork.owner, ...dispatchLifecycleWork.delivery];
    const clearAbortControllers = () => {
      if (preDispatchLifecycleAbortController === preDispatchAbortController) {
        preDispatchLifecycleAbortController = undefined;
      }
      if (dispatchLifecycleAbortController === dispatchAbortController) {
        dispatchLifecycleAbortController = undefined;
      }
    };
    try {
      if (afterWorkBarrier || pendingWork.length > 0) {
        await Promise.allSettled(pendingWork);
      }
      if (afterWorkBarrier) {
        await waitForReplyBarrierSettlement(
          afterWorkBarrier(),
          params.dispatcher.resolveFollowupAdmissionBarrierTimeoutPolicy?.(),
        );
      }
    } finally {
      clearAbortControllers();
      admission.release();
    }
  };

  const armPreDispatchLifecycleAbortRelease = () => {
    const abortSignal =
      params.replyOptions?.turnAdoptionLifecycle?.abortSignal ?? params.replyOptions?.abortSignal;
    if (!abortSignal || !preDispatchLifecycleAdmission) {
      return;
    }
    removePreDispatchLifecycleAbortListener?.();
    const onAbort = () => {
      void releasePreDispatchLifecycleAdmission(() =>
        waitForReplyDispatcherSettlement(params.dispatcher),
      );
    };
    abortSignal.addEventListener("abort", onAbort, { once: true });
    removePreDispatchLifecycleAbortListener = () =>
      abortSignal.removeEventListener("abort", onAbort);
    if (abortSignal.aborted) {
      onAbort();
    }
  };

  const runWithDispatchLifecycleAdmission = async <T>(run: () => Promise<T>): Promise<T> => {
    if (dispatchReplyOperation) {
      return await runWithReplyOperationLifecycleAdmission(dispatchReplyOperation, run);
    }
    const input = readReplySourceInput(params.replyOptions);
    const runAsSource = input ? () => withSessionControllerSource(input, run) : run;
    const work = preDispatchLifecycleAdmission
      ? preDispatchLifecycleAdmission.run(runAsSource)
      : Promise.resolve().then(runAsSource);
    if (input) {
      trackSessionControllerSourceWork(
        input,
        work.catch((error: unknown) => {
          if (!isDispatchReplyOperationAbortedError(error)) {
            throw error;
          }
        }),
      );
    }
    return await work;
  };

  const ensureDispatchReplyOperation = async (
    phase: "pre_dispatch" | "command_resolution" | "dispatch",
    hasPluginOwnedBinding = false,
  ): Promise<DispatchReplyOperationAcquisition> => {
    const input = readReplySourceInput(params.replyOptions);
    const assertRequestCurrent = () => {
      input?.sourceAdapter?.authority?.assertCurrent?.();
      params.replyOptions?.internalEventExecution?.assertCurrent?.();
    };
    const commandTurn = resolveDetectedCommandTurnContext(params.ctx, params.cfg);
    const activeRunSafe = isActiveRunSafeCommandTurn({
      commandTurn,
      cfg: params.cfg,
      provider: params.ctx.Provider ?? params.ctx.Surface,
    });
    if (
      isNativeCommandTurn(commandTurn) ||
      activeRunSafe ||
      (resolveCommandTurnTargetSessionKey(params.ctx) &&
        resolveCommandTurnTargetSessionKey(params.ctx) !== params.dispatchOperationSessionKey)
    ) {
      assertRequestCurrent();
      if (
        getPreDispatchAbortSignal()?.aborted ||
        (phase !== "dispatch" && input?.retirementRequested)
      ) {
        return { status: "aborted" };
      }
      return { status: "ready" };
    }
    if (phase === "pre_dispatch") {
      params.operationSessionStoreEntry.entry = await restoreArchivedDispatchSession({
        assertCurrent: () => getPreDispatchAbortSignal()?.throwIfAborted(),
        ctx: params.ctx,
        entry: params.operationSessionStoreEntry.entry,
        hasPluginOwnedBinding,
        placementContext: params.sessionWorkerPlacementContext,
        sessionKey: params.dispatchOperationSessionKey,
        storePath: params.operationSessionStoreEntry.storePath,
      });
      ({ resetTriggered: dispatchResetTriggered } = await resolveDispatchResetAdmission({
        agentId: params.agentId,
        cfg: params.cfg,
        ctx: params.ctx,
        entry: params.operationSessionStoreEntry.entry,
        hasPluginOwnedBinding,
        sessionKey: params.dispatchOperationSessionKey,
      }));
    }
    if (phase !== "pre_dispatch" && preDispatchLifecycleInterrupted) {
      return { status: dispatchReplyOperation ? "aborted" : "busy" };
    }
    if (dispatchReplyOperation) {
      return { status: "ready" };
    }
    if (dispatchAbortOperation && !dispatchAbortOperation.result) {
      return { status: "busy" };
    }
    if (
      phase !== "pre_dispatch" &&
      preDispatchAbortOperation?.result &&
      preDispatchAbortOperation.result.kind !== "completed" &&
      params.allowActiveQueueResolution !== true
    ) {
      dispatchAbortOperation = preDispatchAbortOperation;
      return { status: "busy" };
    }
    const dispatchOperationSessionKey = params.dispatchOperationSessionKey;
    if (!dispatchOperationSessionKey) {
      return { status: "ready" };
    }
    const operationSessionId =
      dispatchAbortOperation?.sessionId ??
      params.operationSessionStoreEntry.entry?.sessionId ??
      crypto.randomUUID();
    const replyTurnKind = resolveReplyTurnKind(params.replyOptions);
    const activeReplyOperation = input
      ? input.mailbox.owner.active
      : getSessionControllerOperation(
          dispatchOperationSessionKey,
          params.operationSessionStoreEntry.storePath
            ? captureSessionTarget({
                storeScope: params.operationSessionStoreEntry.storePath,
                sessionKey: dispatchOperationSessionKey,
                agentId: params.agentId,
                incarnation: params.operationSessionStoreEntry.entry?.sessionId,
              })
            : undefined,
        );
    const explicitQueueCommandTurn =
      isExplicitSteerCommandTurn(params.ctx) || isExplicitFollowupCommandTurn(params.ctx);
    const commandRequiresTurn =
      (isExplicitCommandTurnContext(params.ctx, params.cfg) ||
        isUnauthorizedTextSlashCommand(params.ctx)) &&
      !activeRunSafe &&
      !explicitQueueCommandTurn;
    const queueEligible =
      replyTurnKind === "visible" || params.replyOptions?.internalEventExecution !== undefined;
    const allowQueuePreparation =
      queueEligible &&
      !commandRequiresTurn &&
      (explicitQueueCommandTurn ||
        params.replyOptions?.turnAdoptionLifecycle !== undefined ||
        params.allowActiveQueueResolution === true);
    const allowActiveResolution =
      queueEligible && (phase === "pre_dispatch" || phase === "command_resolution");
    const allowGatewayQueueResolution =
      phase !== "pre_dispatch" && allowQueuePreparation && activeReplyOperation !== undefined;
    if (allowGatewayQueueResolution) {
      return { status: "ready" };
    }
    if (phase !== "pre_dispatch") {
      await releasePreDispatchLifecycleAdmission(() =>
        waitForReplyDispatcherIdle(params.dispatcher),
      );
      if (preDispatchLifecycleInterrupted) {
        return { status: dispatchReplyOperation ? "aborted" : "busy" };
      }
    }
    const allowSlackRoutedThreadBypass =
      phase !== "pre_dispatch" &&
      shouldLetSlackRoutedThreadBypassBusyReplyOperation({
        activeOperation: activeReplyOperation,
        ctx: params.ctx,
        routeThreadId: params.routeThreadId,
      });
    const lifecycleOnlyAbortController =
      allowActiveResolution || allowSlackRoutedThreadBypass ? new AbortController() : undefined;
    const onLifecycleInterrupt = () => {
      preDispatchLifecycleInterrupted = true;
      lifecycleOnlyAbortController?.abort();
    };
    if (input && (input.custody.enqueued || input.phase === "consumed" || input.injection)) {
      return { status: "ready" };
    }
    const stageWaitingChannel = () =>
      input &&
      phase === "dispatch" &&
      !dispatchResetTriggered &&
      !commandRequiresTurn &&
      !explicitQueueCommandTurn
        ? stageMailboxChannelInput(params, input, assertRequestCurrent)
        : true;
    let mailboxClaim = input ? tryClaimSessionControllerTask(input, replyTurnKind) : undefined;
    if (input && phase === "dispatch" && allowQueuePreparation) {
      while (!mailboxClaim) {
        if (input.abortSignal.aborted || input.retirementRequested) {
          return { status: "aborted" };
        }
        const active = input.mailbox.owner.active;
        if (active) {
          return { status: "ready" };
        }
        const predecessors = input.mailbox.entries.filter(
          (entry) =>
            entry.sequence < input.sequence &&
            entry.phase !== "replying" &&
            entry.phase !== "consumed" &&
            !entry.retirementRequested,
        );
        if (!predecessors.length) {
          break;
        }
        if (!(await stageWaitingChannel())) {
          return { status: "aborted" };
        }
        const resumed = await createReplyTurnAdmissionWaiter(input.mailbox.owner, {
          sessionKey: dispatchOperationSessionKey,
          runId: params.replyOptions?.runId,
          upstreamAbortSignal: input.abortSignal,
        }).inputs(undefined, predecessors);
        if (!resumed) {
          return { status: "aborted" };
        }
        mailboxClaim = tryClaimSessionControllerTask(input, replyTurnKind);
      }
    }
    if (input && !mailboxClaim) {
      if (input.abortSignal.aborted || input.retirementRequested) {
        return { status: "aborted" };
      }
      const predecessor = input.mailbox.owner.active;
      if (
        predecessor &&
        isRecoverableTerminalSessionStatus(params.operationSessionStoreEntry.entry?.status)
      ) {
        await predecessor.watchdog.tick();
        mailboxClaim = tryClaimSessionControllerTask(input, replyTurnKind);
      }
      if (!mailboxClaim && (allowActiveResolution || allowSlackRoutedThreadBypass)) {
        return { status: "ready" };
      }
      if (!mailboxClaim) {
        const recorder = params.replyOptions?.userTurnTranscriptRecorder;
        if (recorder && !recorder.getPendingInputMessage?.() && !recorder.hasPersisted()) {
          await recorder.stageApproved?.({
            runId: params.replyOptions?.runId ?? input.instance.id,
            assertCurrent: assertRequestCurrent,
          });
        } else if (
          (!recorder || readMailboxChannelInput(input)?.recorder === recorder) &&
          !(await stageWaitingChannel())
        ) {
          return { status: "aborted" };
        }
        const selected = claimSessionControllerTask(input, () => {}, replyTurnKind);
        try {
          using _ = observeDiagnosticsTimelinePhases("reply.admission.mailbox_wait");
          mailboxClaim = await selected;
        } catch (error) {
          if (input.abortSignal.aborted) {
            return { status: "aborted" };
          }
          throw error;
        }
      }
    }
    let admission: Awaited<ReturnType<typeof admitReplyTurn>>;
    try {
      admission = await admitReplyTurn({
        mailboxClaim,
        operatorAuthority: params.replyOptions?.operatorAuthority,
        runId: params.replyOptions?.runId,
        onDatabaseRegistration: params.replyOptions?.onDatabaseRegistration,
        assertRequestCurrent,
        providerReviewAcknowledgment: params.replyOptions?.providerReviewAcknowledgment,
        agentId: params.agentId,
        sessionKey: dispatchOperationSessionKey,
        resolveGatewayContext:
          readChannelContextGatewayContextResolver(params.ctx) ??
          getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
        sessionId: operationSessionId,
        expectedSessionId:
          params.replyOptions?.expectedExistingSessionId ??
          params.resolveOperationExpectedSessionId(),
        expectedActiveOperations: [
          params.replyOptions?.expectedActiveReplyOperation,
          params.initialDispatchReplyOperation,
        ].filter((operation): operation is ReplyOperation => operation !== undefined),
        storePath: params.operationSessionStoreEntry.storePath,
        expectedDatabaseIncarnation: admittedDatabaseIncarnation,
        kind: replyTurnKind,
        resetTriggered: dispatchResetTriggered,
        routeThreadId: params.routeThreadId,
        originatingLeafEntryId: params.replyOptions?.turnAdoptionLifecycle?.originatingLeafEntryId,
        upstreamAbortSignal: input?.abortSignal ?? params.replyOptions?.abortSignal,
        waitForActive: !allowActiveResolution && !allowSlackRoutedThreadBypass,
        retainLifecycleAdmissionOnActive: allowActiveResolution || allowSlackRoutedThreadBypass,
        onLifecycleInterrupt,
      });
      if (mailboxClaim) {
        const claim = mailboxClaim;
        if (admission.status === "owned") {
          const releaseClaim = () => releaseSessionControllerClaim(claim);
          void waitForReplyOperationSourceRelease(admission.operation).then(releaseClaim);
        } else {
          releaseSessionControllerClaim(claim);
        }
      }
    } catch (error) {
      const deferred = await deferLifecycleBlockedDispatchClaim(error, mailboxClaim);
      if (deferred) {
        if (input?.abortSignal.aborted || input?.retirementRequested) {
          return { status: "aborted" };
        }
        admittedDatabaseIncarnation ??= deferred.databaseIncarnation;
        return await ensureDispatchReplyOperation(phase, hasPluginOwnedBinding);
      }
      const waiting = readMailboxChannelInput(input);
      if (
        phase === "dispatch" &&
        replyTurnKind === "visible" &&
        mailboxClaim &&
        waiting &&
        error instanceof SessionWorkStartChangedError &&
        !params.replyOptions?.expectedExistingSessionId &&
        activeReplyOperation?.result &&
        !matchesSessionTranscriptRef(
          { sessionKey: activeReplyOperation.key, sessionId: activeReplyOperation.sessionId },
          dispatchOperationSessionKey,
          operationSessionId,
        ) &&
        activeReplyOperation.captureOwnedSessionIds().has(operationSessionId) &&
        deferSessionControllerClaimBeforeExecution(mailboxClaim)
      ) {
        releaseSessionControllerClaim(mailboxClaim);
        await mailboxClaim.settlement.promise;
        await clearMailboxChannelInput(waiting, params.replyOptions);
        throw new DispatchSessionRefreshRequiredError(error);
      }
      if (mailboxClaim) {
        releaseSessionControllerClaim(mailboxClaim);
      }
      if (
        phase === "pre_dispatch" &&
        replyTurnKind === "visible" &&
        isSessionWorkStartInvalidatedError(error)
      ) {
        throw new DispatchSessionRefreshRequiredError(error);
      }
      throw error;
    }
    admittedExpectedSessionId =
      admission.status === "owned"
        ? admission.operation.sessionId
        : admission.sessionEntry?.sessionId;
    const runState = resolveReplyOperationRunState(params.replyOptions);
    if (runState && runState.admission?.status !== "accepted") {
      runState.admission =
        admission.status === "owned"
          ? { status: "owned" }
          : { status: "skipped", reason: admission.reason };
    }
    if (admission.status === "skipped") {
      if (admission.error) {
        params.replyOptions?.internalEventExecution?.onFailed?.(admission.error);
      }
      if (
        admission.reason === "active-run" &&
        !mailboxClaim &&
        (allowActiveResolution ||
          shouldLetSlackRoutedThreadBypassBusyReplyOperation({
            activeOperation: admission.activeOperation,
            ctx: params.ctx,
            routeThreadId: params.routeThreadId,
          }))
      ) {
        if (allowActiveResolution && !allowGatewayQueueResolution) {
          preDispatchAbortOperation = admission.activeOperation;
        }
        preDispatchLifecycleAdmission = admission.lifecycleAdmission;
        if (allowActiveResolution && phase === "pre_dispatch") {
          preDispatchLifecycleAbortController = lifecycleOnlyAbortController;
        } else {
          dispatchLifecycleAbortController = lifecycleOnlyAbortController;
        }
        armPreDispatchLifecycleAbortRelease();
        return { status: "ready" };
      }
      admission.lifecycleAdmission?.release();
      dispatchAbortOperation = admission.activeOperation;
      logVerbose(
        `dispatch-from-config: skipped reply operation admission for ${dispatchOperationSessionKey}; reason=${admission.reason}`,
      );
      return { status: admission.reason === "aborted" ? "aborted" : "busy" };
    }
    if (
      replyTurnKind === "visible" &&
      isRecoverableTerminalSessionStatus(params.operationSessionStoreEntry.entry?.status) &&
      operationSessionId === params.operationSessionStoreEntry.entry?.sessionId
    ) {
      admission.operation.markTerminalRecovery();
    }
    dispatchReplyOperation = admission.operation;
    dispatchAbortOperation = admission.operation;
    if (
      input &&
      (readMailboxChannelInput(input) || (input.putBack && phase === "pre_dispatch")) &&
      !(await stageMailboxChannelInput(params, input, assertRequestCurrent, admission.sessionEntry))
    ) {
      return { status: "aborted" };
    }
    params.replyOptions?.onReplyOperationOwned?.(admission.operation);
    return { status: "ready" };
  };

  let cachedOperationSignal: AbortSignal | undefined;
  let cachedLifecycleSignal: AbortSignal | undefined;
  let cachedUpstreamSignal: AbortSignal | undefined;
  let cachedPreDispatchAbortSignal: AbortSignal | undefined;
  const getPreDispatchAbortSignal = () => {
    const operationSignal = (dispatchAbortOperation ?? preDispatchAbortOperation)?.abortSignal;
    const lifecycleSignal = preDispatchLifecycleAbortController?.signal;
    const upstreamSignal = params.replyOptions?.abortSignal;
    if (
      cachedOperationSignal === operationSignal &&
      cachedLifecycleSignal === lifecycleSignal &&
      cachedUpstreamSignal === upstreamSignal
    ) {
      return cachedPreDispatchAbortSignal;
    }
    const abortSignals = [operationSignal, lifecycleSignal, upstreamSignal].filter(
      (signal): signal is AbortSignal => Boolean(signal),
    );
    cachedPreDispatchAbortSignal =
      abortSignals.length > 1 ? AbortSignal.any(abortSignals) : abortSignals[0];
    cachedOperationSignal = operationSignal;
    cachedLifecycleSignal = lifecycleSignal;
    cachedUpstreamSignal = upstreamSignal;
    return cachedPreDispatchAbortSignal;
  };

  const getDispatchAbortSignal = () => {
    if (dispatchReplyOperation) {
      return dispatchReplyOperation.abortSignal;
    }
    const lifecycleSignal =
      dispatchLifecycleAbortController?.signal ?? preDispatchLifecycleAbortController?.signal;
    const upstreamSignal = params.replyOptions?.abortSignal;
    return lifecycleSignal && upstreamSignal
      ? AbortSignal.any([lifecycleSignal, upstreamSignal])
      : (lifecycleSignal ?? upstreamSignal);
  };

  const getQueuedFollowupAbortSignal = () =>
    params.replyOptions?.turnAdoptionLifecycle?.abortSignal ??
    dispatchReplyOperation?.abortSignal ??
    params.replyOptions?.abortSignal;
  let observedReplyDelivery = false;
  let terminalReplyDelivered = false;
  const turnExecRequestOwners = new Set<ExecRequestOwner>();
  const markTerminalReplyDelivered = () => {
    terminalReplyDelivered = true;
    setExecRequestOwnersUnansweredUserReply([...turnExecRequestOwners], false);
  };
  const noteExecRequestOwners = (owners: readonly ExecRequestOwner[]) => {
    for (const owner of owners) {
      if (terminalReplyDelivered) {
        owner.unansweredUserReply = false;
      } else {
        turnExecRequestOwners.add(owner);
      }
    }
    params.replyOptions?.onExecRequestOwnersCaptured?.(owners);
  };
  let agentRunTerminalOutcome: AgentRunTerminalOutcome | undefined;
  const observeDeliveryProgress = (
    deliveryOutcome: Promise<ReplyDispatchDeliveryOutcome> | undefined,
    event: string,
  ) => {
    const operation = dispatchReplyOperation;
    void deliveryOutcome?.then(
      (outcome) => {
        if (outcome === "delivered") {
          operation?.watchdog.progress("finalization", event);
        }
      },
      () => {},
    );
  };

  const markObservedReplyDelivery = async () => {
    markTerminalReplyDelivered();
    if (observedReplyDelivery) {
      return;
    }
    observedReplyDelivery = true;
    dispatchReplyOperation?.watchdog.progress("finalization", "reply:delivery_observed");
    await params.replyOptions?.onObservedReplyDelivery?.();
  };
  const getReplyOptions = (): DispatchFromConfigParams["replyOptions"] => {
    const abortSignal = getDispatchAbortSignal();
    const expectedExistingSessionId = params.replyOptions?.expectedExistingSessionId
      ? (dispatchReplyOperation?.sessionId ??
        params.replyOptions.expectedActiveReplyOperation?.sessionId ??
        preDispatchAbortOperation?.sessionId ??
        admittedExpectedSessionId)
      : undefined;
    return {
      ...params.replyOptions,
      ...(expectedExistingSessionId ? { expectedExistingSessionId } : {}),
      ...(abortSignal
        ? {
            abortSignal,
            queuedFollowupAbortSignal: getQueuedFollowupAbortSignal(),
          }
        : {}),
      ...observeAgentRunStart(params.replyOptions, (start) => {
        agentRunTerminalOutcome = "completed";
        params.messageAuditTerminal?.observeRunId(start.runId);
      }),
      onAgentRunTerminalOutcome: (outcome) => {
        agentRunTerminalOutcome = combineAgentRunTerminalOutcomes(agentRunTerminalOutcome, outcome);
        params.replyOptions?.onAgentRunTerminalOutcome?.(outcome);
      },
      ...(dispatchReplyOperation ? { replyOperation: dispatchReplyOperation } : {}),
      onReplyOperationOwned: (operation: ReplyOperation) => {
        if (dispatchReplyOperation && dispatchReplyOperation !== operation) {
          throw new Error("Reply dispatch already owns another operation");
        }
        operation.abortSignal.throwIfAborted();
        params.replyOptions?.abortSignal?.throwIfAborted();
        params.replyOptions?.onReplyOperationOwned?.(operation);
        params.replyOptions?.internalEventExecution?.assertCurrent?.();
        dispatchReplyOperation = operation;
        dispatchAbortOperation = operation;
        admittedExpectedSessionId = operation.sessionId;
        return true;
      },
    };
  };

  const completeDispatchReplyOperation = () => {
    void releasePreDispatchLifecycleAdmission(waitForDispatchSettlement);
    const operation = dispatchReplyOperation;
    if (!operation) {
      return;
    }
    const timeoutPolicy = params.dispatcher.resolveFollowupAdmissionBarrierTimeoutPolicy?.();
    const complete = () => {
      if (params.replyOptions?.internalEventExecution) {
        const settle = () =>
          operation.completeWithAfterClearBarrier(
            waitForReplyDispatcherSettlement(params.dispatcher),
            timeoutPolicy,
          );
        void waitForDispatchDelivery().then(settle, settle);
      } else {
        operation.completeWithAfterClearBarrier(waitForDispatchSettlement(), timeoutPolicy);
      }
    };
    if (dispatchLifecycleWork.owner.size > 0) {
      void Promise.allSettled(Array.from(dispatchLifecycleWork.owner)).then(complete);
    } else {
      complete();
    }
  };

  const failDispatchReplyOperation = (error: unknown, terminalOutcome?: "failed") => {
    if (terminalOutcome === "failed") {
      agentRunTerminalOutcome = "failed";
    }
    dispatchReplyOperation?.freezeAbort();
    if (dispatchReplyOperation && !dispatchReplyOperation.result) {
      dispatchReplyOperation.fail("run_failed", error);
    }
    completeDispatchReplyOperation();
  };

  const isDispatchOperationAborted = () => getDispatchAbortSignal()?.aborted === true;
  const isPreDispatchOperationAborted = () => getPreDispatchAbortSignal()?.aborted === true;
  const throwIfDispatchOperationAborted = () => {
    if (isDispatchOperationAborted()) {
      throw new DispatchReplyOperationAbortedError();
    }
  };

  const turnLedger = createReplyTurnLedger(params.dispatcher, {
    onTerminalDelivered: markTerminalReplyDelivered,
  });
  return {
    completeDispatchReplyOperation,
    noteExecRequestOwners,
    dispatchHookDispatcher: createAbortAwareDispatcher({
      dispatcher: {
        ...params.dispatcher,
        sendToolResult: (payload) => turnLedger.sendQueued("tool", payload).queued,
        sendBlockReply: (payload) => turnLedger.sendQueued("block", payload).queued,
        sendFinalReply: (payload) => turnLedger.sendQueued("final", payload).queued,
        ...(params.dispatcher.sendPreparedReply
          ? {
              sendPreparedReply: (kind, plan) => turnLedger.sendPreparedQueued(kind, plan).queued,
            }
          : {}),
      },
      isAborted: isPreDispatchOperationAborted,
    }),
    turnLedger,
    ensureDispatchReplyOperation,
    failDispatchReplyOperation,
    getAgentRunTerminalOutcome: () => agentRunTerminalOutcome,
    getDispatchAbortOperation: () => dispatchAbortOperation,
    getDispatchAbortSignal,
    getDispatchReplyOperation: () => dispatchReplyOperation,
    getReplyOptions,
    getObservedReplyDelivery: () => observedReplyDelivery,
    getPreDispatchAbortSignal,
    isDispatchOperationAborted,
    isPreDispatchOperationAborted,
    markObservedReplyDelivery,
    observeDeliveryProgress,
    releasePreDispatchLifecycleAdmission,
    runWithDispatchLifecycleAdmission,
    throwIfDispatchOperationAborted,
    trackDispatchLifecycleWork,
  };
}
