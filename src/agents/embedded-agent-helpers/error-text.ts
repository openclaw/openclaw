import { LOCAL_SERVICE_ERROR_CODE } from "@openclaw/ai/diagnostics";
import {
  formatReasoningDisabledError,
  REASONING_DISABLED_ERROR_CODE,
} from "@openclaw/llm-core/diagnostics";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  REPETITIVE_OUTPUT_ERROR_MESSAGE,
  TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE,
} from "../../../packages/agent-core/src/errors.js";
import { TOOL_REPEAT_LIMIT_CODE } from "../../../packages/agent-core/src/tool-repeat-guard.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { REPETITIVE_OUTPUT_ERROR_CODE, type AssistantHistoryMessage } from "../../llm/types.js";
import { isTerminalAssistantError } from "../../llm/utils/retry.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  CONTEXT_OVERFLOW_ERROR_MESSAGE,
  extractErrorHttpStatus,
  extractLeadingHttpStatus,
  formatGatewayCredentialError,
  formatProviderRefusalText,
  formatRawAssistantErrorForUi,
  formatRoleOrderingError,
  formatTransportErrorCopy,
  isGenericProviderInternalError,
  isKnownTransportErrorCode,
  parseApiErrorInfo,
} from "../../shared/assistant-error-format.js";
import { plainTextProviderRejection } from "../../shared/provider-rejection-text.js";
import { refusedProviderRoutePresentation } from "../../shared/provider-run-failure-presentation.js";
import {
  formatRunFailurePresentationText,
  HISTORY_SUMMARY_FAILED_MESSAGE,
} from "../../shared/run-failure-notice.js";
import {
  PROVIDER_SCHEMA_REJECTION_USER_TEXT,
  appendProviderErrorDetail,
  formatDataPolicyErrorCopy,
  renderAssistantFormatFailureCopy,
  renderAssistantRequestFailureCopy,
  renderModelLoadFailureCopy,
  renderSpecificProviderAccessFailureCopy,
} from "../failover/assistant-request-failure-copy.js";
import {
  failoverReasonFromClassification,
  isRefusedProviderRoute,
} from "../failover/classification-rules.js";
import {
  classifyFailoverSignal,
  isProviderCompletedErrorFinishReasonMessage,
  isTimeoutErrorMessage,
} from "../failover/classify.js";
import { resolveExecutionApprovalFailureMessage } from "../failover/message-patterns.js";
import { classifySpecificProviderAccessFailure } from "../failover/provider-access-failure.js";
import type { PreparedProviderFailoverOwner } from "../failover/provider-patterns.js";
import { TEMPORARY_AUTHORIZATION_COPY } from "../failover/temporary-authorization-copy.js";
import {
  ACCESS_PROGRAM_UNAVAILABLE_USER_TEXT,
  AUTH_INVALID_TOKEN_USER_TEXT,
  TLS_CERTIFICATE_ERROR_USER_TEXT,
  formatBillingErrorMessage,
  formatDiskSpaceErrorCopy,
  isInvalidStreamingEventOrderError,
  isLikelyHttpErrorText,
  isRawApiErrorPayload,
  isStreamingJsonParseError,
  renderRateLimitOrOverloadedCopy,
} from "../failover/user-copy.js";
import { MODEL_REQUEST_POLICY_DENIED_TEXT } from "../harness/errors.js";
import {
  formatSandboxToolPolicyBlockedMessage,
  type resolveSandboxRuntimeStatus,
} from "../sandbox/runtime-status.js";
import { buildAssistantFailoverSignal } from "./assistant-message-failures.js";
import { classifyProviderRuntimeFailureKind } from "./provider-runtime-failure.js";
const log = createSubsystemLogger("errors");
const TOOL_REPEAT_LIMIT_FALLBACK =
  "OpenClaw stopped this turn: the model repeated the same tool call too many times. Send a new message to continue.";
const sandboxToolPolicyAuditMessages = new WeakSet<AssistantHistoryMessage>();
export const GENERIC_ASSISTANT_ERROR_TEXT = "LLM request failed.";
export const SYNTHESIZED_TIMEOUT_ERROR_TEXT = "LLM request timed out.";
export const MODEL_NOT_FOUND_USER_TEXT =
  "This model was not found. Choose another model in the OpenClaw app.";
const RUNTIME_FAILURE_COPY: Partial<
  Record<ReturnType<typeof classifyProviderRuntimeFailureKind>, string>
> = {
  auth_refresh:
    "Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.",
  ...TEMPORARY_AUTHORIZATION_COPY,
  refresh_timeout:
    "Signing in took too long. Try again in a moment. If it keeps happening, sign in again under Models in the OpenClaw app.",
  callback_timeout:
    "Sign-in wasn't completed. Try signing in again. If asked for a link, paste the full link from your browser.",
  auth_scope:
    "This login doesn't have the access OpenClaw needs. Sign in again under Models in the OpenClaw app.",
  auth_html:
    "Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.",
  auth_invalid_token: AUTH_INVALID_TOKEN_USER_TEXT,
  upstream_html:
    "Couldn't reach the AI service. Try again in a moment. If it continues, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
  proxy:
    "Couldn't connect to the AI service. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
  tls_certificate: TLS_CERTIFICATE_ERROR_USER_TEXT,
  model_not_found: MODEL_NOT_FOUND_USER_TEXT,
};
const TOOL_CALL_INPUT_MISSING_RE =
  /tool_(?:use|call)\.(?:input|arguments).*?(?:field required|required)/i;
const TOOL_CALL_INPUT_PATH_RE =
  /messages\.\d+\.content\.\d+\.tool_(?:use|call)\.(?:input|arguments)/i;
type AssistantErrorTextOptions = {
  cfg?: OpenClawConfig;
  sessionKey?: string;
  agentId?: string;
  provider?: string;
  providerOwner?: PreparedProviderFailoverOwner;
  model?: string;
  authMode?: string;
  sandboxRuntime?: ReturnType<typeof resolveSandboxRuntimeStatus>;
};
type ClassifiedAssistantErrorFacts = ReturnType<typeof classifyAssistantErrorFacts>;

function classifyAssistantErrorFacts(
  msg: AssistantHistoryMessage,
  opts?: AssistantErrorTextOptions,
) {
  const nowMs = Date.now();
  const signal = buildAssistantFailoverSignal(msg, {
    provider: opts?.providerOwner?.id ?? opts?.provider,
    nowMs,
  });
  const providerPlugin = opts?.providerOwner ?? null;
  const classification = classifyFailoverSignal(signal, { providerPlugin });
  return {
    signal,
    provider: opts?.provider ?? msg.provider ?? opts?.providerOwner?.id,
    model: opts?.model ?? msg.model,
    reason: failoverReasonFromClassification(classification),
    status: signal.status ?? extractErrorHttpStatus(signal.message ?? "")?.code,
    providerRuntimeFailureKind: classifyProviderRuntimeFailureKind(signal, { providerPlugin }),
    storageFailure: classifyGatewayStorageFailure(msg),
    code: signal.code,
    rateLimitResetAt:
      signal.retryAfterMs === undefined
        ? undefined
        : asDateTimestampMs(nowMs + signal.retryAfterMs),
  };
}

// A typed transcript-continuation rejection is terminal for the turn: its own
// message is the user-facing copy. A serialized notice can still carry the
// rate-limited primary's failover facts, which would otherwise re-label this
// rejection as retryable rate-limit/overload copy.
function isTranscriptContinuationUnsupportedMsg(msg: AssistantHistoryMessage): boolean {
  return (
    msg.errorCode === TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE ||
    (msg.errorMessage ?? "").includes("cannot continue this turn after its completed tool calls")
  );
}
export function formatAssistantErrorText(
  msg: AssistantHistoryMessage,
  opts?: AssistantErrorTextOptions,
  facts?: ClassifiedAssistantErrorFacts,
): string | undefined {
  const raw = (msg.errorMessage ?? "").trim();
  if (msg.stopReason !== "error" && !raw) {
    return undefined;
  }
  if (isTranscriptContinuationUnsupportedMsg(msg)) {
    return raw;
  }
  if (msg.errorCode === "OPENAI_ACCESS_PROGRAM_UNAVAILABLE") {
    return ACCESS_PROGRAM_UNAVAILABLE_USER_TEXT;
  }
  const providerRefusalText = formatProviderRefusalText(msg);
  if (providerRefusalText) {
    return providerRefusalText;
  }
  const classifiedFacts = facts ?? classifyAssistantErrorFacts(msg, opts);
  if (classifiedFacts.storageFailure) {
    return renderAssistantRequestFailureCopy(classifiedFacts);
  }
  const {
    reason: failoverReason,
    status: formatStatus,
    providerRuntimeFailureKind,
  } = classifiedFacts;
  const specificAccessCopy = renderSpecificProviderAccessFailureCopy(
    classifySpecificProviderAccessFailure({
      message: raw,
      body: msg.errorBody,
      errorType: msg.errorType,
      code: msg.errorCode,
      status: formatStatus,
    }),
  );
  if (specificAccessCopy) {
    return specificAccessCopy;
  }
  const unknownTool =
    raw.match(/unknown tool[:\s]+["']?([a-z0-9_-]+)["']?/i) ??
    raw.match(/tool\s+["']?([a-z0-9_-]+)["']?\s+(?:not found|is not available)/i);
  if (unknownTool?.[1] && opts?.sandboxRuntime) {
    const audit = !sandboxToolPolicyAuditMessages.has(msg);
    const rewritten = formatSandboxToolPolicyBlockedMessage({
      cfg: opts?.cfg,
      sessionKey: opts?.sessionKey,
      agentId: opts?.agentId,
      toolName: unknownTool[1],
      preparedRuntimeStatus: opts.sandboxRuntime,
      audit,
    });
    if (rewritten) {
      if (audit) {
        sandboxToolPolicyAuditMessages.add(msg);
      }
      return rewritten;
    }
  }
  const diskSpaceCopy = formatDiskSpaceErrorCopy(raw);
  if (diskSpaceCopy) {
    return diskSpaceCopy;
  }
  const dataPolicyCopy = formatDataPolicyErrorCopy(raw);
  if (dataPolicyCopy) {
    return dataPolicyCopy;
  }
  if (providerRuntimeFailureKind === "interrupted") {
    return renderAssistantRequestFailureCopy(classifiedFacts);
  }
  const runtimeCopy = RUNTIME_FAILURE_COPY[providerRuntimeFailureKind];
  if (runtimeCopy) {
    return runtimeCopy;
  }
  if (failoverReason === "billing") {
    return formatBillingErrorMessage(
      opts?.provider,
      opts?.model ?? msg.model,
      opts?.authMode,
      msg.errorBody ?? raw,
    );
  }
  const transientCopy =
    failoverReason === "rate_limit" || failoverReason === "overloaded"
      ? renderRateLimitOrOverloadedCopy({
          ...classifiedFacts,
          reason: failoverReason,
          raw,
          locale: opts?.cfg?.ui?.prefs?.locale,
          timeZone: opts?.cfg?.agents?.defaults?.userTimezone,
        })
      : undefined;
  if (transientCopy) {
    return transientCopy;
  }

  if (failoverReason === "context_overflow") {
    return CONTEXT_OVERFLOW_ERROR_MESSAGE;
  }
  if (providerRuntimeFailureKind === "schema" && failoverReason && failoverReason !== "format") {
    return renderAssistantRequestFailureCopy(classifiedFacts);
  }
  const formatCopy = renderAssistantFormatFailureCopy(
    msg,
    failoverReason ?? (providerRuntimeFailureKind === "schema" ? "format" : undefined),
    { liveAssistant: true },
  );
  if (formatCopy && !formatCopy.startsWith("LLM request rejected:")) {
    return formatCopy;
  }

  if (isInvalidStreamingEventOrderError(raw)) {
    return "LLM request failed: provider returned an invalid streaming response. Please try again.";
  }

  const roleOrderingError = formatRoleOrderingError(raw);
  if (roleOrderingError) {
    return roleOrderingError;
  }

  if (raw && (TOOL_CALL_INPUT_MISSING_RE.test(raw) || TOOL_CALL_INPUT_PATH_RE.test(raw))) {
    return (
      "Session history looks corrupted (tool call input missing). " +
      "Use /new to start a fresh session. " +
      "If this keeps happening, reset the session or delete the corrupted chat history."
    );
  }

  if (providerRuntimeFailureKind === "replay_invalid") {
    return (
      "Session history or replay state is invalid. " +
      "Use /new to start a fresh session and try again."
    );
  }

  const apiError = parseApiErrorInfo(raw);
  if (
    providerRuntimeFailureKind === "schema" &&
    apiError?.type?.toLowerCase().includes("invalid_request") &&
    apiError.message?.trim()
  ) {
    return plainTextProviderRejection(formatCopy ?? PROVIDER_SCHEMA_REJECTION_USER_TEXT);
  }

  if (isGenericProviderInternalError(raw)) {
    return formatRawAssistantErrorForUi(raw, msg.errorCode, msg.errorBody);
  }

  const transportCopy =
    classifiedFacts.signal.messageVerdict?.transportCopy ??
    formatTransportErrorCopy(
      msg.errorCode && isKnownTransportErrorCode(msg.errorCode) ? `${raw} ${msg.errorCode}` : raw,
    );
  if (transportCopy) {
    return transportCopy;
  }

  if (isProviderCompletedErrorFinishReasonMessage(raw)) {
    return formatRawAssistantErrorForUi(raw, msg.errorCode, msg.errorBody);
  }

  if (isTimeoutErrorMessage(raw) && !(facts?.status !== undefined && facts.status >= 500)) {
    return SYNTHESIZED_TIMEOUT_ERROR_TEXT;
  }

  // A flat Responses event can name a rejected field without a validation type.
  // Keep the sanitized explanation instead of falling through to its raw payload.
  if (formatCopy || providerRuntimeFailureKind === "schema" || failoverReason === "format") {
    return formatCopy ?? PROVIDER_SCHEMA_REJECTION_USER_TEXT;
  }

  if (!raw) {
    return failoverReason
      ? renderAssistantRequestFailureCopy(classifiedFacts)
      : "LLM request failed with an unknown error.";
  }

  if (isRawApiErrorPayload(raw) || isLikelyHttpErrorText(raw)) {
    return formatRawAssistantErrorForUi(raw, msg.errorCode, msg.errorBody);
  }

  if (isStreamingJsonParseError(raw)) {
    return "LLM streaming response contained a malformed fragment. Please try again.";
  }

  if (raw.length > 600) {
    log.warn(`Long error truncated: ${truncateUtf16Safe(raw, 200)}`);
  }
  return raw.length > 600 ? `${truncateUtf16Safe(raw, 600)}…` : raw;
}

function isRawAssistantErrorPassthrough(params: {
  friendlyError?: string;
  rawError?: string;
}): boolean {
  const friendlyError = params.friendlyError?.trim();
  const rawError = params.rawError?.trim();
  if (!friendlyError || !rawError) {
    return false;
  }
  const parsedMessage = parseApiErrorInfo(rawError)?.message?.trim();
  const leadingStatusRest = extractLeadingHttpStatus(rawError)?.rest?.trim();
  const hasRawDerivedProviderPrefix =
    friendlyError.startsWith("LLM request rejected:") ||
    friendlyError.startsWith("LLM error") ||
    friendlyError.startsWith("HTTP ");
  return (
    (friendlyError === rawError && friendlyError !== SYNTHESIZED_TIMEOUT_ERROR_TEXT) ||
    (rawError.length > 600 && friendlyError === `${truncateUtf16Safe(rawError, 600)}…`) ||
    Boolean(parsedMessage && hasRawDerivedProviderPrefix) ||
    Boolean(leadingStatusRest && friendlyError.startsWith("HTTP "))
  );
}

export function formatUserFacingAssistantError(
  msg: AssistantHistoryMessage,
  opts?: AssistantErrorTextOptions,
): { text: string; providerAuthored?: true; modelLoadFailure?: true } {
  const transcriptRejectionRaw = msg.errorMessage?.trim();
  if (transcriptRejectionRaw && isTranscriptContinuationUnsupportedMsg(msg)) {
    return { text: transcriptRejectionRaw };
  }
  const localFailure = msg.diagnostics?.find((entry) => entry.type === LOCAL_SERVICE_ERROR_CODE);
  if (localFailure?.error?.message) {
    return { text: localFailure.error.message };
  }
  if (msg.errorCode === REASONING_DISABLED_ERROR_CODE) {
    return { text: formatReasoningDisabledError(msg) };
  }
  if (msg.errorCode === REPETITIVE_OUTPUT_ERROR_CODE) {
    return { text: REPETITIVE_OUTPUT_ERROR_MESSAGE };
  }
  if (msg.errorCode === TOOL_REPEAT_LIMIT_CODE) {
    return {
      text:
        msg.errorMessage &&
        /^OpenClaw stopped this turn: the model called (?:[\w.-]{1,64}|a tool) with the same arguments \d+ times in a row\. Send a new message to continue\.$/.test(
          msg.errorMessage,
        )
          ? msg.errorMessage
          : TOOL_REPEAT_LIMIT_FALLBACK,
    };
  }
  // A structured refusal owns its public copy. Classifying or appending the provider's
  // explanation can turn a terminal refusal into a misleading retry or capacity error.
  const refusal = formatProviderRefusalText(msg);
  if (refusal) {
    return { text: refusal };
  }
  const facts = classifyAssistantErrorFacts(msg, opts);
  const modelLoadCopy = renderModelLoadFailureCopy(
    msg,
    facts.storageFailure ? undefined : facts.reason,
  );
  if (modelLoadCopy) {
    return { text: modelLoadCopy, modelLoadFailure: true };
  }
  const rawError = msg.errorMessage?.trim();
  const approvalMessage = resolveExecutionApprovalFailureMessage(rawError);
  if (approvalMessage) {
    return { text: `⚠️ ${approvalMessage}` };
  }
  if (!facts.storageFailure && isRefusedProviderRoute(facts.reason, facts.signal)) {
    const refused = refusedProviderRoutePresentation(msg.provider);
    if (refused) {
      return { text: formatRunFailurePresentationText(refused) };
    }
  }
  if (!facts.storageFailure && rawError === MODEL_REQUEST_POLICY_DENIED_TEXT) {
    return { text: MODEL_REQUEST_POLICY_DENIED_TEXT };
  }
  if (!facts.storageFailure && rawError === HISTORY_SUMMARY_FAILED_MESSAGE) {
    return { text: `⚠️ ${HISTORY_SUMMARY_FAILED_MESSAGE}` };
  }
  const credentialCopy = formatGatewayCredentialError(
    rawError,
    msg.errorCode,
    facts.status,
    msg.errorBody,
  );
  if (!facts.storageFailure && credentialCopy) {
    return { text: credentialCopy };
  }
  const owner = opts?.providerOwner;
  if (
    !facts.storageFailure &&
    msg.stopReason === "error" &&
    !isTerminalAssistantError(msg) &&
    facts.signal.message &&
    owner?.formatUserFacingError
  ) {
    const text = normalizeOptionalString(
      owner.formatUserFacingError({
        provider: owner.id,
        modelId: msg.model,
        errorMessage: facts.signal.message,
        status: facts.status,
        code: facts.signal.code,
        errorType: facts.signal.errorType,
      }),
    );
    if (text) {
      return { text: redactSensitiveText(text, { mode: "tools" }), providerAuthored: true };
    }
  }
  const friendlyError = formatAssistantErrorText(msg, opts, facts);
  const rawPassthrough = isRawAssistantErrorPassthrough({ friendlyError, rawError });
  const schemaFriendlyError =
    friendlyError === PROVIDER_SCHEMA_REJECTION_USER_TEXT ||
    friendlyError?.startsWith("LLM request rejected:");
  const safeFriendlyError =
    (schemaFriendlyError
      ? renderAssistantFormatFailureCopy(msg, facts.reason, { liveAssistant: true })
      : undefined) ??
    (rawPassthrough
      ? schemaFriendlyError
        ? PROVIDER_SCHEMA_REJECTION_USER_TEXT
        : undefined
      : friendlyError);
  const copy = safeFriendlyError
    ? safeFriendlyError.trim()
    : (renderAssistantRequestFailureCopy(facts) ?? GENERIC_ASSISTANT_ERROR_TEXT);
  const text =
    facts.storageFailure || (safeFriendlyError && !facts.reason)
      ? copy
      : appendProviderErrorDetail(copy, rawError, facts.reason, facts.code);
  return {
    text: msg.rejectedEarlierItem
      ? `${text}\n\nThe provider rejected an earlier message in this conversation, so every new message fails the same way. Use /reset to start fresh.`
      : text,
  };
}

export function formatUserFacingAssistantErrorText(
  msg: AssistantHistoryMessage,
  opts?: AssistantErrorTextOptions,
): string {
  return formatUserFacingAssistantError(msg, opts).text;
}
