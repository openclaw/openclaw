import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { resolveSessionWorkStartError } from "../../config/sessions.js";
import { resolveRecordingDelivery } from "../../config/sessions/session-pending-input-withdrawal.js";
import { isSessionTranscriptProjectionUnavailableError } from "../../config/sessions/session-transcript-projection-error.js";
import { sameSessionTranscriptStorePath } from "../../config/sessions/transcript-store-identity.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { getRpcSourceForGateway } from "../../sessions/session-controller.rpc-sources.js";
import { sessionDeliveryChannel } from "../../utils/delivery-context.read.js";
import { setGatewayDedupeEntry } from "../agent-turn/agent-job.js";
import { createChatAbortOps } from "../chat-abort-ops.js";
import { readQueuedChatInputAdmission } from "../queued-chat-input-admission.js";
import { chatAbortMarkerTimestampMs, chatAbortPendingInputEndCause } from "../server-chat-state.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { tryResolveSessionCompatibilityOwnerAgentId } from "../session-request-agent.js";
import {
  buildAbortedChatSendPayload,
  readPreRegisteredRun,
  resolveChatAbortRequester,
} from "./chat-abort-authorization.js";
import { descendantAbortError } from "./chat-abort-descendants.js";
import type { ChatSessionAbortResult } from "./chat-abort-runtime.types.js";
import {
  respondChatSendAdmissionError,
  respondChatSessionRoutingChanged,
} from "./chat-send-admission-errors.js";
import type { ChatSendPreAdmissionParams } from "./chat-send-pre-admission.types.js";
import { readChatSendDedupeResponse } from "./chat-send-reservation.js";
import {
  chatSendRequestConflictError,
  compareChatSendSubmittedInput,
  matchesChatSendRetryComparison,
  readChatSendRetryComparison,
  respondRecordedChatSend,
  type ChatSendRetryComparison,
} from "./chat-send-retry-comparison.js";

type ChatSendRetryParams = Pick<
  ChatSendPreAdmissionParams,
  "assertCurrent" | "assertCurrentAsync" | "withCurrent" | "respond"
> & {
  request: Pick<
    ChatSendPreAdmissionParams["request"],
    | "requestIdentity"
    | "rawMessage"
    | "mentions"
    | "workContext"
    | "appContext"
    | "activeSteer"
    | "p"
  >;
  session: Pick<
    ChatSendPreAdmissionParams["session"],
    | "clientRunId"
    | "pendingChatSendKey"
    | "entry"
    | "agentId"
    | "sessionKey"
    | "storePath"
    | "readSource"
  >;
  context: Pick<
    ChatSendPreAdmissionParams["context"],
    "dedupe" | "chatRunState" | "resolveGatewayContext"
  >;
};

export function resolveChatSendRequestConflict(
  { request, session, context }: Omit<ChatSendRetryParams, "respond">,
  comparison?: ChatSendRetryComparison,
  ownPendingAttemptId?: string,
) {
  const entries = [
    context.dedupe.get(`chat:${session.clientRunId}`) ??
      context.chatRunState.runs.get(session.clientRunId)?.abortMarker?.unadmitted?.response,
    context.dedupe.get(session.pendingChatSendKey),
  ];
  if (
    entries.some(
      (entry) =>
        entry?.requestIdentity !== undefined && entry.requestIdentity !== request.requestIdentity,
    )
  ) {
    return chatSendRequestConflictError();
  }
  const ownPendingAttempt =
    ownPendingAttemptId !== undefined &&
    readPreRegisteredRun({
      key: session.pendingChatSendKey,
      entry: entries[1],
    })?.payload.attemptId === ownPendingAttemptId;
  const retryEntries = ownPendingAttempt ? entries.slice(0, 1) : entries;
  const knownRetry =
    comparison?.submitted !== undefined ||
    retryEntries.some(Boolean) ||
    context.chatRunState.hasAbortMarker(session.clientRunId) ||
    (!ownPendingAttempt &&
      getRpcSourceForGateway(session.clientRunId, context.resolveGatewayContext));
  if (!knownRetry) {
    return undefined;
  }
  if (
    !request.activeSteer &&
    comparison &&
    !comparison.submitted &&
    request.requestIdentity !== undefined &&
    retryEntries.some((entry) => entry?.requestIdentity === request.requestIdentity)
  ) {
    return undefined;
  }
  const mismatch = compareChatSendSubmittedInput(request, session, comparison);
  return mismatch
    ? chatSendRequestConflictError(mismatch === "unverifiable", request.activeSteer !== undefined)
    : undefined;
}

export function prepareChatSendRetryComparison(
  params: Omit<ChatSendRetryParams, "respond">,
  ownPendingAttemptId?: string,
): Promise<ChatSendRetryComparison> | undefined {
  try {
    resolveChatSendRequestConflict(params, undefined, ownPendingAttemptId);
    return undefined;
  } catch (error) {
    if (!isSessionTranscriptProjectionUnavailableError(error)) {
      throw error;
    }
    return readChatSendRetryComparison(params.session);
  }
}

export async function consumeChatSendCurrent<T>(
  params: Pick<ChatSendPreAdmissionParams, "assertCurrent" | "assertCurrentAsync" | "withCurrent">,
  consume: () => T,
): Promise<T> {
  const invoke = () => {
    params.assertCurrent?.();
    return consume();
  };
  if (params.withCurrent) {
    return params.withCurrent(invoke);
  }
  if (params.assertCurrentAsync) {
    await params.assertCurrentAsync();
  }
  return invoke();
}

async function respondPreparedChatSendRetry(
  params: ChatSendRetryParams,
  readRecordedInput = false,
): Promise<boolean> {
  try {
    const pending =
      prepareChatSendRetryComparison(params) ??
      (readRecordedInput ? readChatSendRetryComparison(params.session) : undefined);
    const comparison = pending ? await pending : undefined;
    return await consumeChatSendCurrent(params, () => respondChatSendRetry(params, comparison));
  } catch (error) {
    if (!isSessionTranscriptProjectionUnavailableError(error)) {
      throw error;
    }
    respondChatSendAdmissionError(error, params.respond);
    return true;
  }
}

export function respondChatSendRetry(
  params: ChatSendRetryParams,
  comparison?: ChatSendRetryComparison,
): boolean {
  params.assertCurrent?.();
  const { session, context, respond } = params;
  const { clientRunId, pendingChatSendKey } = session;
  const conflict = resolveChatSendRequestConflict(params, comparison);
  if (conflict) {
    respond(false, undefined, conflict);
    return true;
  }
  if (params.request.activeSteer && comparison?.submitted) {
    const receipt = comparison.completion?.activeSteer;
    const live = getRpcSourceForGateway(clientRunId, context.resolveGatewayContext);
    respond(
      true,
      {
        inputId: clientRunId,
        runId: params.request.activeSteer.runId,
        status: receipt?.status ?? (live ? "in_flight" : "indeterminate"),
        ...(receipt?.reason ? { reason: receipt.reason } : {}),
        ...(comparison.messageSeq ? { messageSeq: comparison.messageSeq } : {}),
        receiptPersisted: receipt !== undefined,
      },
      undefined,
      { cached: true, runId: clientRunId },
    );
    return true;
  }
  const marker = context.chatRunState.runs.get(clientRunId)?.abortMarker;
  const abortMarker =
    marker?.unadmitted &&
    context.dedupe.has(pendingChatSendKey) &&
    !context.dedupe.has(`chat:${clientRunId}`)
      ? undefined
      : marker;
  const endCause =
    comparison?.state === "cancelled"
      ? (comparison.endCause ?? "unknown (legacy cancellation)")
      : comparison?.source === "transcript"
        ? undefined
        : chatAbortPendingInputEndCause(abortMarker, session);
  if (endCause) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        `Chat input was cancelled: ${endCause}. Use a new message ID to send again.`,
        {
          details: { reason: "chat-input-cancelled", endCause },
        },
      ),
    );
    return true;
  }
  const stopped = abortMarker?.unadmitted;
  const cached =
    readChatSendDedupeResponse(context.dedupe, clientRunId) ??
    (!context.dedupe.has(`chat:${clientRunId}`) ? stopped?.response : undefined);
  if (cached && comparison?.state !== "queued") {
    if (
      stopped?.response === cached &&
      params.request.p.requireIdle &&
      params.request.requestIdentity === cached.requestIdentity &&
      comparison &&
      !comparison.submitted &&
      matchesChatSendRetryComparison(session, comparison) &&
      session.agentId === stopped.chat.agentId &&
      session.storePath === stopped.chat.storePath &&
      session.sessionKey === stopped.chat.sessionKey &&
      stopped.view.matches(session.entry) &&
      !context.dedupe.has(pendingChatSendKey) &&
      !getRpcSourceForGateway(clientRunId, context.resolveGatewayContext)
    ) {
      if (params.request.p.retryAbortedAttempt === stopped.attemptId) {
        return false;
      }
      respond(
        true,
        { ...asOptionalRecord(cached.payload), retryAbortedAttempt: stopped.attemptId },
        undefined,
        { cached: true },
      );
      return true;
    }
    const error =
      !params.request.activeSteer &&
      !cached.ok &&
      cached.error?.code === ErrorCodes.UNAVAILABLE &&
      comparison?.completion?.status === "error" &&
      !comparison.completion.activeSteer
        ? {
            ...cached.error,
            details: {
              ...asOptionalRecord(cached.error.details),
              reason: "chat-input-failed",
            },
          }
        : cached.error;
    respond(cached.ok, cached.payload, error, { cached: true });
    return true;
  }
  if (abortMarker !== undefined && comparison?.state !== "queued") {
    const abortedAt = chatAbortMarkerTimestampMs(abortMarker);
    const payload = buildAbortedChatSendPayload({ runId: clientRunId, endedAt: abortedAt });
    setGatewayDedupeEntry({
      dedupe: context.dedupe,
      key: `chat:${clientRunId}`,
      entry: { ts: abortedAt, ok: true, payload },
    });
    respond(true, payload, undefined, { cached: true, runId: clientRunId });
    return true;
  }
  const accepted = context.dedupe.get(`chat:${clientRunId}`);
  const inputAccepted = accepted?.effectAccepted === true;
  const pending = readPreRegisteredRun({
    key: pendingChatSendKey,
    entry: context.dedupe.get(pendingChatSendKey),
  });
  const preparing = pending || getRpcSourceForGateway(clientRunId, context.resolveGatewayContext);
  if (inputAccepted || (preparing && comparison?.submitted)) {
    respond(true, { runId: clientRunId, status: "in_flight" as const }, undefined, {
      cached: true,
      runId: clientRunId,
    });
    return true;
  }
  if (preparing) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, "Chat input is being admitted; retry the same request.", {
        retryable: true,
      }),
      { sessionKey: session.sessionKey },
    );
    return true;
  }
  if (comparison?.submitted) {
    const queued = readQueuedChatInputAdmission(clientRunId)?.target;
    if (
      !params.request.p.retryAbortedAttempt &&
      comparison.source === "pending" &&
      queued?.agentId === session.agentId &&
      (queued.storePath === session.storePath ||
        sameSessionTranscriptStorePath(queued.storePath, session.readSource?.path)) &&
      queued.sessionKey === session.sessionKey &&
      queued.sessionId === session.entry?.sessionId
    ) {
      return false;
    }
    respondRecordedChatSend(respond, clientRunId, comparison);
    return true;
  }
  if (params.request.p.retryAbortedAttempt && (comparison || !session.entry?.sessionId)) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        "The stopped attempt can no longer be confirmed. Check the conversation before retrying.",
      ),
    );
    return true;
  }
  return false;
}

export async function runChatSendPreAdmission(
  params: ChatSendPreAdmissionParams,
): Promise<boolean> {
  const { request, session, respond, context, client } = params;
  const { stopCommand } = request;
  const {
    cfg,
    entry,
    sessionKey,
    rawSessionKey,
    selectedAgent,
    clientRunId,
    storePath,
    sessionRoutingChanged,
  } = session;

  let alreadyAdmitted = false;
  if (request.p.recordingAttempt) {
    const refuse = () => {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Unable to check delivery for this recording. Refresh this tab.",
        ),
      );
      return false;
    };
    if (
      !entry ||
      sessionKey !== request.p.sessionKey ||
      session.agentId !== request.p.agentId ||
      !request.targetPrecondition?.matches(entry)
    ) {
      return refuse();
    }
    const decision = await resolveRecordingDelivery(
      chatRef(session),
      entry.sessionId,
      clientRunId,
      false,
      () => params.assertCurrent?.(),
    );
    alreadyAdmitted = decision === "accepted" || decision === "queued";
    if (decision !== "fresh" && !alreadyAdmitted) {
      return refuse();
    }
  }
  const consumeNewDispatchDecision = () => {
    if (sessionRoutingChanged(cfg)) {
      respondChatSessionRoutingChanged(respond);
      return false;
    }
    const archivedSessionError = resolveSessionWorkStartError(sessionKey, entry, {
      allowPendingWorkspace: true,
      providerReviewAcknowledgment: request.providerReviewAcknowledgment,
      runId: clientRunId,
    });
    if (archivedSessionError) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, archivedSessionError));
      return false;
    }
    return true;
  };
  const consumeInitialDecision = () => {
    const sendPolicy = resolveSendPolicy({
      cfg,
      entry,
      sessionKey,
      channel: sessionDeliveryChannel(entry),
      chatType: entry?.chatType,
    });
    if (sendPolicy === "deny") {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "send blocked by session policy"),
      );
      return false;
    }
    try {
      if (respondChatSendRetry(params)) {
        return false;
      }
    } catch (error) {
      if (!isSessionTranscriptProjectionUnavailableError(error)) {
        throw error;
      }
    }
    return true;
  };
  if (
    !(stopCommand
      ? consumeInitialDecision()
      : await consumeChatSendCurrent(params, consumeInitialDecision))
  ) {
    return false;
  }

  if (stopCommand) {
    const stopRequester = resolveChatAbortRequester(
      client,
      params.sessionMutationAuthorization,
      params.sessionMutationAuthorization?.assertCurrent,
    );

    const stopStorePath = session.readSource?.path ?? storePath;
    const guard: { failure?: { error: unknown } } = {};
    const assertCurrent = () => {
      if (guard.failure) {
        throw guard.failure.error;
      }
      try {
        params.assertCurrent?.();
      } catch (error) {
        guard.failure = { error };
        throw error;
      }
    };
    let res: ChatSessionAbortResult;
    try {
      const { abortChatRunsForSessionKeyWithPartials } = await import("./chat-abort-runtime.js");
      if (await respondPreparedChatSendRetry(params, true)) {
        return false;
      }
      if (sessionRoutingChanged(cfg)) {
        respondChatSessionRoutingChanged(respond);
        return false;
      }
      assertCurrent();
      res = await abortChatRunsForSessionKeyWithPartials({
        context,
        ops: createChatAbortOps(context),
        sessionKey,
        sessionKeyAliases: sessionKey === rawSessionKey ? undefined : [rawSessionKey],
        agentId: selectedAgent.agentId,
        sessionId: entry?.sessionId,
        requiredSessionId: request.targetPrecondition?.requiredSessionId,
        session: {
          ok: true,
          value: {
            cfg,
            storePath: stopStorePath,
            entry,
            canonicalKey: sessionKey,
            agentId: session.agentId,
          },
        },
        defaultAgentId: tryResolveSessionCompatibilityOwnerAgentId(cfg, sessionKey),
        stopReason: "stop",
        diagnosticReason: "stop",
        requester: stopRequester,
        stopSource: "channel-user",
        controllerTargets: [
          captureSessionTarget({
            storeScope: storePath,
            sessionKey,
            aliases: [rawSessionKey],
            agentId: selectedAgent.agentId,
            incarnation: entry?.sessionId,
          }),
        ],
        hookContext: {
          sessionKey,
          sessionEntry: entry,
          sessionId: entry?.sessionId,
          commandSource: "gateway:chat.send",
          senderId: stopRequester.deviceId ?? stopRequester.connId,
        },
        assertCurrent,
        cascadeDescendants: true,
        announceRunStopped: true,
      });
      assertCurrent();
    } catch (error) {
      const admissionError = guard.failure ? guard.failure.error : error;
      const reportedError =
        guard.failure && error instanceof AggregateError && error.cause instanceof Error
          ? error.cause
          : error;
      if (admissionError instanceof SessionMutationAuthorizationChangedError) {
        throw reportedError instanceof SessionMutationAuthorizationChangedError
          ? reportedError
          : new SessionMutationAuthorizationChangedError({
              ...admissionError.error,
              message:
                reportedError instanceof Error ? reportedError.message : admissionError.message,
            });
      }
      respondChatSendAdmissionError(admissionError, (ok, payload, failure) => {
        respond(
          ok,
          payload,
          failure && reportedError instanceof Error && reportedError.cause === admissionError
            ? { ...failure, message: reportedError.message }
            : failure,
        );
      });
      return false;
    }
    const error = res.unauthorized
      ? errorShape(ErrorCodes.INVALID_REQUEST, "unauthorized")
      : (res.error ?? descendantAbortError(res.descendants, "Session"));
    if (error) {
      respond(false, undefined, error);
      return false;
    }
    const payload = { ok: true, aborted: res.aborted, runIds: res.runIds };
    setGatewayDedupeEntry({
      dedupe: context.dedupe,
      key: `chat:${clientRunId}`,
      entry: { ts: Date.now(), ok: true, payload, requestIdentity: request.requestIdentity },
    });
    respond(true, payload);
    return false;
  }

  if (await respondPreparedChatSendRetry(params, true)) {
    return false;
  }

  if (alreadyAdmitted) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        "Recording already admitted. Check delivery before continuing.",
      ),
    );
    return false;
  }
  return consumeChatSendCurrent(params, consumeNewDispatchDecision);
}
