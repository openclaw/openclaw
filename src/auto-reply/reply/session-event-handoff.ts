import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { prepareAgentDeletionBlocked } from "../../agents/agent-lifecycle-registry.js";
import {
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  mergeAgentRunTerminalOutcome,
  type AgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import { resolveConfiguredAgentId } from "../../agents/agent-scope-config.js";
import { resolveSourceReplyDelivery } from "../../agents/embedded-agent-runner/delivery-evidence.js";
import { joinExecWakeProgress, type ExecWakeProgress } from "../../agents/exec-progress-draft.js";
import { findErrorProperty, isFailoverError } from "../../agents/failover/error.js";
import { FAILOVER_REASONS } from "../../agents/failover/signal.js";
import type { ReplyDeliveryState } from "../../agents/reply-completion.js";
import type { RequesterOrigin } from "../../agents/requester-origin.js";
import {
  isAgentRunRestartAbortReason,
  isAgentRunResetAbortReason,
  isQueueClearedWithoutStop,
} from "../../agents/run-termination.js";
import { resolveSenderPermissionCeiling } from "../../agents/session-permission-mode.js";
import type { SessionEntryCreationOperation } from "../../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import {
  composeSessionSourceAssertion,
  createDynamicSessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { SessionWorkStartError } from "../../config/sessions/session-work-start.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import { SessionWorkStartChangedError } from "../../config/sessions/work-start-error.js";
import { resolveCronCreatorActor } from "../../cron/creator-actor.js";
import { resolveCronAuthRecovery } from "../../cron/run-auth-recovery.js";
import { resolveCronRunToolsAllow } from "../../cron/tools-allow.js";
import { setReplyOperationVisibleGatewayOwners } from "../../gateway/session-runtime-scope.js";
import { hasInternalHookListeners } from "../../hooks/internal-hooks.js";
import { sha256Base64Url } from "../../infra/crypto-digest.js";
import { runWithCronJobDiagnostics } from "../../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContextFromActiveScope,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import {
  hasDiagnosticTracePropagationConsumer,
  noteCronAttemptTrace,
} from "../../infra/diagnostic-trace-propagation.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  hasUnansweredUserReplyExecRequestOwner,
  setExecRequestOwnersUnansweredUserReply,
} from "../../infra/exec-request-context.js";
import {
  isOperatorAuthorityUnavailable,
  OperatorAccessProgramDeniedError,
} from "../../infra/operator-authority-error.js";
import type { SourceDeliveryOutcome } from "../../infra/outbound/source-delivery-plan.types.js";
import { recordResumedAgentRunReply } from "../../infra/resumed-agent-run-replies.js";
import {
  scheduledNoticePreparations,
  scheduledNoticeStarts,
  scheduledNoticeWrites,
} from "../../infra/scheduled-notice.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import { hasGlobalHooks } from "../../plugins/hook-runner-global.js";
import {
  getGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import { isCronSessionKey, normalizeAccountId } from "../../routing/session-key.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { isRequesterWakeEventSource } from "../../sessions/input-provenance.js";
import {
  hasUnansweredSteeredUserInput,
  owesJoinedChannelReply,
} from "../../sessions/reply-operation-steered-input.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { isCurrentSessionControllerOperation } from "../../sessions/session-controller.identity.js";
import { resolveSessionKeyConversationScope } from "../../sessions/session-conversation-scope.js";
import {
  resolveStoppedResultEndCause,
  settleUserTurnPendingInput,
} from "../../sessions/user-turn-transcript-processing.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createLazyRuntimeNamedExport } from "../../shared/lazy-runtime.js";
import { projectToolGrant } from "../../shared/tool-grant.js";
import { readAgentDeletionJournalStatusInWorker } from "../../state/agent-deletion-journal.read.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { normalizeMessageChannel } from "../../utils/message-channel.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { normalizeEffectiveReplyTarget } from "./effective-reply-route.js";
import { resolveExecExitDelivery } from "./exec-exit-delivery.js";
import type { NormalizeReplySkipReason } from "./normalize-reply-skip-reason.js";
import { endsResultRetries } from "./result-retry-policy.js";
import {
  prepareCronRunContinuationCleanup,
  prepareScheduledAutomationStart,
  resolveSessionEventReplyOptions,
  settleSessionEventTurn,
  withScheduledSessionProviderAdmission,
  type ScheduledAutomationAdmission,
} from "./session-event-automation.js";
import {
  buildSessionEventContext,
  prepareSessionEventOccurrence,
  stageSessionEventInput,
} from "./session-event-context.js";
import type {
  ScriptWakeOrigin,
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventReceipt,
  SessionEventTarget,
} from "./session-event-contract.js";
import { createSessionEventReplyDelivery } from "./session-event-delivery.js";
import { attachSessionEventReplyMedia } from "./session-event-media.js";
import { narrowSessionEventSettings } from "./session-event-policy-inheritance.js";
import {
  assertSessionEventTargetCurrent,
  assertSessionEventSettingsCurrent,
  captureSessionEventTargetForHost,
  getSessionEventRuntimeConfig,
  hasSessionEventOriginatingCaller,
  readSessionEventTargetOperatorAuthority,
  readSessionEventTargetPermissionCeiling,
  readSessionEventTargetScheduledOrigin,
  readSessionEventTargetScheduledRequester,
  readSessionEventTargetProducingRunModel,
  readSessionEventTargetRequesterOrigin,
  readSessionEventTargetMcpRequesterProfileId,
  readSessionEventTargetTurnSender,
  readSessionEventTargetRequesterSteerEligible,
  intersectSessionEventToolsAllow,
  prepareSessionEventTargetForHost,
  reauthorizeSessionEventInteraction,
  readSessionEventInteraction,
} from "./session-event-target.js";
import {
  createSessionEventReadmission,
  resolveSessionEventTerminalOutcome,
  settleSessionEventAttempt,
  type SessionEventReadmission,
} from "./session-event-terminal.js";
import {
  finishSteeredReplyCompletion,
  flushSteeredReplyCompletion,
  recordSteeredReplyCompletion,
} from "./steered-reply-completion.js";

export { assertSessionEventTargetCurrent, captureSessionEventTargetForHost };
export { combineSessionEventTargetsForHost } from "./session-event-target.js";
export type { SessionEventReceipt, SessionEventTarget } from "./session-event-contract.js";

export type InteractionExecution = {
  readInteractionSenderName?: () => string | undefined;
};

const log = createSubsystemLogger("session-events");

function wakeRouteMatchesOrigin(
  route: DeliveryContext,
  origin: RequesterOrigin | undefined,
): boolean {
  const channel = normalizeMessageChannel(route.channel);
  const peer = channel
    ? normalizeEffectiveReplyTarget(route.to, channel, route.threadId)
    : undefined;
  if (
    !channel ||
    !peer ||
    !origin?.conversationId?.trim() ||
    normalizeMessageChannel(origin.messageProvider) !== channel ||
    normalizeAccountId(route.accountId) !== normalizeAccountId(origin.accountId)
  ) {
    return false;
  }
  const norm = (value: string | null | undefined, threadId?: string | number | null) =>
    normalizeEffectiveReplyTarget(value ?? undefined, channel, threadId ?? undefined);
  const parseTelegramTopic = (value: string | undefined) =>
    channel === "telegram" && value ? /^(.+):(?:direct-)?topic:([^:]+)$/i.exec(value) : null;
  const routeThread = stringifyRouteThreadId(route.threadId);
  const originThread = stringifyRouteThreadId(origin.messageThreadId);
  if (channel === "discord" && peer === originThread && (routeThread ?? peer) === peer) {
    return true;
  }
  const originPeer = norm(origin.conversationId);
  const routeTopic = parseTelegramTopic(peer);
  const originTopic = parseTelegramTopic(originPeer);
  if (
    (routeTopic && routeThread && routeThread !== routeTopic[2]) ||
    (originTopic && originThread && originThread !== originTopic[2])
  ) {
    return false;
  }
  if ((routeThread ?? routeTopic?.[2]) !== (originThread ?? originTopic?.[2])) {
    return false;
  }
  return (
    peer === norm(origin.conversationId, origin.messageThreadId) ||
    (routeTopic !== null && routeTopic[1] === (originTopic ? originTopic[1] : originPeer)) ||
    (origin.chatType === "direct" &&
      (peer === norm(origin.senderId) || peer === norm(origin.senderE164)))
  );
}

const loadTurnReadmission = createLazyRuntimeNamedExport(
  () => import("./queue/drain-admission-scope.js"),
  "runOutsideAdmittedTurnScopes",
);

export function enqueueSessionEventForHost(
  text: string,
  options: SessionEventOptions,
  retry: SessionEventReadmission = createSessionEventReadmission(),
): SessionEventReceipt {
  const scriptWake =
    options.source === "cron" ? options.expectedTarget?.retainedScriptWake : undefined;
  const recovery = options.recoverScriptWake;
  const recoveredInput = recovery?.row ?? options.recoverQueuedInput;
  const beforeNoticeExposure = options.scheduledAutomation
    ? scheduledNoticePreparations.get(options.scheduledAutomation.assertCurrent)
    : undefined;
  const input = prepareSessionEventOccurrence(text, options);
  const {
    cfg,
    agentId,
    sessionKey,
    env,
    storePath,
    operatorAuthority: capturedOperatorAuthority,
  } = input.context;
  let operatorAuthority = capturedOperatorAuthority;
  const { signal } = input;
  const occurrenceId = input.claim.occurrenceId;
  let acceptanceAssertion = input.acceptanceAssertion;
  const cleanupContinuation = prepareCronRunContinuationCleanup(sessionKey, storePath, env);
  let target = options.expectedTarget;
  let leaseTarget: SessionEventTarget | undefined;
  let generationLease: Awaited<ReturnType<typeof prepareSessionEventTargetForHost>> | undefined;
  let preparedBinding: { sessionId: string; lifecycleRevision?: string } | undefined;
  let route = input.route;
  let releaseOperatorAuthority = input.releaseOperatorAuthority;
  const { promise: settled, resolve } = createDeferredCore<SessionEventOutcome>();
  const acceptance = createDeferredCore<Awaited<SessionEventReceipt["accepted"]>>();
  let accepted = false;
  let startedAtMs: number | undefined;
  let admissionStarted = false;
  let deferred = false;
  let waitingProvider: string | undefined;
  const automationAdmission: ScheduledAutomationAdmission = { admissionDeferred: false };
  let adopted = false;
  let abandoned = false;
  let checkInteraction: (() => Promise<void>) | undefined;
  let senderPolicyChanged = false;
  const admissionPolicy = {
    get changed() {
      return senderPolicyChanged || input.configPolicy.changed;
    },
    canReadmit: (attempt: number) =>
      options.execResultStored !== true && input.configPolicy.canReadmit(attempt),
  };
  let readmittedReceipt: SessionEventReceipt | undefined;
  let operation: ReplyOperation | undefined;
  let inputRecorder: UserTurnTranscriptRecorder | undefined;
  let queuedInputSignal: AbortSignal | undefined;
  let ownedSignal: AbortSignal | undefined;
  let staysOwed = false;
  const settleInput = async (
    recorder: UserTurnTranscriptRecorder | undefined,
    currentSignal: AbortSignal,
    error: unknown,
    admitted = false,
  ) => {
    const deleted = isDeletionBlocked?.();
    let stopped: AbortSignal | undefined;
    if (options.execResultStored && !deleted && !recorder?.isPendingInputConsumed?.()) {
      const interrupted = [signal, operation?.abortSignal, queuedInputSignal, ownedSignal].filter(
        (candidate): candidate is AbortSignal => candidate?.aborted === true,
      );
      stopped = interrupted.find(
        (candidate) => resolveStoppedResultEndCause(candidate.reason) !== undefined,
      );
      if (
        !stopped &&
        ((admissionPolicy.changed && !signal.aborted) ||
          (interrupted.every((candidate) => isQueueClearedWithoutStop(candidate.reason)) &&
            (interrupted.length > 0 ||
              (startedAtMs === undefined && isAgentRunResetAbortReason(error)))))
      ) {
        staysOwed = true;
        recorder?.relinquishPendingInput?.();
        await recorder?.waitForPendingInputSettlement?.();
        return;
      }
    }
    await settleUserTurnPendingInput(
      recorder,
      stopped ?? currentSignal,
      error,
      deleted,
      "cancelled",
      admitted,
      stopped ? resolveStoppedResultEndCause(stopped.reason) : undefined,
    );
  };
  let conversationResultCommitted: true | undefined;
  let previouslyCommitted: true | undefined;
  let deliverySuppressionReason: NormalizeReplySkipReason | undefined;
  let failure: Error | string | undefined;
  let genericFailure: string | undefined;
  let terminalOutcome: AgentRunTerminalOutcome | undefined;
  let errorReason: SessionEventOutcome["errorReason"];
  let nextCheckMs: number | undefined;
  let sourceDeliveryOutcome: SourceDeliveryOutcome | undefined;
  let sourceReplyDelivery: ReplyDeliveryState = "missing";
  let sentBeforeFailure: ReplyDeliveryState = "missing";
  let answerOwed = false;
  let reportFinished = false;
  let automationResult: SessionEventOutcome["automationResult"];
  let settlement: "settling" | "finished" | undefined;
  let settings = options.expectedTarget?.settings;
  let checkedSettings: typeof settings | null = null;
  let isDeletionBlocked: (() => boolean) | undefined;
  const jobTools = options.scheduledAutomation
    ? resolveCronRunToolsAllow(options.scheduledAutomation.job)
    : undefined;
  const producerTools = options.expectedTarget?.toolsAllow;
  const toolsAllow = intersectSessionEventToolsAllow(jobTools, producerTools);
  const assertOwnerCurrent = () => {
    if (settlement === "finished") {
      throw new Error("Session event occurrence is settled");
    }
    signal.throwIfAborted();
    if (!accepted) {
      acceptanceAssertion?.();
    }
    options.assertCurrent?.();
    options.expectedTarget?.assertCurrent?.();
    const currentConfig = getSessionEventRuntimeConfig();
    resolveConfiguredAgentId(currentConfig, agentId);
    if (!isDeletionBlocked || isDeletionBlocked()) {
      throw new Error("Session event agent is being deleted");
    }
    options.scheduledAutomation?.assertCurrent();
    operation?.abortSignal.throwIfAborted();
    if (operation && !isCurrentSessionControllerOperation(operation)) {
      throw new Error("Session event admission no longer owns its destination");
    }
  };
  const assertCurrent = () => {
    assertOwnerCurrent();
    if (checkedSettings !== null && generationLease) {
      const currentSettings = generationLease.readSessionSettings();
      if (currentSettings !== checkedSettings) {
        assertSessionEventSettingsCurrent(settings, currentSettings);
        checkedSettings = currentSettings;
      }
    } else {
      generationLease?.assertCurrent();
    }
  };
  const captureSources = () =>
    composeSessionSourceAssertion(
      [
        accepted ? undefined : acceptanceAssertion,
        options.assertCurrent,
        options.expectedTarget?.assertCurrent,
        options.scheduledAutomation?.assertCurrent,
        createDynamicSessionSourceAssertion(
          () => generationLease?.assertCurrent,
          () => {
            throw new Error("The session event destination changed. Start a new turn to retry.");
          },
        ),
      ],
      (assertSources) => {
        assertSources();
        assertCurrent();
      },
    );
  Object.assign(assertCurrent, {
    prepareSessionSourceEffect: () => captureSources().prepareSessionSourceEffect(),
    prepareSessionSourceStorageEffect: () => captureSources().prepareSessionSourceStorageEffect(),
  });
  const assertEffectCurrent = composeSessionSourceAssertion([assertCurrent], (assertSource) => {
    assertSource();
    if (senderPolicyChanged) {
      throw new SessionWorkStartChangedError(
        "The sender needs a fresh tool permission check. Try the interaction again.",
      );
    }
    input.configPolicy.assertCurrent(getSessionEventRuntimeConfig(), [
      route?.channel,
      target?.deliveryContext?.channel,
    ]);
  });
  const accept = (source?: "cli") => {
    if (accepted || settlement === "finished") {
      return;
    }
    if (source !== "cli") {
      assertCurrent();
    }
    accepted = true;
    acceptanceAssertion = undefined;
    acceptance.resolve({ ok: true });
  };
  const prepareCurrent = async (mode?: "rotation-only") => {
    assertOwnerCurrent();
    if (operation && preparedBinding && operation.sessionId !== preparedBinding.sessionId) {
      const replacement = await captureSessionEventTargetForHost(agentId, sessionKey, {
        env,
        assertCurrent: assertOwnerCurrent,
      });
      const replacementLease = await prepareSessionEventTargetForHost(replacement);
      try {
        assertOwnerCurrent();
        if (replacement.sessionId !== operation.sessionId) {
          throw new Error("Session event reply owner lost its rotated destination");
        }
      } catch (error) {
        replacementLease.release();
        throw error;
      }
      generationLease?.release();
      generationLease = replacementLease;
      leaseTarget = replacement;
      preparedBinding = replacement;
    } else if (mode === "rotation-only") {
      return;
    }
    await options.scheduledAutomation?.prepare?.();
    for (let read = generationLease?.prepareRead(); read; read = generationLease?.prepareRead()) {
      await read;
    }
    assertCurrent();
  };
  let stopRestartTyping: (() => void) | undefined;
  let waitProgress: ExecWakeProgress | undefined;
  const start = (runId?: string, source?: "cli") => {
    if (startedAtMs !== undefined) {
      return;
    }
    if (source === "cli") {
      options.scheduledAutomation?.onStarted?.("cli");
      input.claim.ownership.settleStarted();
    } else {
      assertCurrent();
      options.scheduledAutomation?.onStarted?.();
      input.claim.ownership.start();
    }
    input.configPolicy.start();
    startedAtMs = Date.now();
    accept(source);
    const progress = options.restartProgress;
    if (!progress || options.source !== "restart" || !runId) {
      return;
    }
    const progressRoute = delivery.channelRoute;
    if (!progressRoute?.channel || !progressRoute.to) {
      return;
    }
    const { channel, to, accountId, threadId } = progressRoute;
    const isCurrent = () => {
      if (settlement) {
        return false;
      }
      assertEffectCurrent();
      return true;
    };
    const destination = { channel, to, accountId, threadId, isCurrent };
    try {
      assertEffectCurrent();
      void progress
        .sendNotice?.({
          ...destination,
          replyToId: options.deliveryContext ? options.restartReplyToId : undefined,
          text: "Resumed after gateway restart.",
          idempotencyKey: `main-session-restart-recovery:restart-resume:${runId}`,
        })
        .catch(() => log.warn("Could not deliver restart progress notice"));
      stopRestartTyping = progress.startTyping?.({ ...destination, agentId, runId });
    } catch {
      log.warn("Restart progress unavailable; continuing the resumed turn");
    }
  };
  const prepareStart = async (runId?: string, source?: "transport", readerSignal?: AbortSignal) => {
    await prepareCurrent();
    if (startedAtMs !== undefined) {
      return;
    }
    if (checkInteraction) {
      await checkInteraction();
    }
    const startSignal = operation ? AbortSignal.any([signal, operation.abortSignal]) : signal;
    const handoff = runId ? beforeNoticeExposure : undefined;
    const bootstrapStart =
      runId && hasInternalHookListeners("agent", "bootstrap") ? () => start(runId) : undefined;
    await prepareScheduledAutomationStart({
      automation: options.scheduledAutomation,
      operation: () => operation,
      signal: readerSignal ? AbortSignal.any([startSignal, readerSignal]) : startSignal,
      prepareCurrent,
      admission: automationAdmission,
      onReady: handoff ? undefined : bootstrapStart,
    });
    if (handoff) {
      const assertReaderCurrent = readerSignal
        ? composeSessionSourceAssertion([assertCurrent, () => readerSignal.throwIfAborted()])
        : assertCurrent;
      assertReaderCurrent();
      await handoff(assertReaderCurrent, source);
      if (source !== "transport") {
        start(runId);
      }
    }
  };
  const onStarted = (runId: string) => {
    answerOwed ||= hasUnansweredUserReplyExecRequestOwner(input.execRequestOwners);
    if (options.source === "exec" && options.resumesRunId) {
      waitProgress ??= joinExecWakeProgress(options.resumesRunId, runId);
    }
    if (!beforeNoticeExposure) {
      start(runId);
    }
  };
  if (beforeNoticeExposure) {
    scheduledNoticeStarts.set(onStarted, prepareStart);
  }
  const finish = () => {
    if (settlement) {
      return;
    }
    settlement = "settling";
    stopRestartTyping?.();
    const complete = async () => {
      let inputSettled = true;
      try {
        await settleInput(
          inputRecorder,
          operation?.abortSignal ??
            (queuedInputSignal && isAgentRunRestartAbortReason(queuedInputSignal.reason)
              ? queuedInputSignal
              : signal),
          failure,
          accepted,
        );
      } catch (error) {
        inputSettled = false;
        failure ??= error instanceof Error ? error : String(error);
      }
      const pendingAcceptanceAssertion = accepted ? undefined : acceptanceAssertion;
      acceptanceAssertion = undefined;
      const readmission = await settleSessionEventAttempt({
        text: input.claim.eventText,
        options: {
          ...options,
          agentId,
          sessionKey,
          occurrences: input.claim.occurrences,
          assertAcceptanceCurrent: pendingAcceptanceAssertion,
        },
        signal,
        occurrenceId,
        ownership: input.claim.ownership,
        retry,
        privateExec: options.source === "exec" && !delivery.channelRoute,
        waitingProvider,
        facts: () => ({
          source: options.source,
          failure,
          configPolicy: admissionPolicy,
          inputSettled,
          accepted,
          adopted,
          started: startedAtMs !== undefined,
          conversationResultCommitted,
          previouslyCommitted,
          delivery,
          abandoned,
        }),
        onSettling(error) {
          settlement = "finished";
          signal.removeEventListener("abort", onAbort);
          generationLease?.release();
          generationLease = undefined;
          return resolveSessionEventTerminalOutcome({
            operation,
            signal,
            failure: error ?? failure ?? delivery.precedingDeliveryFailure,
            genericFailure,
            terminalOutcome,
            previouslyCommitted,
          });
        },
        enqueue: enqueueSessionEventForHost,
        log,
      });
      const { terminal, receipt } = readmission;
      readmittedReceipt = receipt;
      ({ terminalOutcome } = terminal);
      failure = readmission.failure ?? terminal.failure;
      releaseOperatorAuthority?.();
      if (!accepted) {
        acceptance.resolve(
          readmittedReceipt?.accepted ?? {
            ok: false,
            error: failure ? String(failure) : "Session event was cancelled before acceptance",
            cause: failure instanceof Error ? failure : undefined,
          },
        );
      }
      if (readmittedReceipt) {
        waitProgress?.leave();
        resolve(readmittedReceipt.settled);
        return;
      }
      const { status } = terminal;
      const refusedStoredResult =
        options.execResultStored &&
        startedAtMs === undefined &&
        status === "failed" &&
        failure instanceof OperatorAccessProgramDeniedError;
      if (answerOwed && delivery.answerConfirmed === false) {
        setExecRequestOwnersUnansweredUserReply(input.execRequestOwners, true);
      }
      const answered =
        delivery.answerConfirmed ??
        (sourceReplyDelivery === "delivered" ||
          sourceDeliveryOutcome?.satisfiesSourceDelivery === true);
      if (
        (reportFinished || delivery.deliveryError !== undefined) &&
        options.execDelivery?.reportRoute !== undefined &&
        status === "completed" &&
        !answered &&
        sourceReplyDelivery !== "pending"
      ) {
        delivery.answerConfirmed = false;
        delivery.deliveryError ??=
          "Background command update was not confirmed in the original conversation.";
        log.warn(delivery.deliveryError, { occurrenceId });
      }
      const unconfirmed =
        status === "completed" &&
        !answered &&
        (delivery.answerConfirmed === false || sourceReplyDelivery === "pending");
      waitProgress?.leave(
        (delivery.deliveryAmbiguous && delivery.answerMayArrive) ||
          sentBeforeFailure === "pending" ||
          (status === "failed" && !answered && delivery.answerMayArrive) ||
          (unconfirmed && sourceReplyDelivery === "pending")
          ? "unclear"
          : sentBeforeFailure === "delivered"
            ? "answered"
            : status === "failed" || unconfirmed
              ? startedAtMs === undefined || endsResultRetries(errorReason)
                ? "blocked"
                : "failed"
              : answered
                ? "answered"
                : undefined,
      );
      if (
        options.scheduledAutomation &&
        status === "failed" &&
        (errorReason === "auth" || errorReason === "auth_permanent") &&
        terminalOutcome.stopReason !== "auth-revoked" &&
        readmission.failure === undefined &&
        operation?.result?.kind === "failed"
      ) {
        const failover = findErrorProperty(operation.result.cause, (candidate) =>
          isFailoverError(candidate) ? candidate : undefined,
        );
        if (failover) {
          automationResult = {
            ...automationResult,
            terminalAuthRecovery: resolveCronAuthRecovery(failover),
          };
        }
      }
      const onlyPersonalReplyFailed =
        status === "completed" &&
        (delivery.deliveryError !== undefined || delivery.deliveryAmbiguous) &&
        automationResult?.result?.outcome === "no_change" &&
        owesJoinedChannelReply(operation);
      if (onlyPersonalReplyFailed) {
        deliverySuppressionReason = "silent";
        delivery.deliveryError ??= "The chat did not confirm the answer to a joined message.";
      } else if (delivery.deliveryAmbiguous) {
        deliverySuppressionReason = undefined;
      }
      resolve({
        status,
        executionStarted: startedAtMs !== undefined,
        previouslyCommitted,
        terminalOutcome,
        errorReason: status === "failed" ? errorReason : undefined,
        interruptedByRestart: terminalOutcome.stopReason === "restart",
        delivered: delivery.delivered,
        answered: answered || sentBeforeFailure !== "missing" || delivery.answerMayArrive,
        conversationResultCommitted,
        deliveryAttempted: delivery.deliveryAttempted,
        deliveryAmbiguous: delivery.deliveryAmbiguous,
        deliveryError: delivery.deliveryError,
        deliverySuppressionReason,
        admissionDeferredReason:
          startedAtMs === undefined ? automationAdmission.admissionDeferredReason : undefined,
        admissionDeferred:
          staysOwed ||
          (startedAtMs === undefined &&
            (automationAdmission.admissionDeferred ||
              (operation?.result?.kind === "aborted" &&
                operation.result.code === "aborted_for_supersession"))),
        summary: delivery.summary,
        nextCheckMs,
        sourceDeliveryOutcome,
        automationResult,
        ...(failure
          ? { error: (failure instanceof Error && failure.message) || String(failure) }
          : {}),
        ...(failure instanceof SessionWorkStartError
          ? {
              retryable:
                failure.retryable ||
                (options.execResultStored === true && failure.reason === "provider_review"),
            }
          : {}),
        ...(refusedStoredResult ? { retryable: false } : {}),
        ...(startedAtMs === undefined && !signal.aborted && isOperatorAuthorityUnavailable(failure)
          ? { retryable: true }
          : {}),
      });
      cleanupContinuation?.();
    };
    if (operation?.ownerSettlement) {
      void operation.ownerSettlement.then(complete, complete);
    } else {
      void complete();
    }
  };
  const onAbort = () => {
    if (!operation && !admissionStarted) {
      finish();
    }
  };
  const delivery = createSessionEventReplyDelivery({
    options,
    agentId,
    sessionKey,
    signal,
    target: () => target,
    route: () => route,
    prepareCurrent,
    assertCurrent,
    assertEffectCurrent,
    operation: () => operation,
    errorReason: () => errorReason,
    joinedReplyOwed: () => owesJoinedChannelReply(operation),
    shouldSuppressFinal: (payload) =>
      (sourceDeliveryOutcome?.satisfiesSourceDelivery === true &&
        !owesJoinedChannelReply(operation)) ||
      (options.execDelivery?.reportRoute !== undefined &&
        sourceReplyDelivery === "delivered" &&
        !hasUnansweredSteeredUserInput(operation)) ||
      (options.source === "cron" &&
        options.scheduledAutomation !== undefined &&
        !hasUnansweredSteeredUserInput(operation) &&
        ((terminalOutcome !== undefined && terminalOutcome.status !== "ok") ||
          (payload.isError === true &&
            (terminalOutcome === undefined ||
              !getReplyPayloadMetadata(payload)?.toolErrorWarning)))),
    onDelivered: () => setExecRequestOwnersUnansweredUserReply(input.execRequestOwners, false),
  });
  const settleJoinedReplies = async (settleCallbacks: () => Promise<void>) => {
    if (failure !== undefined) {
      recordSteeredReplyCompletion(operation, {
        kind: "failed",
        error: formatErrorMessage(failure),
      });
    }
    try {
      await settleCallbacks();
    } catch (error) {
      failure ??= error instanceof Error ? error : String(error);
      throw error;
    }
  };
  const finishJoinedReplies = (completion?: Parameters<typeof finishSteeredReplyCompletion>[1]) =>
    settleJoinedReplies(() => finishSteeredReplyCompletion(operation, completion));
  const deliveredReplies: ReplyPayload[] = [];
  let attachReplyMedia: ((payloads: ReplyPayload[]) => Promise<void>) | undefined;
  const attachDeliveredMedia = async () => {
    if (!attachReplyMedia || deliveredReplies.length === 0) {
      return;
    }
    try {
      await attachReplyMedia(deliveredReplies.splice(0));
    } catch (error) {
      log.warn("Could not attach reply media", { occurrenceId, error: formatErrorMessage(error) });
    }
  };
  const deliverReply = async (
    payload: ReplyPayload,
    kind: "block" | "final",
    replyPayloadHooked = false,
  ) => {
    const result = await deliver(payload, kind, replyPayloadHooked);
    deliveredReplies.push(payload);
    return result;
  };
  const deliver: typeof delivery.deliver = async (payload, kind, replyPayloadHooked) => {
    if (
      getReplyPayloadMetadata(payload)?.continuationStatus &&
      waitProgress?.carry() &&
      !hasUnansweredSteeredUserInput(operation)
    ) {
      return undefined;
    }
    return await delivery.deliver(payload, kind, replyPayloadHooked);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const execute = async () => {
    await readAgentDeletionJournalStatusInWorker(agentId, { env }, signal);
    isDeletionBlocked = prepareAgentDeletionBlocked(agentId, { env });
    assertOwnerCurrent();
    const { dispatchInboundMessageWithRoutedChannelDispatcher } = await import("../dispatch.js");
    const { prepareChatLease } =
      await import("../../config/sessions/session-delivery-generation.js");
    target ??= await captureSessionEventTargetForHost(agentId, sessionKey, {
      env,
      assertCurrent: options.assertCurrent,
      assertCaptureCurrent: assertOwnerCurrent,
    });
    assertSessionEventTargetCurrent(target);
    if (!target.sessionId && !options.createIfMissing) {
      throw new Error("Session event origin is missing; start fresh authorized work instead");
    }
    generationLease = await prepareSessionEventTargetForHost(target, {
      createIfMissing: options.createIfMissing,
      assertAcceptanceCurrent: assertOwnerCurrent,
      recoveringScriptWake: recovery ? true : undefined,
      scheduledRun: options.scheduledAutomation !== undefined,
      recoveryGrant: recovery?.origin.gatewayAccessGrant,
    });
    leaseTarget = target;
    const admittedOperatorAuthority = readSessionEventTargetOperatorAuthority(target);
    if (admittedOperatorAuthority && admittedOperatorAuthority !== operatorAuthority) {
      const release = admittedOperatorAuthority.retain?.();
      releaseOperatorAuthority?.();
      releaseOperatorAuthority = release;
      operatorAuthority = admittedOperatorAuthority;
    }
    settings ??= target.settings;
    route ??= structuredClone(target.deliveryContext);
    await prepareCurrent();
    checkedSettings = generationLease.readSessionSettings();
    settings = narrowSessionEventSettings(settings, checkedSettings);
    const requester = scriptWake && readSessionEventTargetScheduledRequester(target);
    const access = operatorAuthority ?? requester;
    const recordableWake =
      access?.gatewayAccessGrant !== undefined && (operatorAuthority || requester?.principal)
        ? scriptWake
        : undefined;
    const scriptOrigin: ScriptWakeOrigin | undefined = recordableWake && {
      kind: "script-wake",
      jobId: recordableWake.jobId,
      jobRevision: recordableWake.jobRevision,
      ...(access?.gatewayAccessGrant ? { gatewayAccessGrant: access.gatewayAccessGrant } : {}),
      policy: sha256Base64Url(
        stableStringify({
          lifecycleRevision: target.lifecycleRevision,
          route,
          chatType: target.chatType,
          deliver: options.deliver === false || target.deliver === false,
          settings,
          toolsAllow,
          grant: access?.grant,
          ...(access ? { gatewayAccessGrant: access.gatewayAccessGrant } : {}),
          ...(requester ? { requester: requester.principal } : {}),
          scopes: operatorAuthority?.scopes.toSorted(),
          rolePolicy: operatorAuthority?.rolePolicy,
          hasCaller: hasSessionEventOriginatingCaller(target),
          permissionCeiling: readSessionEventTargetPermissionCeiling(target),
          producingRunModel: readSessionEventTargetProducingRunModel(target),
          requesterOrigin: readSessionEventTargetRequesterOrigin(target),
        }),
      ),
    };
    if (
      recovery &&
      (!scriptOrigin || (!recovery.converted && scriptOrigin.policy !== recovery.origin.policy))
    ) {
      throw new Error("The automation follow-up's original conversation or permissions changed.");
    }
    if (
      options.source === "plugin" &&
      options.sourceTurnId &&
      !options.occurrences &&
      target.sessionId
    ) {
      const { findTranscriptEvent } =
        await import("../../config/sessions/session-transcript-match.js");
      const prior = await findTranscriptEvent(
        { agentId, sessionKey, storePath, sessionId: target.sessionId, env },
        { kind: "idempotency", key: occurrenceId },
        signal,
      );
      assertEffectCurrent();
      if (prior) {
        const event = prior.event;
        const message = isRecord(event) && event.type === "message" ? event.message : undefined;
        if (
          !isRecord(message) ||
          message.role !== "user" ||
          !isRecord(message.provenance) ||
          message.provenance.kind !== "internal_system" ||
          message.provenance.sourceTool !== "plugin"
        ) {
          throw new Error("Plugin event identity belongs to a different transcript input");
        }
        accept();
        previouslyCommitted = true;
        finish();
        return;
      }
    }
    const promptText = options.scheduledAutomation?.preparePrompt
      ? await options.scheduledAutomation.preparePrompt(cfg)
      : input.claim.eventText;
    const automationJob = options.scheduledAutomation?.job;
    const creator = automationJob && {
      automationCreator: await resolveCronCreatorActor(
        cfg,
        automationJob,
        automationJob.createdActor,
      ),
    };
    const { resolveCurrentSessionPrimaryConversation } =
      await import("../../config/sessions/conversation-registry.js");
    const scope = { agentId, sessionKey, storePath, sessionId: target.sessionId, env };
    const stored =
      !(options.groupSpace || options.groupParentId || options.groupChannel) &&
      (options.source === "restart" || resolveSessionKeyConversationScope(sessionKey)) &&
      (await resolveCurrentSessionPrimaryConversation(scope));
    const sameChat =
      stored &&
      (!route?.channel ||
        wakeRouteMatchesOrigin(
          { ...route, threadId: undefined },
          {
            sessionKey,
            messageProvider: stored.channel,
            accountId: stored.accountId,
            conversationId: stored.target,
          },
        ));
    const facts = sameChat ? stored.routeContext : undefined;
    const threadId = sameChat ? stored.threadId : undefined;
    const room = facts && {
      groupSpace: facts.guildId ?? facts.teamId,
      groupParentId: facts.parentPeerId,
      groupChannel:
        facts.parentPeerId || (threadId && facts.peerId === threadId)
          ? undefined
          : target.groupChannel,
    };
    assertEffectCurrent();
    const ctx = buildSessionEventContext({
      ...creator,
      cfg,
      agentId,
      sessionKey,
      text: promptText,
      options: { ...options, ...room },
      readmissionAttempt: retry.attempt,
      occurrenceId,
      deliveryContext: route,
      target,
      assertCurrent,
    });
    const interaction = readSessionEventInteraction(target);
    if (interaction) {
      checkInteraction = async () => {
        const changed = await reauthorizeSessionEventInteraction(interaction, ctx);
        senderPolicyChanged ||= changed;
        assertEffectCurrent();
      };
      await checkInteraction();
    }
    const interactionExecution: InteractionExecution = interaction
      ? { readInteractionSenderName: () => ctx.SenderName }
      : {};
    const exec = resolveExecExitDelivery(options, target, route);
    const wakeOrigin = readSessionEventTargetRequesterOrigin(target);
    const requesterOrigin =
      !options.scheduledAutomation &&
      !isCronSessionKey(sessionKey) &&
      hasSessionEventOriginatingCaller(target) &&
      isRequesterWakeEventSource(options.source) &&
      delivery.channelRoute &&
      wakeRouteMatchesOrigin(delivery.channelRoute, wakeOrigin)
        ? wakeOrigin
        : undefined;
    const permissionCeiling = readSessionEventTargetPermissionCeiling(target);
    const requesterGateway = operatorAuthority && getGatewayContextResolver(target);
    const dispatchTurn: typeof dispatchInboundMessageWithRoutedChannelDispatcher = (params) => {
      const dispatch = () => dispatchInboundMessageWithRoutedChannelDispatcher(params);
      const run = requesterGateway
        ? () => withPluginRuntimeGatewayContextResolver(requesterGateway, dispatch)
        : dispatch;
      if (!hasDiagnosticTracePropagationConsumer()) {
        return run();
      }
      if (automationJob) {
        const { id, displayName } = automationJob;
        const trace = createDiagnosticTraceContextFromActiveScope();
        noteCronAttemptTrace(trace, id);
        return runWithDiagnosticTraceContext(trace, () =>
          runWithCronJobDiagnostics({ id, name: displayName }, () => false, run),
        );
      }
      return getActiveDiagnosticTraceContext()?.spanId
        ? run()
        : runWithDiagnosticTraceContext(createDiagnosticTraceContextFromActiveScope(), run);
    };
    const result = await dispatchTurn({
      cfg: { ...cfg, session: { ...cfg.session, store: storePath } },
      ctx,
      dispatcherOptions: {
        deliver: (payload, info) =>
          info.kind === "tool"
            ? deliver(payload, info.kind, true)
            : deliverReply(payload, info.kind, true),
        onError: (error) => {
          failure ??= error instanceof Error ? error : String(error);
        },
        onSkip: (_payload, info) => {
          if (info.kind === "final") {
            deliverySuppressionReason = info.reason;
          }
        },
      },
      replyOptions: {
        onModelSelected: options.scheduledAutomation
          ? (selection) => {
              input.configPolicy.selectModel(selection);
              assertEffectCurrent();
              if (
                selection.cliExecution &&
                beforeNoticeExposure &&
                hasInternalHookListeners("agent", "bootstrap")
              ) {
                input.configPolicy.start();
              }
            }
          : undefined,
        sessionPrincipalTurn:
          !options.scheduledAutomation &&
          !isCronSessionKey(sessionKey) &&
          options.source !== "device" &&
          !hasSessionEventOriginatingCaller(target),
        scheduledAutomation: withScheduledSessionProviderAdmission(
          options.scheduledAutomation && {
            ...options.scheduledAutomation,
            readReplyRoute: () => delivery.channelRoute,
          },
          (provider) => {
            waitingProvider = provider;
          },
        ),
        ...resolveSessionEventReplyOptions(options),
        disableBlockStreaming: exec.marked ? true : undefined,
        operatorAuthority,
        admittedSessionSettings: settings,
        senderPermissionMode: permissionCeiling,
        ...projectToolGrant(toolsAllow),
        onDeliberateSilentTerminalReply: () => {
          deliverySuppressionReason = "silent";
        },
        abortSignal: signal,
        expectedExistingSessionId: target.sessionId || undefined,
        pinExpectedExistingSession: Boolean(target.sessionId),
        onSessionPrepared: (binding) => {
          if (binding.sessionKey === sessionKey) {
            preparedBinding = binding;
          }
        },
        queueModeOverride: "followup",
        suppressTyping: true,
        typingPolicy: "system_event",
        onQueuedFollowupAdmitted: options.scheduledAutomation
          ? () => prepareCurrent("rotation-only")
          : undefined,
        onReplyOperationOwned: (owned) => {
          setReplyOperationVisibleGatewayOwners(owned, options.visibleGatewayOwners);
          ownedSignal = owned.abortSignal;
        },
        onReplyOperationAdmitted: (owned) => {
          setReplyOperationVisibleGatewayOwners(owned, options.visibleGatewayOwners);
          operation = owned;
        },
        internalEventExecution: {
          ...interactionExecution,
          isInputPaused: options.isInputPaused,
          handoffLane: options.source === "tool_handoff" ? options.handoffLane : undefined,
          ...(options.source === "exec" && options.execResultStored !== undefined
            ? {
                execCompletion: true as const,
                execSourceRunId: options.sourceRunId,
                mcpRequesterProfileId: readSessionEventTargetMcpRequesterProfileId(target),
              }
            : {}),
          suppressErrorNotice: options.execResultStored && options.suppressErrorDelivery,
          resumesRunId: options.source === "exec" ? options.resumesRunId : undefined,
          restartTraceparent:
            options.source === "restart" || options.source === "exec"
              ? options.restartTraceparent
              : undefined,
          requiredQueuedStartScope: target.requiredQueuedStartScope,
          scheduledOrigin: readSessionEventTargetScheduledOrigin(target),
          privateParentCompletion: exec.parent ? true : undefined,
          replyOnExit: exec.report ? true : undefined,
          producingRunModel: readSessionEventTargetProducingRunModel(target),
          turnSender: readSessionEventTargetTurnSender(target),
          ...(requesterOrigin
            ? {
                requesterOrigin,
                requesterSteerEligible: readSessionEventTargetRequesterSteerEligible(target),
              }
            : {}),
          pinnedWidgetAuthoring:
            options.source === "restart" && operatorAuthority ? true : undefined,
          onDeliverySubmitted: () =>
            settleJoinedReplies(() => flushSteeredReplyCompletion(operation)),
          onDelivered: async () => {
            await finishJoinedReplies();
            await attachDeliveredMedia();
          },
          prepareInput: async (recorder, sourceSignal) => {
            let stagingSignal = sourceSignal;
            queuedInputSignal = sourceSignal;
            const assertInputCurrent = () => {
              stagingSignal?.throwIfAborted();
              assertCurrent();
            };
            try {
              if (beforeNoticeExposure) {
                scheduledNoticeWrites.set(assertInputCurrent, () =>
                  hasGlobalHooks("before_message_write")
                    ? beforeNoticeExposure(assertInputCurrent)
                    : undefined,
                );
              }
              await stageSessionEventInput(
                recorder,
                occurrenceId,
                assertInputCurrent,
                retry.attempt,
                recoveredInput
                  ? { recoverQueuedInput: recoveredInput }
                  : scriptOrigin && { scriptWakeOrigin: scriptOrigin },
              );
              assertInputCurrent();
              inputRecorder = recorder;
            } catch (error) {
              await settleInput(recorder, sourceSignal?.aborted ? sourceSignal : signal, error);
              throw error;
            } finally {
              if (beforeNoticeExposure) {
                scheduledNoticeWrites.delete(assertInputCurrent);
              }
              stagingSignal = undefined;
            }
          },
          execRequestOwners: input.execRequestOwners,
          deliver: options.deliver === false || exec.restricted ? false : undefined,
          restartRequester:
            options.source === "restart" && options.deliveryContext
              ? { replyToId: options.restartReplyToId }
              : undefined,
          assertCurrent: assertEffectCurrent,
          ...(target.sessionId === "" && options.createIfMissing
            ? {
                bindSessionCreation: (creation: SessionEntryCreationOperation) => {
                  assertOwnerCurrent();
                  if (!generationLease) {
                    throw new Error("Session event lost its original generation owner");
                  }
                  const assertCreationCurrent = generationLease.bindCreation(creation);
                  const assertNoticeCreationCurrent =
                    options.scheduledAutomation?.bindSessionCreation?.(creation);
                  return () => {
                    assertOwnerCurrent();
                    assertCreationCurrent();
                    assertNoticeCreationCurrent?.();
                  };
                },
              }
            : {}),
          onFailed: (error) => {
            failure ??= error instanceof Error ? error : String(error);
          },
          onSuppressed: (reason) => {
            deliverySuppressionReason = reason === "silent" ? "silent" : undefined;
            if (reason === "aborted") {
              failure ??= "Session event execution was aborted";
            }
          },
          beforeStart: () => prepareStart(),
          ...(options.scheduledAutomation
            ? { beforeScheduledStart: prepareStart, onCliLaunch: () => start(undefined, "cli") }
            : {}),
          onStarted,
          onTerminalEvent: (event) => {
            const observation = event.data.errorObservation;
            errorReason =
              event.data.phase === "error" && isRecord(observation)
                ? FAILOVER_REASONS.find((reason) => reason === observation.failoverReason)
                : undefined;
          },
          onTerminal: async (runId, outcome, deliveryEvidence) => {
            recordSteeredReplyCompletion(
              operation,
              outcome === "failed"
                ? { kind: "failed", error: "Agent run failed" }
                : { kind: outcome },
            );
            if (options.source === "exec" && options.resumesRunId) {
              recordResumedAgentRunReply(runId, deliveryEvidence?.payloads ?? []);
            }
            if (
              outcome === "completed" &&
              deliveryEvidence &&
              !deliveryEvidence.meta?.yielded &&
              !deliveryEvidence.meta?.continuationPending
            ) {
              sourceReplyDelivery = resolveSourceReplyDelivery(deliveryEvidence);
              reportFinished = options.execDelivery?.reportRoute !== undefined;
            } else if (outcome === "failed" && deliveryEvidence) {
              sentBeforeFailure = resolveSourceReplyDelivery(deliveryEvidence);
            }
            terminalOutcome = mergeAgentRunTerminalOutcome(
              terminalOutcome,
              buildAgentRunTerminalOutcomeFromLifecycleEvent({
                phase: outcome === "completed" ? "end" : "error",
                data: deliveryEvidence?.meta,
                abortSignal: operation?.abortSignal ?? signal,
              }),
            );
            const terminal = await settleSessionEventTurn({
              automation: options.scheduledAutomation,
              config: { ...cfg, session: { ...cfg.session, store: storePath } },
              agentId,
              sessionKey,
              binding: preparedBinding ?? target,
              runStartedAt: input.claim.occurrence.ts,
              turnStartedAtMs: startedAtMs,
              signal,
              assertCurrent: assertEffectCurrent,
              onFailure: (error, generic) => {
                if (generic) {
                  genericFailure ??= error;
                } else {
                  failure ??= error;
                }
              },
              runId,
              deliveryEvidence,
              prepareCurrent,
              outcome,
              joinedReplyOwed: owesJoinedChannelReply(operation),
            });
            delivery.summary = terminal.summary ?? delivery.summary;
            nextCheckMs = terminal.nextCheckMs;
            sourceDeliveryOutcome = terminal.sourceDeliveryOutcome;
            automationResult = terminal.automationResult;
            conversationResultCommitted = terminal.conversationResultCommitted;
            const binding = preparedBinding ?? target;
            if (
              outcome === "completed" &&
              delivery.shownInSession &&
              !options.scheduledAutomation &&
              binding
            ) {
              attachReplyMedia = (payloads) =>
                attachSessionEventReplyMedia({
                  cfg,
                  agentId,
                  sessionKey,
                  storePath,
                  binding,
                  runId,
                  payloads,
                  requester: {
                    ...ctx,
                    participationCeiling: operatorAuthority?.participationCeiling,
                  },
                  permissionMode:
                    resolveSenderPermissionCeiling(permissionCeiling, settings?.permissionMode) ??
                    settings?.permissionMode,
                  warn: (message) => log.warn(message, { occurrenceId }),
                  signal,
                  assertCurrent: assertEffectCurrent,
                });
            }
            if (
              conversationResultCommitted &&
              delivery.channelRoute &&
              !sourceDeliveryOutcome?.satisfiesSourceDelivery
            ) {
              options.scheduledAutomation?.onReplyCommitted?.({
                ...automationResult,
                status: "ok",
                executionStarted: startedAtMs !== undefined,
                sessionId: preparedBinding?.sessionId ?? target?.sessionId,
                sessionKey,
                summary: delivery.summary,
                ...(nextCheckMs !== undefined ? { nextCheck: { delayMs: nextCheckMs } } : {}),
              });
            }
            delivery.delivered ||= sourceDeliveryOutcome?.satisfiesSourceDelivery === true;
            if (
              outcome === "completed" &&
              deliveryEvidence?.meta?.terminalReply?.disposition === "visible" &&
              !deliveryEvidence.meta.yielded &&
              !deliveryEvidence.meta.continuationPending &&
              sourceDeliveryOutcome?.satisfiesSourceDelivery === true
            ) {
              setExecRequestOwnersUnansweredUserReply(input.execRequestOwners, false);
            }
          },
        },
        onQueuedFollowupReplyBatch: async (batch) => {
          const finalizations: Promise<unknown>[] = [];
          if (batch.completion.kind === "failed") {
            failure ??= batch.completion.error;
          } else if (batch.completion.kind === "aborted") {
            failure ??= "Session event execution was aborted";
          }
          try {
            for (const payload of batch.payloads) {
              if (batch.completion.kind === "progress" && batch.completion.toolResult) {
                await deliver(payload, "tool");
              } else {
                const deliveryResult = await deliverReply(
                  payload,
                  batch.completion.kind === "progress" ? "block" : "final",
                );
                if (isRecord(deliveryResult) && deliveryResult.finalization instanceof Promise) {
                  finalizations.push(
                    deliveryResult.finalization.catch((error: unknown) => {
                      if (!getReplyPayloadMetadata(payload)?.precedingInputAnswer) {
                        failure ??= error instanceof Error ? error : String(error);
                      }
                    }),
                  );
                }
              }
            }
            if (batch.completion.kind !== "progress") {
              await finishJoinedReplies(
                batch.completion.kind === "completed" ? undefined : batch.completion,
              );
              await Promise.all(finalizations);
              await attachDeliveredMedia();
            }
          } catch (error) {
            failure ??= error instanceof Error ? error : String(error);
            if (batch.completion.kind !== "progress") {
              await Promise.allSettled([
                finishJoinedReplies(
                  batch.completion.kind === "completed" ? undefined : batch.completion,
                ),
                ...finalizations,
              ]);
            }
            throw error;
          }
        },
        turnAdoptionLifecycle: {
          admission: "exclusive",
          abortSignal: signal,
          onDeferred: () => {
            assertCurrent();
            deferred = true;
            options.scheduledAutomation?.onLaneWait?.({ waiting: true });
            return true;
          },
          onAdopted: async () => {
            adopted = true;
            options.scheduledAutomation?.onLaneWait?.({ waiting: false });
            if (!operation) {
              throw new Error("Session event has no admitted reply owner");
            }
            if (
              preparedBinding &&
              !generationLease?.isCreationAdopted() &&
              preparedBinding.sessionId === operation.sessionId &&
              (leaseTarget?.sessionId !== preparedBinding.sessionId ||
                leaseTarget?.lifecycleRevision !== preparedBinding.lifecycleRevision)
            ) {
              generationLease?.release();
              generationLease = undefined;
              generationLease = await prepareChatLease(chatRef({ agentId, storePath, sessionKey }));
            }
            await prepareCurrent();
            await options.onAdopted?.();
            assertCurrent();
            accept();
          },
          onAbandoned: () => {
            abandoned ||= !admissionPolicy.changed;
            genericFailure ??= "Session event was abandoned before execution";
          },
          onSettled: () => {
            if (deferred) {
              finish();
            }
          },
        },
      },
    });
    if (result.deferredToActiveRun) {
      accept();
    } else {
      if (
        startedAtMs === undefined &&
        waitingProvider === undefined &&
        terminalOutcome?.status !== "ok"
      ) {
        genericFailure ??= result.sessionEventFinalDispatchRefusal
          ? `Session event was not admitted. Final reply dispatch was ${result.sessionEventFinalDispatchRefusal}. Retry against the current session.`
          : "Session event was not admitted; retry against the current session";
      }
      finish();
    }
    await settled;
  };
  const settleExecutionFailure = (error: unknown) => {
    failure ??= error instanceof Error ? error : String(error);
    if (isOperatorAuthorityUnavailable(error)) {
      errorReason = "server_error";
    }
    finish();
    return settled.then(() => undefined);
  };
  void runWithoutOwnedSessionTranscriptWrites(() =>
    runWithGatewayDetachedWorkContinuation(async () => {
      admissionStarted = true;
      const runOutsideAdmittedTurnScopes = await loadTurnReadmission();
      return runOutsideAdmittedTurnScopes(() =>
        execute()
          .catch(settleExecutionFailure)
          .finally(() => generationLease?.release()),
      );
    }, "session:event"),
  ).catch(settleExecutionFailure);
  return {
    id: occurrenceId,
    cancel: () => {
      if (readmittedReceipt) {
        return readmittedReceipt.cancel();
      }
      if (options.preserveOccurrenceOnRejection && !adopted && startedAtMs === undefined) {
        if (settlement === "finished" || signal.aborted) {
          return false;
        }
        input.controller.abort();
        return true;
      }
      return input.claim.ownership.cancel();
    },
    settled,
    accepted: acceptance.promise,
  };
}
