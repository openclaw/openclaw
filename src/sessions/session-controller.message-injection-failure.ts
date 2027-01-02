import {
  collectErrorGraphCandidates,
  readErrorCauses,
  toErrorObject,
} from "@openclaw/normalization-core/error-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  QuestionAnswerUnconfirmedError,
  QuestionDispatchRefusedError,
  QuestionDispatchUnsupportedError,
} from "../agents/harness/gateway-question-dispatch.js";
import {
  MessageInjectionAcceptedUnconfirmedError,
  MessageInjectionAuthorityError,
  MessageInjectionPolicyMismatchError,
  MessageInjectionTargetUnavailableError,
  MessageInjectionWithdrawnError,
} from "../auto-reply/reply/message-injection-authority.js";
import { SessionPendingInputCustodyError } from "../config/sessions/session-pending-input-custody-error.js";
import { isDiskFull } from "../config/sessions/storage-wait.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { promptInputMedia } from "../media/prompt-image-input.js";
import type {
  ReplyBackendHandle,
  ReplyBackendQueueMessageMismatch,
  ReplyMessageInjectionOptions,
  ReplyMessageInjectionOutcome,
} from "./session-controller.contracts.js";

export function resolveReplyBackendQueueMessageMismatch(
  backend: Pick<
    ReplyBackendHandle,
    | "messageInjectionV2"
    | "sourceReplyDeliveryMode"
    | "terminalReplyExpectation"
    | "supportsUserReplyPromotion"
    | "supportsQueueMessageAudio"
    | "supportsQueueMessageImages"
    | "taskSuggestionDeliveryMode"
    | "toolAuthorityFingerprint"
    | "runId"
  >,
  options?: ReplyMessageInjectionOptions,
  authority?: {
    toolAuthorityFingerprint?: string;
    directTurn?: boolean;
    offeringReminders?: boolean;
    fromChatWindow?: true;
  },
): ReplyBackendQueueMessageMismatch | "guarded_injection_unsupported" | undefined {
  if (options?.currentInboundContext?.consumeForSubmission && !backend.messageInjectionV2) {
    return "guarded_injection_unsupported";
  }
  if (options?.isInboundUserMessage === true) {
    const runContext = backend.runId ? getAgentRunContext(backend.runId) : undefined;
    if (
      (runContext?.replyOwnedByPeerSession === true &&
        !(
          runContext.peerRunJoinable &&
          options.mayJoinPeerRun &&
          backend.supportsUserReplyPromotion
        )) ||
      (runContext?.isControlUiVisible === false && runContext.projectSessionMessages === false)
    ) {
      return "input_visibility_mismatch";
    }
    const activeFingerprint = normalizeOptionalString(
      backend.toolAuthorityFingerprint ?? authority?.toolAuthorityFingerprint,
    );
    const incomingFingerprint = normalizeOptionalString(options.toolAuthorityFingerprint);
    if (!activeFingerprint || !incomingFingerprint || activeFingerprint !== incomingFingerprint) {
      return "tool_authority_mismatch";
    }
  }
  if (
    options?.terminalReplyExpectation !== undefined &&
    options.terminalReplyExpectation !== (backend.terminalReplyExpectation ?? "required") &&
    !(
      options.isInboundUserMessage === true &&
      options.terminalReplyExpectation !== "optional" &&
      backend.supportsUserReplyPromotion === true
    )
  ) {
    return "reply_expectation_mismatch";
  }
  const media = promptInputMedia(options);
  if (media.audio && (authority?.directTurn || backend.supportsQueueMessageAudio !== true)) {
    return "audio_input_unsupported";
  }
  if (media.image && backend.supportsQueueMessageImages !== true) {
    return "image_input_unsupported";
  }
  if (
    options?.sourceReplyDeliveryMode === "message_tool_only" &&
    backend.sourceReplyDeliveryMode !== "message_tool_only"
  ) {
    return "source_reply_delivery_mode_mismatch";
  }
  if (
    options !== undefined &&
    Object.hasOwn(options, "taskSuggestionDeliveryMode") &&
    options?.taskSuggestionDeliveryMode !== backend.taskSuggestionDeliveryMode
  ) {
    return "task_suggestion_delivery_mode_mismatch";
  }
  if (
    authority?.offeringReminders === true &&
    options?.isInboundUserMessage === true &&
    authority.fromChatWindow !== true
  ) {
    return "typed_input_mismatch";
  }
  return undefined;
}

export function resolveReplyMessageInjectionFailure(
  error: unknown,
  params: { assertCurrent?: () => void; accepted: boolean },
): ReplyMessageInjectionOutcome | undefined {
  const { assertCurrent, accepted } = params;
  const candidates = collectErrorGraphCandidates(error, readErrorCauses);
  const unsupported = candidates.findLast(
    (candidate) => candidate instanceof QuestionDispatchUnsupportedError,
  );
  const unconfirmed = candidates.findLast(
    (candidate) =>
      candidate instanceof QuestionAnswerUnconfirmedError ||
      candidate instanceof MessageInjectionAcceptedUnconfirmedError,
  );
  if (unconfirmed) {
    return {
      status: "indeterminate",
      errorMessage: unconfirmed.message,
      diskFull: isDiskFull(error) || undefined,
    };
  }
  if (
    accepted &&
    !candidates.some((candidate) => candidate instanceof MessageInjectionWithdrawnError)
  ) {
    const sourceRefusal = candidates.findLast(
      (candidate) => candidate instanceof MessageInjectionAuthorityError,
    );
    const completionError = sourceRefusal?.cause instanceof Error ? sourceRefusal.cause : error;
    return {
      status: "indeterminate",
      errorMessage: toErrorObject(completionError, "Message injection completion failed").message,
      diskFull: isDiskFull(error) || undefined,
    };
  }
  try {
    assertCurrent?.();
  } catch (sourceError) {
    return {
      status: "failed",
      error: toErrorObject(sourceError, "The message source changed. Start a new turn to retry."),
    };
  }
  const targetUnavailable = candidates.findLast(
    (candidate) => candidate instanceof MessageInjectionTargetUnavailableError,
  );
  if (targetUnavailable) {
    return {
      status: "rejected",
      reason: "injection_unavailable",
      errorMessage: targetUnavailable.message,
      ...(targetUnavailable.runtimeReason
        ? { runtimeReason: targetUnavailable.runtimeReason }
        : {}),
    };
  }
  const policyMismatch = candidates.findLast(
    (candidate) => candidate instanceof MessageInjectionPolicyMismatchError,
  );
  if (policyMismatch) {
    return {
      status: "rejected",
      reason: "tool_authority_mismatch",
      errorMessage: policyMismatch.message,
    };
  }
  const refusal = candidates.findLast(
    (candidate) =>
      candidate instanceof MessageInjectionAuthorityError ||
      ((assertCurrent !== undefined || unsupported !== undefined) &&
        ((candidate instanceof QuestionDispatchRefusedError &&
          !(candidate instanceof QuestionDispatchUnsupportedError)) ||
          candidate instanceof SessionPendingInputCustodyError)),
  );
  if (unsupported && !refusal) {
    return { status: "rejected", reason: "injection_unavailable" };
  }
  const authorityError = refusal ?? unsupported;
  if (authorityError instanceof Error) {
    return {
      status: "failed",
      error:
        authorityError instanceof MessageInjectionAuthorityError &&
        authorityError.cause instanceof Error
          ? authorityError.cause
          : authorityError,
    };
  }
  return undefined;
}
