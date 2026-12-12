import { LOCAL_SERVICE_ERROR_CODE } from "@openclaw/ai/diagnostics";
import {
  formatReasoningDisabledError,
  REASONING_DISABLED_ERROR_CODE,
} from "@openclaw/llm-core/diagnostics";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { REPETITIVE_OUTPUT_ERROR_MESSAGE } from "../../../packages/agent-core/src/errors.js";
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
import bundledProviderNames from "../../shared/provider-names.generated.js";
import {
  PROVIDER_SCHEMA_REJECTION_USER_TEXT,
  renderAssistantFormatFailureCopy,
  renderAssistantRequestFailureCopy,
  renderFormatErrorCopy,
  renderModelLoadFailureCopy,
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
import { isReasoningConstraintErrorMessage } from "../failover/context-overflow-tables.js";
import { resolveExecutionApprovalFailureMessage } from "../failover/message-patterns.js";
import type { PreparedProviderFailoverOwner } from "../failover/provider-patterns.js";
import {
  ACCESS_PROGRAM_UNAVAILABLE_USER_TEXT,
  AUTH_INVALID_TOKEN_USER_TEXT,
  OAUTH_REFRESH_CONTENTION_USER_TEXT,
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
const MODEL_NOT_FOUND_USER_TEXT =
  "This model was not found. Choose another model in the OpenClaw app.";
const RUNTIME_FAILURE_COPY: Partial<
  Record<ReturnType<typeof classifyProviderRuntimeFailureKind>, string>
> = {
  auth_refresh:
    "Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.",
  refresh_contention: OAUTH_REFRESH_CONTENTION_USER_TEXT,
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
  /** Credential auth mode; OAuth/token billing copy omits API-key language. */
  authMode?: string;
  sandboxRuntime?: ReturnType<typeof resolveSandboxRuntimeStatus>;
};
type ClassifiedAssistantErrorFacts = ReturnType<typeof classifyAssistantErrorFacts>;

function classifyAssistantErrorFacts(
  msg: AssistantHistoryMessage,
  opts?: AssistantErrorTextOptions,
) {
  const signal = buildAssistantFailoverSignal(msg, {
    provider: opts?.providerOwner?.id ?? opts?.provider,
  });
  // Both projections share the complete signal and explicit owner. Raw schema
  // evidence stays distinct from the full classification used for safe copy.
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
      signal.retryAfterMs === undefined ? undefined : Date.now() + signal.retryAfterMs,
  };
}
export function formatAssistantErrorText(
  msg: AssistantHistoryMessage,
  opts?: AssistantErrorTextOptions,
  facts?: ClassifiedAssistantErrorFacts,
): string | undefined {
  // Also format errors if errorMessage is present, even if stopReason isn't "error"
  const raw = (msg.errorMessage ?? "").trim();
  if (msg.stopReason !== "error" && !raw) {
    return undefined;
  }
  if (msg.errorCode === "OPENAI_ACCESS_PROGRAM_UNAVAILABLE") {
    return ACCESS_PROGRAM_UNAVAILABLE_USER_TEXT;
  }
  const providerRefusalText = formatProviderRefusalText(msg);
  if (providerRefusalText) {
    return providerRefusalText;
  }
  const formatCopy = renderFormatErrorCopy(raw);
  const classifiedFacts = facts ?? classifyAssistantErrorFacts(msg, opts);
  if (classifiedFacts.storageFailure) {
    return renderAssistantRequestFailureCopy(classifiedFacts);
  }
  const credentialCopy =
    formatGatewayCredentialError(msg.errorBody ?? raw, msg.errorCode) ??
    formatGatewayCredentialError(raw, msg.errorType);
  if (credentialCopy) {
    return credentialCopy;
  }
  const {
    reason: failoverReason,
    status: formatStatus,
    providerRuntimeFailureKind,
  } = classifiedFacts;
  if (formatStatus === 403 && (msg.errorType ?? parseApiErrorInfo(raw)?.type) === "FreeTierError") {
    return "This model's free tier is limited to the provider's own client. Choose another model or use a paid plan.";
  }
  const unknownTool =
    raw.match(/unknown tool[:\s]+["']?([a-z0-9_-]+)["']?/i) ??
    raw.match(/tool\s+["']?([a-z0-9_-]+)["']?\s+(?:not found|is not available)/i);
  // Error formatting uses prepared policy only; missing facts preserve the provider error.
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

  if (
    (formatStatus === 400 || formatStatus === 422) &&
    formatCopy !== PROVIDER_SCHEMA_REJECTION_USER_TEXT &&
    !formatCopy.startsWith("LLM request rejected:")
  ) {
    return formatCopy;
  }
  if (failoverReason === "context_overflow") {
    return CONTEXT_OVERFLOW_ERROR_MESSAGE;
  }
  if (isReasoningConstraintErrorMessage(raw)) {
    return (
      "Reasoning is required for this model endpoint. " +
      "Use /think minimal (or any non-off level) and try again."
    );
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
    return `LLM request rejected: ${apiError.message.trim()}`;
  }

  if (isGenericProviderInternalError(raw)) {
    return formatRawAssistantErrorForUi(raw);
  }

  const transportCopy = formatTransportErrorCopy(
    msg.errorCode && isKnownTransportErrorCode(msg.errorCode) ? `${raw} ${msg.errorCode}` : raw,
  );
  if (transportCopy) {
    return transportCopy;
  }

  // Provider finished the stream with finish_reason/stop-reason `error` — not a hang.
  // Keep the raw reason in the message so operators still see the provider signal.
  if (isProviderCompletedErrorFinishReasonMessage(raw)) {
    return formatRawAssistantErrorForUi(raw);
  }

  if (isTimeoutErrorMessage(raw) && !(facts?.status !== undefined && facts.status >= 500)) {
    return SYNTHESIZED_TIMEOUT_ERROR_TEXT;
  }

  // Full assistant metadata can establish format rejection beyond the raw-text diagnostic.
  if (providerRuntimeFailureKind === "schema" || failoverReason === "format") {
    return formatCopy;
  }

  if (!raw) {
    return failoverReason
      ? renderAssistantRequestFailureCopy(classifiedFacts)
      : "LLM request failed with an unknown error.";
  }

  if (isRawApiErrorPayload(raw) || isLikelyHttpErrorText(raw)) {
    return formatRawAssistantErrorForUi(raw);
  }

  if (isStreamingJsonParseError(raw)) {
    return "LLM streaming response contained a malformed fragment. Please try again.";
  }

  // Never return raw unhandled errors - log for debugging but return safe message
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
  const localFailure = msg.diagnostics?.find((entry) => entry.type === LOCAL_SERVICE_ERROR_CODE);
  if (localFailure?.error?.message) {
    // Display the bounded host diagnostic, never provider prose under a lookalike code.
    return { text: localFailure.error.message };
  }
  if (msg.errorCode === REASONING_DISABLED_ERROR_CODE) {
    return { text: formatReasoningDisabledError(msg) };
  }
  if (msg.errorCode === REPETITIVE_OUTPUT_ERROR_CODE) {
    return { text: REPETITIVE_OUTPUT_ERROR_MESSAGE };
  }
  if (msg.errorCode === TOOL_REPEAT_LIMIT_CODE) {
    // Show only the agent-core template; never arbitrary text carried under this code.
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
  // Name the daemon, not the operator's display alias or raw transport error.
  const names: Readonly<Record<string, string>> = bundledProviderNames;
  if (
    !facts.storageFailure &&
    isRefusedProviderRoute(facts.reason, facts.signal) &&
    Object.hasOwn(names, msg.provider)
  ) {
    return { text: `${names[msg.provider]} isn’t responding. Check that it’s running.` };
  }
  if (!facts.storageFailure && rawError === MODEL_REQUEST_POLICY_DENIED_TEXT) {
    return { text: MODEL_REQUEST_POLICY_DENIED_TEXT };
  }
  const credentialCopy =
    formatGatewayCredentialError(msg.errorBody ?? rawError, msg.errorCode) ??
    formatGatewayCredentialError(rawError, msg.errorType);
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
    (schemaFriendlyError ? renderAssistantFormatFailureCopy(msg, facts.reason) : undefined) ??
    (rawPassthrough
      ? schemaFriendlyError
        ? PROVIDER_SCHEMA_REJECTION_USER_TEXT
        : undefined
      : friendlyError);
  const text = safeFriendlyError
    ? safeFriendlyError.trim()
    : (renderAssistantRequestFailureCopy(facts) ?? GENERIC_ASSISTANT_ERROR_TEXT);
  // The provider rejected an item from earlier history: the same history fails every turn.
  // Recovery already compacted once to the minimum tail (or could not), so /reset is what remains.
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
