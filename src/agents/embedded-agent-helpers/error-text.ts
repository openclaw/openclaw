import { LOCAL_SERVICE_ERROR_CODE } from "@openclaw/ai/diagnostics";
import {
  formatReasoningDisabledError,
  REASONING_DISABLED_ERROR_CODE,
} from "@openclaw/llm-core/diagnostics";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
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
import { resolveMessageLocale, type MessageLocale } from "../../shared/message-locale.js";
import { plainTextProviderRejection } from "../../shared/provider-rejection-text.js";
import { refusedProviderRoutePresentation } from "../../shared/provider-run-failure-presentation.js";
import {
  formatRunFailurePresentationText,
  HISTORY_SUMMARY_FAILED_MESSAGE,
} from "../../shared/run-failure-notice.js";
import {
  PROVIDER_SCHEMA_REJECTION_USER_TEXT,
  appendProviderErrorDetail,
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
import { messageCopy } from "../failover/user-message-catalog.js";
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
  Record<ReturnType<typeof classifyProviderRuntimeFailureKind>, Record<MessageLocale, string>>
> = {
  auth_refresh: {
    en: "Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.",
    de: "Die Anmeldung beim KI-Dienst ist fehlgeschlagen. Melde dich unter Modelle in der OpenClaw-App erneut an oder führe `openclaw configure` aus.",
  },
  auth_unavailable: {
    en: TEMPORARY_AUTHORIZATION_COPY.auth_unavailable,
    de: "OpenClaw konnte deine Anmeldung nicht prüfen. Warte kurz und versuche es dann erneut.",
  },
  refresh_contention: {
    en: TEMPORARY_AUTHORIZATION_COPY.refresh_contention,
    de: "Eine andere Anmeldung läuft noch. Warte einen Moment und versuche es erneut.",
  },
  refresh_timeout: {
    en: "Signing in took too long. Try again in a moment. If it keeps happening, sign in again under Models in the OpenClaw app.",
    de: "Die Anmeldung hat zu lange gedauert. Versuche es gleich erneut. Melde dich bei anhaltenden Problemen unter Modelle in der OpenClaw-App erneut an.",
  },
  callback_timeout: {
    en: "Sign-in wasn't completed. Try signing in again. If asked for a link, paste the full link from your browser.",
    de: "Die Anmeldung wurde nicht abgeschlossen. Versuche es erneut. Falls ein Link benötigt wird, füge den vollständigen Link aus deinem Browser ein.",
  },
  auth_scope: {
    en: "This login doesn't have the access OpenClaw needs. Sign in again under Models in the OpenClaw app.",
    de: "Dieser Anmeldung fehlen die von OpenClaw benötigten Berechtigungen. Melde dich unter Modelle in der OpenClaw-App erneut an.",
  },
  auth_html: {
    en: "Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.",
    de: "Die Anmeldung beim KI-Dienst ist fehlgeschlagen. Melde dich unter Modelle in der OpenClaw-App erneut an oder führe `openclaw configure` aus.",
  },
  auth_invalid_token: {
    en: AUTH_INVALID_TOKEN_USER_TEXT,
    de: "Die Anmeldung beim KI-Dienst ist fehlgeschlagen. Melde dich unter Modelle in der OpenClaw-App erneut an oder führe `openclaw configure` aus.",
  },
  upstream_html: {
    en: "Couldn't reach the AI service. Try again in a moment. If it continues, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
    de: "Der KI-Dienst ist nicht erreichbar. Versuche es gleich erneut. Details findest du bei anhaltenden Problemen unter Einstellungen → Protokolle oder mit `openclaw logs --follow`.",
  },
  proxy: {
    en: "Couldn't connect to the AI service. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
    de: "Die Verbindung zum KI-Dienst ist fehlgeschlagen. Details findest du unter Einstellungen → Protokolle oder mit `openclaw logs --follow`.",
  },
  tls_certificate: {
    en: TLS_CERTIFICATE_ERROR_USER_TEXT,
    de: "Die sichere Verbindung zum KI-Dienst ist fehlgeschlagen. Details findest du unter Einstellungen → Protokolle oder mit `openclaw logs --follow`.",
  },
  model_not_found: {
    en: MODEL_NOT_FOUND_USER_TEXT,
    de: "Dieses Modell wurde nicht gefunden. Wähle ein anderes Modell in der OpenClaw-App.",
  },
};
const TOOL_CALL_INPUT_MISSING_RE =
  /tool_(?:use|call)\.(?:input|arguments).*?(?:field required|required)/i;
const TOOL_CALL_INPUT_PATH_RE =
  /messages\.\d+\.content\.\d+\.tool_(?:use|call)\.(?:input|arguments)/i;
type AssistantErrorTextOptions = {
  locale?: string;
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
export function formatAssistantErrorText(
  msg: AssistantHistoryMessage,
  opts?: AssistantErrorTextOptions,
  facts?: ClassifiedAssistantErrorFacts,
): string | undefined {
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
  const locale = resolveMessageLocale(opts?.locale, opts?.cfg?.messages?.locale);
  const classifiedFacts = facts ?? classifyAssistantErrorFacts(msg, opts);
  if (classifiedFacts.storageFailure) {
    return renderAssistantRequestFailureCopy(classifiedFacts, locale);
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
    locale,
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
  const runtimeCopy = RUNTIME_FAILURE_COPY[providerRuntimeFailureKind]?.[locale];
  if (runtimeCopy) {
    return runtimeCopy;
  }
  if (failoverReason === "billing") {
    return formatBillingErrorMessage(
      opts?.provider,
      opts?.model ?? msg.model,
      opts?.authMode,
      msg.errorBody ?? raw,
      locale,
    );
  }
  const transientCopy =
    failoverReason === "rate_limit" || failoverReason === "overloaded"
      ? renderRateLimitOrOverloadedCopy({
          ...classifiedFacts,
          reason: failoverReason,
          raw,
          locale,
          timeZone: opts?.cfg?.agents?.defaults?.userTimezone,
        })
      : undefined;
  if (transientCopy) {
    return transientCopy;
  }

  if (failoverReason === "context_overflow") {
    return locale === "de"
      ? messageCopy(locale, "CONTEXT_OVERFLOW_ERROR_USER_MESSAGE")
      : CONTEXT_OVERFLOW_ERROR_MESSAGE;
  }
  if (providerRuntimeFailureKind === "schema" && failoverReason && failoverReason !== "format") {
    return renderAssistantRequestFailureCopy(classifiedFacts, locale);
  }
  const formatCopy = renderAssistantFormatFailureCopy(
    msg,
    failoverReason ?? (providerRuntimeFailureKind === "schema" ? "format" : undefined),
    { liveAssistant: true, locale },
  );
  if (formatCopy && !formatCopy.startsWith("LLM request rejected:")) {
    return formatCopy;
  }

  if (isInvalidStreamingEventOrderError(raw)) {
    return locale === "de"
      ? "Der Anbieter hat eine ungültige Streaming-Antwort geliefert. Bitte versuche es erneut."
      : "LLM request failed: provider returned an invalid streaming response. Please try again.";
  }

  const roleOrderingError = formatRoleOrderingError(raw, locale);
  if (roleOrderingError) {
    return roleOrderingError;
  }

  if (raw && (TOOL_CALL_INPUT_MISSING_RE.test(raw) || TOOL_CALL_INPUT_PATH_RE.test(raw))) {
    if (locale === "de") {
      return "Der Gesprächsverlauf ist offenbar beschädigt: Die Eingabe eines Werkzeugaufrufs fehlt. Starte mit /new ein neues Gespräch. Setze bei erneutem Auftreten die Sitzung zurück oder lösche den beschädigten Verlauf.";
    }
    return (
      "Session history looks corrupted (tool call input missing). " +
      "Use /new to start a fresh session. " +
      "If this keeps happening, reset the session or delete the corrupted chat history."
    );
  }

  if (providerRuntimeFailureKind === "replay_invalid") {
    if (locale === "de") {
      return "Der Gesprächsverlauf oder sein Wiederherstellungszustand ist ungültig. Starte mit /new ein neues Gespräch und versuche es erneut.";
    }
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

  const transportCopy = formatTransportErrorCopy(
    msg.errorCode && isKnownTransportErrorCode(msg.errorCode) ? `${raw} ${msg.errorCode}` : raw,
    locale,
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
      ? renderAssistantRequestFailureCopy(classifiedFacts, locale)
      : locale === "de"
        ? "Die Anfrage an den KI-Dienst ist mit einem unbekannten Fehler fehlgeschlagen."
        : "LLM request failed with an unknown error.";
  }

  if (isRawApiErrorPayload(raw) || isLikelyHttpErrorText(raw)) {
    return formatRawAssistantErrorForUi(raw, msg.errorCode, msg.errorBody);
  }

  if (isStreamingJsonParseError(raw)) {
    return locale === "de"
      ? "Die Streaming-Antwort enthielt einen fehlerhaften Abschnitt. Bitte versuche es erneut."
      : "LLM streaming response contained a malformed fragment. Please try again.";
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
  const locale = resolveMessageLocale(opts?.locale, opts?.cfg?.messages?.locale);
  const friendlyError = formatAssistantErrorText(msg, opts, facts);
  const rawPassthrough = isRawAssistantErrorPassthrough({ friendlyError, rawError });
  const schemaFriendlyError =
    friendlyError === PROVIDER_SCHEMA_REJECTION_USER_TEXT ||
    friendlyError?.startsWith("LLM request rejected:");
  const schemaFallback =
    locale === "de"
      ? renderAssistantRequestFailureCopy({ reason: "format" }, locale)
      : PROVIDER_SCHEMA_REJECTION_USER_TEXT;
  const safeFriendlyError =
    (schemaFriendlyError
      ? renderAssistantFormatFailureCopy(msg, facts.reason, { liveAssistant: true, locale })
      : undefined) ??
    (rawPassthrough ? (schemaFriendlyError ? schemaFallback : undefined) : friendlyError);
  const copy = safeFriendlyError
    ? safeFriendlyError.trim()
    : (renderAssistantRequestFailureCopy(facts, locale) ?? GENERIC_ASSISTANT_ERROR_TEXT);
  const text =
    facts.storageFailure || (safeFriendlyError && !facts.reason)
      ? copy
      : appendProviderErrorDetail(copy, rawError, facts.reason, facts.code, false, locale);
  return {
    text: msg.rejectedEarlierItem
      ? locale === "de"
        ? `${text}\n\nDer Anbieter hat eine frühere Nachricht in diesem Gespräch abgewiesen. Dadurch schlägt jede weitere Anfrage fehl. Starte mit /reset ein neues Gespräch.`
        : `${text}\n\nThe provider rejected an earlier message in this conversation, so every new message fails the same way. Use /reset to start fresh.`
      : text,
  };
}

export function formatUserFacingAssistantErrorText(
  msg: AssistantHistoryMessage,
  opts?: AssistantErrorTextOptions,
): string {
  return formatUserFacingAssistantError(msg, opts).text;
}
