import {
  collectNestedErrorCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { classifyAgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.types.js";
import { renderAgentHarnessPreflightUserMessage } from "../../agents/embedded-agent-helpers/user-facing-text.js";
import { describeFailoverError } from "../../agents/failover-error.js";
import { renderFailoverCodeUserCopy } from "../../agents/failover/user-copy.js";
import {
  isAgentRunResetAbortReason,
  resolveAgentRunErrorLifecycleFields,
} from "../../agents/run-termination.js";
import { isReplyPayloadStatusNotice, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import { COLLABORATIVE_STEERING_DISABLED_TEXT } from "../../auto-reply/reply/dispatch-from-config.payloads.js";
import { DispatchSessionRefreshRequiredError } from "../../auto-reply/reply/dispatch-session-refresh-error.js";
import { MessageInjectionAuthorityError } from "../../auto-reply/reply/message-injection-authority.js";
import {
  readAgentRunTerminalError,
  readAgentRunTerminalOutcome,
} from "../../channels/turn/agent-run-terminal-outcome.js";
import { SessionGoalOperationError } from "../../config/sessions/goals-operations.js";
import {
  recordFailedSessionInput,
  type SessionPendingInputReceipt,
} from "../../config/sessions/session-accessor.js";
import { clearAgentRunContext, getAgentRunContext } from "../../infra/agent-run-registry.js";
import { readOperatorAuthorityFailure } from "../../infra/operator-authority-error.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { ProjectCloneError } from "../../projects/project-clone-runtime.js";
import { SessionMutationPreemptTimeoutError } from "../../sessions/session-controller.mutation-preemption.js";
import {
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  getRpcSourceStartedAt,
} from "../../sessions/session-controller.rpc-sources.js";
import { resolveStateContentionPresentation } from "../../sessions/session-run-error-presentation.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { SESSION_REFRESH_GUIDANCE } from "../../shared/run-failure-notice.js";
import { captureAgentJobSession, setGatewayDedupeEntry } from "../agent-turn/agent-job.js";
import {
  captureChatAbortRegistrationGuard,
  waitForChatAbortTerminalPersistence,
} from "../chat-abort-lifecycle-internal.js";
import { errorShapeFromError } from "../error-shape.js";
import { ExpectedProfileMismatchError } from "../expected-profile.js";
import { chatAbortMarkerTimestampMs, type ChatAbortMarker } from "../server-chat-state.js";
import { persistGatewaySessionLifecycleEvent } from "../session-lifecycle-state.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { WORKSPACE_RESULT_LIMIT_ERROR_CODE } from "../worker-environments/workspace-inventory-limits.js";
import { formatForLog } from "../ws-log.js";
import { buildAbortedChatSendPayload } from "./chat-abort-authorization.js";
import { broadcastChatError, broadcastChatTerminal } from "./chat-broadcast.js";
import { ACTIVE_LEAF_CHANGED_ERROR_REASON } from "./chat-send-active-leaf.js";
import {
  resolveChatSendStorageErrorMessage,
  respondChatSendAdmissionError,
} from "./chat-send-admission-errors.js";
import type { AdmittedChatSend } from "./chat-send-admission.js";
import {
  readChatSendReplyPayload,
  type DeliveredChatSendReply,
} from "./chat-send-command-replies.js";
import type { createChatSendInjectionDisposition } from "./chat-send-message-injection.js";
import {
  classifyAcceptedChatSendFailure,
  type AcceptedChatSendFailureDisposition,
} from "./chat-send-retry.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import { emitSessionsChanged } from "./session-change-event.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

function formatReturnedAgentErrors(params: {
  payloads: Pick<ReplyPayload, "text">[];
  runtimeError?: string;
  fallbackError?: string;
  collaborativeSteeringRefused?: boolean;
  collaborativeSteeringRefusalNotice?: string;
}): string | undefined {
  if (params.collaborativeSteeringRefused) {
    return params.collaborativeSteeringRefusalNotice ?? COLLABORATIVE_STEERING_DISABLED_TEXT;
  }
  if (params.runtimeError !== undefined) {
    return params.runtimeError;
  }
  const messages = params.payloads
    .map((payload) => payload.text?.trim())
    .filter((text): text is string => Boolean(text));
  const [primary, ...additional] = [...new Set(messages)];
  if (!primary || additional.length === 0) {
    return primary || params.fallbackError;
  }
  if (additional.length === 1) {
    return `${primary}\n\nAdditional error: ${additional[0]}`;
  }
  return `${primary}\n\nAdditional errors:\n${additional.map((message) => `- ${message}`).join("\n")}`;
}

export function resolveChatSendReturnedOutcome(params: {
  dispatchResult: unknown;
  runtimeOutcome: AgentRunTerminalOutcome | undefined;
  deliveredReplies: readonly DeliveredChatSendReply[];
  agentRunStarted: boolean;
  isInternalTextSlashCommandTurn: boolean;
  collaborativeSteeringRefused?: boolean;
  collaborativeSteeringRefusalNotice?: string;
}) {
  const { runtimeOutcome, deliveredReplies, agentRunStarted, isInternalTextSlashCommandTurn } =
    params;
  const recordedOutcome = readAgentRunTerminalOutcome(params.dispatchResult);
  const runtimeClassification = runtimeOutcome
    ? classifyAgentRunTerminalOutcome(runtimeOutcome)
    : recordedOutcome &&
      (recordedOutcome === "failed"
        ? "failure"
        : recordedOutcome === "aborted"
          ? "cancellation"
          : "success");
  const runtimeCancelled = runtimeClassification === "cancellation";
  const runtimeFailed = runtimeClassification === "failure" || runtimeClassification === "timeout";
  const returnedAgentErrorPayloads = deliveredReplies
    .map((entry) => readChatSendReplyPayload(entry.input))
    .filter((payload) => payload.isError);
  const hasOnlyFinalWarnings =
    returnedAgentErrorPayloads.length > 0 &&
    deliveredReplies.every(({ kind, input }) => {
      const payload = readChatSendReplyPayload(input);
      return (kind === "final" && payload.isError === true) || isReplyPayloadStatusNotice(payload);
    });
  const hasReturnedAgentError = runtimeClassification
    ? runtimeFailed
    : returnedAgentErrorPayloads.length > 0 && (agentRunStarted || !isInternalTextSlashCommandTurn);
  const returnedAgentErrorMessage = formatReturnedAgentErrors({
    payloads: returnedAgentErrorPayloads,
    runtimeError: runtimeOutcome?.error,
    fallbackError: runtimeFailed
      ? (readAgentRunTerminalError(params.dispatchResult) ?? "agent run failed")
      : undefined,
    collaborativeSteeringRefused: params.collaborativeSteeringRefused,
    collaborativeSteeringRefusalNotice: params.collaborativeSteeringRefusalNotice,
  });
  return {
    runtimeClassification,
    runtimeCancelled,
    runtimeFailed,
    returnedAgentErrorPayloads,
    hasOnlyFinalWarnings,
    hasReturnedAgentError,
    returnedAgentErrorMessage,
  };
}

type PendingDispatchLifecycleError = {
  allowUnstartedFailure?: true;
  recordFailureNotice?: false;
  terminationFields: ReturnType<typeof resolveAgentRunErrorLifecycleFields>;
  endedAt: number;
  error: string;
  errorKind?: "state_contention";
  sessionRefreshRequired?: true;
  notice?: string;
  summaryAsTitle?: true;
  desktopNotice?: string;
  sessionId: string;
  lifecycleRevision?: string;
  startedAt: number;
};

function resolveChatSendErrorNotices(error: unknown) {
  const causes = collectNestedErrorCandidates(error);
  // Rollover wraps the preemption error. Record the reset cause before source completion
  // flattens it into a string that looks like a provider timeout.
  if (
    causes.some(
      (cause) =>
        cause instanceof SessionMutationPreemptTimeoutError && cause.mutationKind === "reset",
    )
  ) {
    const desktopNotice =
      "This conversation couldn't reset because earlier work didn't finish in time.";
    return {
      desktopNotice,
      notice: `${desktopNotice} Check for completed work before trying again.`,
      summaryAsTitle: true as const,
    };
  }
  return {
    notice: error instanceof ProjectCloneError ? error.message : undefined,
    sessionRefreshRequired:
      error instanceof DispatchSessionRefreshRequiredError ? (true as const) : undefined,
    desktopNotice: causes.some(
      (cause) => extractErrorCode(cause) === WORKSPACE_RESULT_LIMIT_ERROR_CODE,
    )
      ? "This workspace exceeds OpenClaw's file or size limits."
      : resolveDesktopChatSendErrorNotice(error),
  };
}

function resolveDesktopChatSendErrorNotice(error: unknown): string | undefined {
  const storageFailure = classifyGatewayStorageFailure(error);
  const failover = describeFailoverError(error);
  const notice =
    error instanceof ProjectCloneError
      ? error.message
      : storageFailure === "SQLITE_BUSY" || storageFailure === "SQLITE_LOCKED"
        ? "The request was interrupted because OpenClaw storage is busy."
        : (resolveChatSendStorageErrorMessage(error) ??
          renderAgentHarnessPreflightUserMessage(error, { audience: "desktop" }) ??
          renderFailoverCodeUserCopy(failover.code, failover.reason));
  return notice?.split(/(?<=[.!?])\s+|\r?\n/u, 1)[0];
}

function formatChatSendError(error: unknown): string {
  if (error instanceof MessageInjectionAuthorityError) {
    return error.message;
  }
  if (error instanceof DispatchSessionRefreshRequiredError) {
    return `${SESSION_REFRESH_GUIDANCE}\n\n${String(error)}`;
  }
  const failover = describeFailoverError(error);
  return (
    resolveStateContentionPresentation(error)?.errorMessage ??
    resolveChatSendStorageErrorMessage(error) ??
    renderAgentHarnessPreflightUserMessage(error) ??
    renderFailoverCodeUserCopy(failover.code, failover.reason) ??
    String(error)
  );
}

type ChatSendJobAdmission = Pick<
  AdmittedChatSend,
  "activeRunAbort" | "cleanupAdmittedRun" | "lifecycleGeneration"
> &
  Partial<Pick<AdmittedChatSend, "initialSessionEntry" | "recordFailureNotice">>;

function captureChatFailureGuard(
  admission: ChatSendJobAdmission,
  runId: string,
  context: GatewayRequestContext,
) {
  const isSourceCurrent = captureChatAbortRegistrationGuard([
    { runId, entry: admission.activeRunAbort.entry },
  ]);
  const assertCommitAllowed = () => {
    if (!isSourceCurrent()) {
      throw new Error("Chat input was replaced before its failure could be persisted");
    }
  };
  const recordInputFailure = async (
    recorder: Partial<Pick<UserTurnTranscriptRecorder, "getAdmissionReceipt">>,
    pendingInput?: SessionPendingInputReceipt,
  ) => {
    const input = recorder.getAdmissionReceipt?.() ?? pendingInput;
    if (!input) {
      return;
    }
    try {
      await recordFailedSessionInput(
        input,
        runId,
        admission.lifecycleGeneration,
        assertCommitAllowed,
      );
    } catch (error) {
      context.logGateway.warn(`Failed to record chat input failure: ${formatForLog(error)}`);
    }
  };
  return { isSourceCurrent, assertCommitAllowed, recordInputFailure };
}

export async function handleChatSendSetupError(params: {
  cacheResult?: boolean;
  recording?: boolean;
  committedInput?: {
    sessionId: string;
    lifecycleRevision?: string;
    recorder: Pick<UserTurnTranscriptRecorder, "getAdmissionReceipt">;
  };
  admission: ChatSendJobAdmission;
  context: GatewayRequestContext;
  error: unknown;
  respond: RespondFn;
  session: Pick<PreparedChatSendSession, "agentId" | "clientRunId" | "sessionKey">;
}): Promise<void> {
  const { cleanupAdmittedRun, lifecycleGeneration } = params.admission;
  const { agentId, clientRunId, sessionKey } = params.session;
  const hidden = getAgentRunContext(clientRunId)?.projectSessionMessages === false;
  if (params.error instanceof ExpectedProfileMismatchError) {
    cleanupAdmittedRun();
    clearAgentRunContext(clientRunId, lifecycleGeneration);
    params.context.removeChatRun(clientRunId, clientRunId, sessionKey);
    params.respond(false, undefined, params.error.error);
    return;
  }
  const errorMessage = formatChatSendError(params.error);
  const errorKind = resolveStateContentionPresentation(params.error)?.errorKind;
  const restart =
    resolveAgentRunErrorLifecycleFields(params.error, undefined).stopReason === "restart";
  const failureDisposition = restart
    ? "client-retry"
    : classifyAcceptedChatSendFailure({
        error: params.error,
        phase: "pre-ack",
      });
  if (
    params.committedInput &&
    failureDisposition !== "client-retry" &&
    getAgentRunContext(clientRunId)?.projectSessionLifecycle !== false
  ) {
    const endedAt = Date.now();
    const { recorder, ...writer } = params.committedInput;
    const guard = captureChatFailureGuard(params.admission, clientRunId, params.context);
    await guard.recordInputFailure(recorder);
    try {
      await persistGatewaySessionLifecycleEvent({
        sessionKey,
        agentId,
        expectedWriter: { runId: clientRunId, ...writer },
        assertCommitAllowed: guard.assertCommitAllowed,
        event: {
          runId: clientRunId,
          sessionId: writer.sessionId,
          lifecycleGeneration,
          ts: endedAt,
          controlUiVisible:
            params.admission.activeRunAbort.entry.adapter.unreadVisible ??
            params.admission.activeRunAbort.entry.adapter.controlUiVisible,
          data: {
            phase: "error",
            startedAt: getRpcSourceStartedAt(params.admission.activeRunAbort.entry),
            endedAt,
            error: errorMessage,
            errorKind,
            ...(params.error instanceof DispatchSessionRefreshRequiredError
              ? { sessionRefreshRequired: true }
              : {}),
          },
        },
      });
      emitSessionsChanged(params.context, { sessionKey, agentId, reason: "chat.setup-error" });
    } catch (persistError) {
      params.context.logGateway.warn(
        `webchat session lifecycle persist failed after setup error: ${formatForLog(persistError)}`,
      );
    }
  }
  cleanupAdmittedRun();
  clearAgentRunContext(clientRunId, lifecycleGeneration);
  params.context.removeChatRun(clientRunId, clientRunId, sessionKey);
  if (params.recording && !params.committedInput) {
    if (
      params.error instanceof Error &&
      params.error.message === ACTIVE_LEAF_CHANGED_ERROR_REASON
    ) {
      return respondChatSendAdmissionError(params.error, params.respond);
    }
    if (classifyGatewayStorageFailure(params.error) === "session_actor_reconciliation") {
      params.respond(false, undefined, errorShapeFromError(ErrorCodes.UNAVAILABLE, params.error));
      return;
    }
  }
  const error =
    params.error instanceof SessionMutationAuthorizationChangedError
      ? params.error.error
      : params.error instanceof SessionGoalOperationError
        ? errorShape(ErrorCodes.INVALID_REQUEST, params.error.message, {
            details: { code: "GOAL_OPERATION_REJECTED", reason: params.error.code },
          })
        : errorShapeFromError(ErrorCodes.UNAVAILABLE, params.error, {
            message: errorMessage,
            ...(failureDisposition === "client-retry"
              ? { retryable: true, retryAfterMs: 250 }
              : {}),
          });
  const payload = { runId: clientRunId, status: "error" as const, summary: errorMessage };
  if (params.cacheResult !== false && failureDisposition !== "client-retry") {
    setGatewayDedupeEntry({
      dedupe: params.context.dedupe,
      key: `chat:${clientRunId}`,
      session: captureAgentJobSession({
        ...getRpcSourceIdentity(params.admission.activeRunAbort.entry),
        lifecycleGeneration: getRpcSourceLifecycleGeneration(params.admission.activeRunAbort.entry),
      }),
      entry: { ts: Date.now(), ok: false, payload, error },
    });
  }
  params.respond(false, payload, error, { runId: clientRunId, error: formatForLog(params.error) });
  if (!hidden && failureDisposition !== "client-retry") {
    broadcastChatError({
      terminalEntry: params.admission.activeRunAbort.entry,
      context: params.context,
      runId: clientRunId,
      sessionKey,
      agentId,
      errorMessage,
      errorKind,
    });
  }
}

export function createChatSendDispatchErrorLifecycle(params: {
  admission: ChatSendJobAdmission;
  context: GatewayRequestContext;
  isAgentRunStarted: () => boolean;
  isQueuedFollowupEnqueued: () => boolean;
  hasObservedSideEffects?: () => boolean;
  isReplyDispatchRun?: () => boolean;
  injectionDisposition?: ReturnType<typeof createChatSendInjectionDisposition>;
  persistUserTurnTranscript: () => Promise<unknown>;
  pendingInput?: SessionPendingInputReceipt;
  session: Pick<
    PreparedChatSendSession,
    "agentId" | "cfg" | "clientRunId" | "now" | "rawSessionKey" | "sessionKey" | "storePath"
  > &
    Partial<Pick<PreparedChatSendSession, "entry">>;
  userTurnRecorder: Pick<
    UserTurnTranscriptRecorder,
    | "hasPersisted"
    | "isBlocked"
    | "getPendingInputMessage"
    | "isPendingInputConsumed"
    | "relinquishPendingInput"
  > &
    Partial<Pick<UserTurnTranscriptRecorder, "getAdmissionReceipt">>;
}) {
  const {
    admission,
    context,
    isQueuedFollowupEnqueued,
    persistUserTurnTranscript,
    session,
    userTurnRecorder,
  } = params;
  const { activeRunAbort, cleanupAdmittedRun, lifecycleGeneration } = admission;
  const { agentId, clientRunId, now, sessionKey } = session;
  const { isSourceCurrent, assertCommitAllowed, recordInputFailure } = captureChatFailureGuard(
    admission,
    clientRunId,
    context,
  );
  const captureJobSession = () =>
    captureAgentJobSession({
      ...getRpcSourceIdentity(activeRunAbort.entry),
      lifecycleGeneration: getRpcSourceLifecycleGeneration(activeRunAbort.entry),
    });
  const visibility = getAgentRunContext(clientRunId);
  const hidden = visibility?.projectSessionMessages === false;
  const suppressLifecycle = visibility?.projectSessionLifecycle === false;
  let abortedDispatchMarker: ChatAbortMarker | undefined;
  let pendingDispatchLifecycleError: PendingDispatchLifecycleError | undefined;
  let persistDispatchErrorUserTurn: (() => Promise<void>) | undefined;
  let publishDispatchError: (() => void) | undefined;
  const classifyFailure = (error: unknown): AcceptedChatSendFailureDisposition =>
    params.injectionDisposition?.isRefused()
      ? "reconcile"
      : classifyAcceptedChatSendFailure({
          error,
          phase: "post-ack",
          executionStarted: params.isAgentRunStarted(),
          sideEffectsObserved: params.hasObservedSideEffects?.(),
        });

  const broadcastError = (
    error: Pick<
      Parameters<typeof broadcastChatError>[0],
      "errorMessage" | "errorDetail" | "errorKind" | "stopReason"
    >,
    cancelled = error.stopReason === "restart",
  ) => {
    if (
      !hidden &&
      (params.isReplyDispatchRun?.() ||
        activeRunAbort.entry.adapter.chatErrorDispatchOwned === true ||
        activeRunAbort.entry.adapter.terminalOutcomeObserved !== true)
    ) {
      if (cancelled) {
        broadcastChatTerminal({
          terminalEntry: activeRunAbort.entry,
          context,
          runId: clientRunId,
          sessionKey,
          agentId,
          state: "aborted",
          stopReason: error.stopReason,
        });
      } else {
        broadcastChatError({
          terminalEntry: activeRunAbort.entry,
          context,
          runId: clientRunId,
          sessionKey,
          agentId,
          errorDetail: activeRunAbort.entry.adapter.terminalErrorDetail,
          ...error,
        });
      }
    }
  };

  const recordCommittedFailure = async () => {
    if (!suppressLifecycle) {
      await recordInputFailure(userTurnRecorder, params.pendingInput);
    }
  };

  const handleError = async (dispatchError: unknown) => {
    let err = dispatchError;
    const signal = activeRunAbort.controller.signal;
    try {
      await params.injectionDisposition?.settleRefusal();
    } catch (settlementError) {
      if (settlementError !== signal.reason || !isAgentRunResetAbortReason(settlementError)) {
        err = new AggregateError([err, settlementError], "Refused input custody could not settle");
      }
    }
    const notices = resolveChatSendErrorNotices(err);
    const errorMessage = notices.summaryAsTitle ? notices.notice : formatChatSendError(err);
    const errorKind = resolveStateContentionPresentation(err)?.errorKind;
    const queuedFollowupEnqueued = isQueuedFollowupEnqueued();
    if (queuedFollowupEnqueued) {
      context.logGateway.warn(
        `webchat dispatch failed after followup queue admission: ${formatForLog(err)}`,
      );
      return;
    }

    if (activeRunAbort.entry.adapter.terminalOutcomeObserved === true) {
      await waitForChatAbortTerminalPersistence(activeRunAbort.entry).catch((error: unknown) => {
        context.logGateway.warn(
          `webchat terminal lifecycle settlement failed: ${formatForLog(error)}`,
        );
      });
    }

    const signalTermination = resolveAgentRunErrorLifecycleFields(signal.reason, undefined);
    const reset = isAgentRunResetAbortReason(signal.reason);
    const resetInterruptedDispatch =
      isAgentRunResetAbortReason(err) ||
      (reset &&
        !(err instanceof AggregateError) &&
        ((err instanceof Error && err.name === "AbortError" && err.cause === signal.reason) ||
          readOperatorAuthorityFailure(err)?.operatorAuthorityReason === "closure-released"));
    const terminationFields =
      signalTermination.stopReason && (!reset || resetInterruptedDispatch)
        ? signalTermination
        : resolveAgentRunErrorLifecycleFields(err, undefined);
    const abortedAtDispatchReject = signal.aborted;
    const abortMarkerAtDispatchReject = context.chatRunState.runs.get(clientRunId)?.abortMarker;
    const agentTerminalOwnedAtDispatchReject =
      activeRunAbort.entry.adapter.terminalOutcomeObserved === true;

    if (abortedAtDispatchReject && abortMarkerAtDispatchReject !== undefined) {
      abortedDispatchMarker = abortMarkerAtDispatchReject;
      context.logGateway.warn(
        `chat.send post-dispatch threw after abort for runId=${clientRunId}: ${formatForLog(err)}`,
      );

      const shouldPersistUserTurn =
        !userTurnRecorder.hasPersisted() && !userTurnRecorder.isBlocked();
      if (shouldPersistUserTurn) {
        try {
          await persistUserTurnTranscript();
        } catch (transcriptError: unknown) {
          context.logGateway.warn(
            `webchat user transcript update failed after abort: ${formatForLog(transcriptError)}`,
          );
        }
      }
      return;
    }

    context.chatRunState.deleteAbortMarker(clientRunId);
    const replayPendingInput =
      terminationFields.stopReason === "restart" &&
      userTurnRecorder.getPendingInputMessage?.() !== undefined &&
      !userTurnRecorder.isPendingInputConsumed?.();
    if (replayPendingInput) {
      userTurnRecorder.relinquishPendingInput?.();
    }
    activeRunAbort.cleanup();

    persistDispatchErrorUserTurn =
      replayPendingInput || userTurnRecorder.hasPersisted() || userTurnRecorder.isBlocked()
        ? undefined
        : async () => {
            await persistUserTurnTranscript();
          };
    if (
      !suppressLifecycle &&
      abortMarkerAtDispatchReject === undefined &&
      !agentTerminalOwnedAtDispatchReject
    ) {
      pendingDispatchLifecycleError = {
        allowUnstartedFailure: !params.isAgentRunStarted() ? true : undefined,
        terminationFields,
        endedAt: Date.now(),
        error: notices.summaryAsTitle ? String(err) : errorMessage,
        errorKind,
        ...notices,
        sessionId: getRpcSourceIdentity(activeRunAbort.entry).sessionId,
        lifecycleRevision:
          session.entry?.lifecycleRevision ?? admission.initialSessionEntry?.lifecycleRevision,
        startedAt: getRpcSourceStartedAt(activeRunAbort.entry) ?? now,
      };
    }
    if (
      !agentTerminalOwnedAtDispatchReject ||
      params.isReplyDispatchRun?.() ||
      activeRunAbort.entry.adapter.chatErrorDispatchOwned === true
    ) {
      const cancelled =
        terminationFields.stopReason === "restart" ||
        (terminationFields.stopReason === "aborted" && resetInterruptedDispatch);
      if (agentTerminalOwnedAtDispatchReject && !cancelled && !terminationFields.aborted) {
        await recordCommittedFailure();
      }
      const publish = () => {
        if (!isSourceCurrent()) {
          return;
        }
        const error = errorShapeFromError(ErrorCodes.UNAVAILABLE, err, { message: errorMessage });
        setGatewayDedupeEntry({
          dedupe: context.dedupe,
          key: `chat:${clientRunId}`,
          session: captureJobSession(),
          entry: {
            ts: Date.now(),
            ok: cancelled,
            payload: cancelled
              ? buildAbortedChatSendPayload({
                  runId: clientRunId,
                  stopReason: terminationFields.stopReason,
                  endedAt: pendingDispatchLifecycleError?.endedAt ?? Date.now(),
                })
              : {
                  runId: clientRunId,
                  status: "error" as const,
                  summary: errorMessage,
                  ...terminationFields,
                },
            ...(cancelled ? {} : { error }),
          },
        });
        broadcastError(
          { errorMessage, errorKind, stopReason: terminationFields.stopReason },
          cancelled,
        );
      };
      if (pendingDispatchLifecycleError || params.isReplyDispatchRun?.()) {
        publishDispatchError = publish;
      } else {
        publish();
      }
    }
  };

  const persistLifecycleError = async (dispatchError: PendingDispatchLifecycleError) => {
    if (!dispatchError.terminationFields.aborted) {
      await recordCommittedFailure();
    }
    try {
      let failureNoticeRecorded = false;
      await persistGatewaySessionLifecycleEvent({
        sessionKey,
        ...(agentId ? { agentId } : {}),
        expectedWriter: {
          ...(dispatchError.allowUnstartedFailure ? { allowUnstartedFailure: true } : {}),
          runId: clientRunId,
          sessionId: dispatchError.sessionId,
          lifecycleRevision: dispatchError.lifecycleRevision,
        },
        assertCommitAllowed,
        recordFailureNotice: dispatchError.recordFailureNotice,
        onFailureNoticeRecorded: () => {
          failureNoticeRecorded = true;
        },
        event: {
          runId: clientRunId,
          sessionId: dispatchError.sessionId,
          lifecycleGeneration,
          ts: dispatchError.endedAt,
          controlUiVisible:
            activeRunAbort.entry.adapter.unreadVisible ??
            activeRunAbort.entry.adapter.controlUiVisible,
          data: {
            phase: "error",
            startedAt: dispatchError.startedAt,
            endedAt: dispatchError.endedAt,
            error: dispatchError.error,
            errorKind: dispatchError.errorKind,
            ...(dispatchError.sessionRefreshRequired ? { sessionRefreshRequired: true } : {}),
            ...(dispatchError.notice ? { errorNotice: dispatchError.notice } : {}),
            ...(dispatchError.summaryAsTitle ? { summaryAsTitle: true } : {}),
            ...(dispatchError.desktopNotice
              ? { desktopErrorNotice: dispatchError.desktopNotice }
              : {}),
            ...dispatchError.terminationFields,
            ...(dispatchError.allowUnstartedFailure &&
            dispatchError.terminationFields.stopReason === "aborted"
              ? { executionStarted: false }
              : {}),
          },
        },
      });
      if (
        dispatchError.recordFailureNotice !== false &&
        !failureNoticeRecorded &&
        !hidden &&
        !dispatchError.terminationFields.aborted
      ) {
        await admission.recordFailureNotice?.({
          runId: clientRunId,
          error: dispatchError.error,
          errorKind: dispatchError.errorKind,
          sessionRefreshRequired: dispatchError.sessionRefreshRequired,
          notice: dispatchError.notice,
          summaryAsTitle: dispatchError.summaryAsTitle,
          desktopNotice: dispatchError.desktopNotice,
        });
      }
      emitSessionsChanged(context, {
        sessionKey,
        ...(agentId ? { agentId } : {}),
        reason: "chat.dispatch-error",
      });
    } catch (persistErr: unknown) {
      context.logGateway.warn(
        `webchat session lifecycle persist failed after error: ${formatForLog(persistErr)}`,
      );
    }
  };

  let unstarted: ReturnType<typeof resolveChatSendErrorNotices> | undefined;
  const captureUnstartedFailure = (error: unknown): never => {
    unstarted = resolveChatSendErrorNotices(error);
    throw error;
  };

  const recordUnstartedFailure = async (failure: {
    error: string;
    notice?: string;
    recordFailureNotice?: false;
  }) => {
    if (suppressLifecycle) {
      return;
    }
    if (
      params.isAgentRunStarted() ||
      activeRunAbort.entry.adapter.projectSessionTerminalPersisted
    ) {
      return recordCommittedFailure();
    }
    await persistLifecycleError({
      allowUnstartedFailure: true,
      terminationFields: {},
      endedAt: Date.now(),
      ...failure,
      errorKind: resolveStateContentionPresentation(failure.error)?.errorKind,
      ...unstarted,
      notice: unstarted?.summaryAsTitle ? unstarted.notice : (failure.notice ?? unstarted?.notice),
      sessionId: getRpcSourceIdentity(activeRunAbort.entry).sessionId,
      lifecycleRevision:
        session.entry?.lifecycleRevision ?? admission.initialSessionEntry?.lifecycleRevision,
      startedAt: getRpcSourceStartedAt(activeRunAbort.entry) ?? now,
    });
  };

  const settleTerminalPersistence = async () => {
    if (params.isReplyDispatchRun?.() && activeRunAbort.entry) {
      await waitForChatAbortTerminalPersistence(activeRunAbort.entry).catch((error: unknown) => {
        context.logGateway.warn(
          `webchat terminal lifecycle settlement failed: ${formatForLog(error)}`,
        );
      });
    }
  };

  const finalize = async () => {
    await settleTerminalPersistence();
    const dispatchError = pendingDispatchLifecycleError;
    const clearRun = () => {
      if (
        !isQueuedFollowupEnqueued() &&
        (!params.isAgentRunStarted() || params.isReplyDispatchRun?.())
      ) {
        context.chatRunState.clearRun(clientRunId);
        context.agentRunSeq.delete(clientRunId);
      }
    };
    try {
      if (!dispatchError) {
        const abortMarker =
          abortedDispatchMarker ??
          (activeRunAbort.controller.signal.aborted
            ? context.chatRunState.runs.get(clientRunId)?.abortMarker
            : undefined);
        if (abortMarker) {
          const endedAt = chatAbortMarkerTimestampMs(abortMarker);
          setGatewayDedupeEntry({
            dedupe: context.dedupe,
            key: `chat:${clientRunId}`,
            session: captureJobSession(),
            entry: {
              ts: endedAt,
              ok: true,
              payload: buildAbortedChatSendPayload({
                runId: clientRunId,
                stopReason: activeRunAbort.entry.adapter.abortStopReason ?? "rpc",
                endedAt,
              }),
            },
          });
        }
        clearAgentRunContext(clientRunId, lifecycleGeneration);
        context.removeChatRun(clientRunId, clientRunId, sessionKey);
        return;
      }
      await persistDispatchErrorUserTurn?.().catch((transcriptErr: unknown) => {
        context.logGateway.warn(
          `webchat user transcript update failed after error: ${formatForLog(transcriptErr)}`,
        );
      });
      clearAgentRunContext(clientRunId, lifecycleGeneration);
      context.removeChatRun(clientRunId, clientRunId, sessionKey);
      await persistLifecycleError(dispatchError);
    } finally {
      try {
        publishDispatchError?.();
      } finally {
        clearRun();
        cleanupAdmittedRun();
      }
    }
  };

  return {
    broadcastError,
    captureUnstartedFailure,
    classifyFailure,
    finalize,
    handleError,
    recordCommittedFailure,
    recordUnstartedFailure,
    settleTerminalPersistence,
  };
}
