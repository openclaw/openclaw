import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { FAILOVER_REASONS } from "../../../packages/gateway-protocol/src/failover-reasons.js";
import type { GatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { DEGENERATE_OUTPUT_ERROR_CODE } from "../../llm/types.js";
import { redactSensitiveText } from "../../logging/redact.js";
import {
  CONTEXT_OVERFLOW_ERROR_MESSAGE,
  extractErrorHttpStatus,
  formatTransportErrorCopy,
  parseApiErrorInfo,
} from "../../shared/assistant-error-format.js";
import { resolveMessageLocale } from "../../shared/message-locale.js";
import { formatProviderRejectionMarkdown } from "../../shared/provider-rejection-text.js";
import { escapeMarkdownText } from "../../shared/text/escape-markdown.js";
import { MODEL_REQUEST_POLICY_DENIED_TEXT } from "../harness/errors.js";
import { classifyFailoverSignalCore } from "./classify-core.js";
import { isContextOverflowErrorFromTables } from "./context-overflow-tables.js";
import {
  isModelLoadMemoryErrorMessage,
  isServerErrorMessage,
  isSessionTranscriptValidationErrorMessage,
  isUnsupportedReasoningEffortParameterError,
  resolveExecutionApprovalFailureMessage,
} from "./message-patterns.js";
import { extractFailoverSignalDetails } from "./signal-details.js";
import type { FailoverReason } from "./signal.js";
import { messageCopy } from "./user-message-catalog.js";

export const ERROR_PREFIX_RE =
  /^(?:error|(?:[a-z][\w-]*\s+)?api\s*error|openai\s*error|anthropic\s*error|gateway\s*error|codex\s*error|request failed|failed|exception)(?:\s+\d{3})?[:\s-]+/i;
export const PROVIDER_SCHEMA_REJECTION_USER_TEXT =
  "The AI service couldn't accept this request. Try a new conversation with /new, or choose another model in the OpenClaw app.";
const PROVIDER_OUTPUT_TOKEN_LIMIT_RE =
  /^['"]?max_(?:tokens|output_tokens|completion_tokens|new_tokens)['"]?\s*(?:[:=]\s*)?\(?(\d[\d,]*)\)?\s+exceeds?\b.{0,120}?\b(?:maximum|max|limit)\b(?:\s+(?:output\s+)?tokens?)?(?:\s+(?:is|of)|\s*[:=])?\s*\(?(\d[\d,]*)\)?(?:\D|$)/i;
const PROVIDER_CACHE_CONTROL_LIMIT_RE =
  /^A maximum of (\d{1,6}) blocks with cache_control may be provided\. Found (\d{1,6})\.$/i;

type AssistantRequestFailureCopyFacts = {
  provider?: string;
  model?: string;
  reason?: FailoverReason | null;
  status?: number;
  storageFailure?: GatewayStorageFailure;
  code?: string;
};

export const ERROR_DETAILS_HINT =
  "For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow` in your terminal.";

const STORAGE_FAILURE_COPY: Record<GatewayStorageFailure, string> = {
  "storage-worker-memory":
    "OpenClaw's storage worker ran out of memory. Ask the Gateway operator to check the logs and address memory or resource pressure before trying again. Restarting this session alone will not fix the underlying problem.",
  unavailable:
    "The database connection was lost. This operation was rolled back; nothing from it was saved. Please retry.",
  SQLITE_BUSY:
    "OpenClaw is busy saving your conversation. Wait a moment, then check the conversation before trying again.",
  SQLITE_LOCKED:
    "OpenClaw is busy saving your conversation. Wait a moment, then check the conversation before trying again.",
  SQLITE_FULL:
    "OpenClaw couldn't save your conversation because the disk is full. Free up space on the computer running OpenClaw before continuing.",
  SQLITE_READONLY:
    "OpenClaw doesn't have permission to save your conversation. Check folder permissions on the computer running OpenClaw.",
  SQLITE_IOERR:
    "OpenClaw couldn't save your conversation. Check the storage on the computer running OpenClaw before continuing.",
  transcript_writer_fenced:
    "This conversation changed while OpenClaw was working. Check its latest messages before continuing.",
  session_actor_reconciliation:
    "OpenClaw couldn't confirm the last update to this conversation. Some work may have been saved. Wait for current work to finish, then reopen the conversation and check its history before trying again. If it still fails, restart OpenClaw.",
  "57014":
    "PostgreSQL canceled a database operation or its statement timed out. Check the conversation for completed work before trying again. If it happens again, ask the operator to check PostgreSQL timeouts and server activity.",
};

const RUNTIME_COORDINATION_FAILURE_CODE_COPY: Readonly<Record<string, string>> = {
  codex_node_disconnected: "Codex execution node disconnected. Start a fresh attempt.",
  node_runner_update_required:
    "The device worker requires an update before it can host sessions. Run `openclaw update`, reconnect it, then run `openclaw node restart` on a headless node before trying again.",
  "runner-offline":
    "The device runner is offline. Reconnect it, retry later, or bring the session back to this gateway.",
};

export const SESSION_REPLAY_ADMISSION_CONFLICT_NOTICE =
  "I couldn't start your request because the conversation changed. Please send your message again.";

export const CONTEXT_OVERFLOW_REPLY_CAUSE =
  "Context overflow — prompt too large for this model. Try a shorter message or a larger-context model.";
export const API_KEY_EXPIRED_ERROR_CODE = "api_key_expired";
const API_KEY_EXPIRED_USER_TEXT =
  "This API key has expired. Create a new API key in your provider's console and replace it in OpenClaw or its secret store. Signing in again will not renew this key.";
const MODEL_MEMORY_FAILURE_COPY =
  "The model could not be loaded because the model server ran out of memory. Choose a smaller model or free up memory on the server, then try again.";
export const MODEL_MEMORY_FAILURE_NOTICE = `⚠️ ${MODEL_MEMORY_FAILURE_COPY}`;
const ITEM_CONFLICT_USER_TEXT =
  "⚠️ The AI service could not recover saved conversation state (item_conflict). Retry this turn. If it still fails, run /compact or choose another model, and share the Gateway logs with the operator.";

const ASSISTANT_REQUEST_FAILURE_COPY = {
  auth: "Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.",
  auth_permanent:
    "The AI service isn't accepting your login. Sign in again under Models in the OpenClaw app or run `openclaw configure`.",
  format: PROVIDER_SCHEMA_REJECTION_USER_TEXT,
  rate_limit: "The AI service needs a short break. Please try again in a few minutes.",
  overloaded: "The AI service is busy. Please try again in a moment, or choose another model.",
  billing:
    "The AI service reported a billing problem. Check your account's credit balance and usage limits before trying again.",
  server_error: "The AI service is having trouble. Please try again in a moment.",
  route_unavailable: "The provider cannot serve this model right now. Choose another model.",
  timeout:
    "The request took too long. Check the conversation for any completed work before trying again.",
  tls_certificate: `Couldn't connect securely to the AI service. ${ERROR_DETAILS_HINT}`,
  context_overflow: CONTEXT_OVERFLOW_ERROR_MESSAGE,
  model_not_found:
    "This model was not found. Choose another model in the OpenClaw app or run `openclaw configure`.",
  session_expired:
    "Your AI session expired. Start a new conversation with /new. If it happens again, sign in under Models in the OpenClaw app.",
  empty_response: "The AI service returned an empty reply. Please try again.",
  no_error_details: "",
  unclassified: "",
  unknown: "",
} satisfies Record<FailoverReason, string>;

const GERMAN_REQUEST_FAILURE_COPY = {
  auth: "Die Anmeldung beim KI-Dienst ist fehlgeschlagen. Melde dich unter Modelle in der OpenClaw-App erneut an oder führe `openclaw configure` aus.",
  auth_permanent:
    "Der KI-Dienst akzeptiert deine Anmeldung nicht. Melde dich unter Modelle in der OpenClaw-App erneut an oder führe `openclaw configure` aus.",
  format:
    "Der KI-Dienst konnte diese Anfrage nicht annehmen. Starte mit /new ein neues Gespräch oder wähle ein anderes Modell in der OpenClaw-App.",
  rate_limit:
    "Der KI-Dienst benötigt eine kurze Pause. Bitte versuche es in wenigen Minuten erneut.",
  overloaded:
    "Der KI-Dienst ist ausgelastet. Versuche es gleich erneut oder wähle ein anderes Modell.",
  billing:
    "Der KI-Dienst meldet ein Abrechnungsproblem. Prüfe dein Guthaben und die Nutzungslimits, bevor du es erneut versuchst.",
  server_error: "Beim KI-Dienst ist ein Fehler aufgetreten. Bitte versuche es gleich erneut.",
  route_unavailable:
    "Der Anbieter kann dieses Modell gerade nicht bereitstellen. Wähle ein anderes Modell.",
  timeout:
    "Die Anfrage hat zu lange gedauert. Prüfe den Gesprächsverlauf auf bereits erledigte Arbeit, bevor du es erneut versuchst.",
  tls_certificate:
    "Die sichere Verbindung zum KI-Dienst ist fehlgeschlagen. Details findest du unter Einstellungen → Protokolle oder mit `openclaw logs --follow`.",
  context_overflow:
    "Die Anfrage ist zu groß für dieses Modell. Kürze sie oder wähle ein Modell mit einem größeren Kontextfenster.",
  model_not_found:
    "Dieses Modell wurde nicht gefunden. Wähle ein anderes Modell in der OpenClaw-App oder führe `openclaw configure` aus.",
  session_expired:
    "Deine KI-Sitzung ist abgelaufen. Starte mit /new ein neues Gespräch. Melde dich bei erneutem Auftreten unter Modelle in der OpenClaw-App an.",
  empty_response: "Der KI-Dienst hat eine leere Antwort zurückgegeben. Bitte versuche es erneut.",
  no_error_details: "",
  unclassified: "",
  unknown: "",
} satisfies Record<FailoverReason, string>;

/** A shared room has no private recovery action, even when the Gateway owner starts the turn. */
export function renderSharedProviderFailureCopy(params: {
  reason: FailoverReason | "missing_auth" | "expired_key" | "login_refresh" | undefined;
  owner: boolean;
  locale?: string;
  retryAt?: string;
  checkWork?: boolean;
}): string | undefined {
  const { owner, reason, retryAt, checkWork } = params;
  const german = resolveMessageLocale(params.locale) === "de";
  const retry = checkWork
    ? undefined
    : retryAt
      ? german
        ? `Versuche es nach ${retryAt} erneut.`
        : `Try again after ${retryAt}.`
      : german
        ? "Versuche es später erneut."
        : "Try again later.";
  const models = german
    ? "Der Gateway-Betreiber kann die Verbindung unter Modelle in der OpenClaw-App prüfen."
    : "The Gateway owner can check the connection under Models in the OpenClaw app.";
  const switchModel = german
    ? "Der Gateway-Betreiber kann unter Modelle in der OpenClaw-App ein anderes Modell wählen."
    : "The Gateway owner can choose another model under Models in the OpenClaw app.";
  let cause: string;
  let action: string | undefined;
  switch (reason) {
    case "missing_auth":
      cause = german
        ? "Der Assistent kann nicht antworten, weil seine Verbindung zum KI-Dienst nicht eingerichtet ist."
        : "This assistant can’t reply because its AI service connection isn’t set up.";
      action = owner ? models : undefined;
      break;
    case "expired_key":
      cause = german
        ? "Der Schlüssel des Assistenten für den KI-Dienst ist abgelaufen."
        : "The key this assistant uses for the AI service has expired.";
      action = owner
        ? german
          ? "Der Gateway-Betreiber kann den abgelaufenen Schlüssel für diese Verbindung ersetzen."
          : "The Gateway owner can replace the expired key for this connection."
        : undefined;
      break;
    case "login_refresh":
      cause = german
        ? "Der Assistent konnte seine Anmeldung beim KI-Dienst nicht erneuern."
        : "This assistant couldn’t renew its sign-in to the AI service.";
      action = owner ? models : undefined;
      break;
    case "auth":
    case "auth_permanent":
      cause = german
        ? "Der Assistent konnte sich nicht beim KI-Dienst anmelden."
        : "This assistant couldn’t sign in to the AI service.";
      action = owner ? models : undefined;
      break;
    case "billing":
      cause = german
        ? "Der KI-Dienst meldet ein Abrechnungsproblem für das Konto des Assistenten."
        : "The AI service reported a billing problem with the account this assistant uses.";
      action = owner
        ? german
          ? "Der Gateway-Betreiber kann die Abrechnung dieses Kontos beim KI-Dienst prüfen."
          : "The Gateway owner can check that account’s billing with the AI service."
        : undefined;
      break;
    case "rate_limit":
    case "overloaded":
      cause =
        reason === "rate_limit"
          ? german
            ? "Der KI-Dienst begrenzt die Anfragen des Assistenten."
            : "The AI service is rate limiting this assistant."
          : german
            ? "Der KI-Dienst des Assistenten ist ausgelastet."
            : "This assistant’s AI service is busy.";
      action = reason === "overloaded" && owner && checkWork ? switchModel : retry;
      break;
    case "session_expired":
      cause = german
        ? "Das bisherige Gespräch mit dem KI-Dienst ist nicht mehr verfügbar."
        : "The previous AI conversation is no longer available.";
      action = owner
        ? german
          ? "Der Gateway-Betreiber kann mit /new ein neues Gespräch starten und bei erneutem Auftreten die Modelle in der OpenClaw-App prüfen."
          : "The Gateway owner can start a new conversation with /new and check Models in the OpenClaw app if this happens again."
        : german
          ? "Wer diesen Chat zurücksetzen darf, kann mit /new ein neues Gespräch starten."
          : "Someone with permission to reset this chat can start a new conversation with /new.";
      break;
    case "context_overflow":
      cause = german ? GERMAN_REQUEST_FAILURE_COPY.context_overflow : CONTEXT_OVERFLOW_REPLY_CAUSE;
      break;
    case "timeout":
      if (!checkWork) {
        return undefined;
      }
      cause = german
        ? "Die Anfrage an den KI-Dienst des Assistenten hat zu lange gedauert."
        : "The request to this assistant’s AI service timed out.";
      break;
    case "server_error":
      cause = german
        ? "Der KI-Dienst des Assistenten konnte die Anfrage nicht abschließen."
        : "This assistant’s AI service couldn’t complete the request.";
      action = owner ? switchModel : retry;
      break;
    case "route_unavailable":
      cause = german
        ? "Der KI-Dienst kann das Modell des Assistenten gerade nicht bereitstellen."
        : "The AI service can’t serve the model this assistant uses right now.";
      action = owner ? switchModel : undefined;
      break;
    case "model_not_found":
      cause = german
        ? "Der KI-Dienst konnte das Modell des Assistenten nicht finden."
        : "The AI service couldn’t find the model this assistant uses.";
      action = owner ? switchModel : undefined;
      break;
    case "tls_certificate":
      cause = german
        ? "Der Assistent konnte keine sichere Verbindung zum KI-Dienst herstellen."
        : "This assistant couldn’t connect securely to the AI service.";
      action = owner
        ? german
          ? "Der Gateway-Betreiber kann das Zertifikat für diese Verbindung prüfen."
          : "The Gateway owner can check the certificate for that connection."
        : undefined;
      break;
    default:
      return undefined;
  }
  const status = checkWork
    ? german
      ? ` Prüfe den Gesprächsverlauf auf bereits erledigte Arbeit, bevor du es${retryAt ? ` nach ${retryAt}` : ""} erneut versuchst.`
      : ` Check the conversation for completed work before trying again${retryAt ? ` after ${retryAt}` : ""}.`
    : "";
  return `⚠️ ${cause}${status}${action ? ` ${action}` : ""}`;
}

/** Plain storage copy for length-limited surfaces such as session rows. */
export function renderStorageFailureSummary(
  storageFailure: GatewayStorageFailure | undefined,
): string | undefined {
  return storageFailure ? STORAGE_FAILURE_COPY[storageFailure] : undefined;
}

/** Render classified facts without exposing raw provider response text. */
export function renderAssistantRequestFailureCopy(
  facts: AssistantRequestFailureCopyFacts,
  locale?: string,
): string | undefined {
  if (facts.storageFailure) {
    return `⚠️ ${STORAGE_FAILURE_COPY[facts.storageFailure]} ${ERROR_DETAILS_HINT}`;
  }
  if (resolveMessageLocale(locale) === "de") {
    if (facts.code === API_KEY_EXPIRED_ERROR_CODE) {
      return "⚠️ Dieser API-Schlüssel ist abgelaufen. Erstelle beim Anbieter einen neuen Schlüssel und ersetze ihn in OpenClaw oder im Geheimnisspeicher. Eine erneute Anmeldung verlängert diesen Schlüssel nicht.";
    }
    if (facts.code === "item_conflict") {
      return "⚠️ Der KI-Dienst hat gespeicherte Gesprächsdaten abgewiesen (item_conflict). Führe /compact aus und versuche es erneut. Wähle bei erneutem Auftreten ein anderes Modell und gib dem Betreiber die Gateway-Protokolle.";
    }
    if (facts.code === "incomplete_tool_call") {
      return "⚠️ Die Aufgabe konnte nicht abgeschlossen werden. Einige Aktionen können bereits ausgeführt worden sein. Prüfe ihre Ergebnisse, bevor du fortfährst.";
    }
  }
  if (facts.code === API_KEY_EXPIRED_ERROR_CODE) {
    return `⚠️ ${API_KEY_EXPIRED_USER_TEXT}`;
  }
  if (facts.code === "item_conflict") {
    return ITEM_CONFLICT_USER_TEXT;
  }
  if (facts.code === "incomplete_tool_call") {
    return "⚠️ The task couldn't finish. Some actions may have completed; check their results before continuing.";
  }
  if (facts.code === DEGENERATE_OUTPUT_ERROR_CODE) {
    return "⚠️ The model returned only blank output in a tool call, so OpenClaw stopped this reply. Earlier actions in this turn may have completed; ask it to continue, or choose another model.";
  }
  const reason =
    facts.reason === "timeout" && typeof facts.status === "number" && facts.status >= 500
      ? "server_error"
      : facts.reason;
  const copy = reason
    ? (resolveMessageLocale(locale) === "de"
        ? GERMAN_REQUEST_FAILURE_COPY
        : ASSISTANT_REQUEST_FAILURE_COPY)[reason]
    : undefined;
  if (copy) {
    return `⚠️ ${copy}`;
  }
  const hasStatus =
    facts.status !== undefined &&
    Number.isInteger(facts.status) &&
    facts.status >= 100 &&
    facts.status <= 599;
  if (!hasStatus && !facts.provider?.trim() && !facts.model?.trim()) {
    return undefined;
  }
  return resolveMessageLocale(locale) === "de"
    ? "⚠️ OpenClaw konnte diese Antwort nicht abschließen. Details findest du unter Einstellungen → Protokolle oder mit `openclaw logs --follow`."
    : `⚠️ OpenClaw couldn't finish this reply. ${ERROR_DETAILS_HINT}`;
}

/** Render already-classified coordination facts without loading provider runtime. */
export function renderRuntimeCoordinationFailureCopy(code: string | undefined): string | undefined {
  const copy = code ? RUNTIME_COORDINATION_FAILURE_CODE_COPY[code] : undefined;
  return copy ? `⚠️ ${copy}` : undefined;
}

type FailureCopyOptions = {
  locale?: string;
  /** Include a diagnostic excerpt when no specialized format guidance matches. */
  includeRawFormatDetails?: boolean;
};

/** Preserve the rejection diagnostic without publishing the surrounding response body. */
export function renderFormatErrorCopy(raw: string, options?: FailureCopyOptions): string {
  const trimmed = raw.trim();
  const normalized =
    extractErrorHttpStatus(trimmed)?.rest ?? trimmed.replace(ERROR_PREFIX_RE, "").trim();
  let candidate = extractErrorHttpStatus(normalized)?.rest ?? normalized;
  // Some proxies serialize the upstream error inside their own error.message.
  for (let depth = 0; depth < 4; depth++) {
    // HTTP reason phrases can precede a body, including inside a proxy's message.
    candidate = (extractErrorHttpStatus(candidate)?.rest ?? candidate).replace(
      /^(?:bad request|unprocessable (?:entity|content))\s*:?\s*(?=[{[<])/iu,
      "",
    );
    const parsedMessage = parseApiErrorInfo(candidate)?.message?.trim();
    if (!parsedMessage || parsedMessage === candidate) {
      break;
    }
    candidate = parsedMessage;
  }
  if (isSessionTranscriptValidationErrorMessage(candidate)) {
    return resolveMessageLocale(options?.locale) === "de"
      ? "OpenClaw konnte den Gesprächsverlauf nicht lesen. Bitte den Gateway-Betreiber, `openclaw doctor --fix` auszuführen. Bewahre bei erneutem Auftreten den Verlauf auf und kontaktiere den Support mit den Gateway-Protokollen."
      : "OpenClaw couldn't read this conversation's history. Ask the Gateway operator to try `openclaw doctor --fix`. If it still fails, preserve the history and contact support with the Gateway logs.";
  }
  const embeddingModel = candidate.match(/^"([\w./:-]{1,200})" does not support chat$/u)?.[1];
  if (embeddingModel) {
    const model = escapeMarkdownText(redactSensitiveText(embeddingModel, { mode: "tools" }));
    return resolveMessageLocale(options?.locale) === "de"
      ? `${model} ist ein Embedding-Modell und unterstützt keinen Chat. Wähle mit /model ein Chat-Modell oder entferne es aus models.providers.ollama.models.`
      : `${model} is an embedding model and cannot chat; pick a chat model with /model (or remove it from models.providers.ollama.models).`;
  }
  if (PROVIDER_CACHE_CONTROL_LIMIT_RE.test(candidate)) {
    return resolveMessageLocale(options?.locale) === "de"
      ? "Der KI-Dienst konnte dieses Gespräch nicht annehmen. Starte mit /new ein neues Gespräch oder wähle ein anderes Modell in der OpenClaw-App."
      : "The AI service couldn't accept this conversation. Start a new conversation with /new, or choose another model in the OpenClaw app.";
  }
  if (isUnsupportedReasoningEffortParameterError(candidate)) {
    return resolveMessageLocale(options?.locale) === "de"
      ? "Dieser Modell-Endpunkt unterstützt reasoning_effort nicht. Setze für das Modell in deiner Anbieter-Konfiguration compat.supportsReasoningEffort: false und versuche es erneut."
      : "This model endpoint does not support reasoning_effort. Set compat.supportsReasoningEffort: false on this model in your custom provider configuration and try again.";
  }
  if (candidate.length > 300 || !PROVIDER_OUTPUT_TOKEN_LIMIT_RE.test(candidate)) {
    if (!candidate || /^[{<]/u.test(candidate)) {
      return resolveMessageLocale(options?.locale) === "de"
        ? GERMAN_REQUEST_FAILURE_COPY.format
        : PROVIDER_SCHEMA_REJECTION_USER_TEXT;
    }
    if (candidate.startsWith("[")) {
      try {
        JSON.parse(candidate);
        return resolveMessageLocale(options?.locale) === "de"
          ? GERMAN_REQUEST_FAILURE_COPY.format
          : PROVIDER_SCHEMA_REJECTION_USER_TEXT;
      } catch {
        // Preserve field-path diagnostics, not truncated or suffixed JSON arrays.
        if (!/^\[[a-z_$][\w$.-]*\](?:\s|:|$)/iu.test(candidate)) {
          return resolveMessageLocale(options?.locale) === "de"
            ? GERMAN_REQUEST_FAILURE_COPY.format
            : PROVIDER_SCHEMA_REJECTION_USER_TEXT;
        }
      }
    }
    if (options?.includeRawFormatDetails === false) {
      return resolveMessageLocale(options?.locale) === "de"
        ? GERMAN_REQUEST_FAILURE_COPY.format
        : PROVIDER_SCHEMA_REJECTION_USER_TEXT;
    }
    // Redact before truncation so a clipped credential cannot escape matching.
    const detail = redactSensitiveText(candidate, { mode: "tools" })
      .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
      .trim();
    if (!detail) {
      return resolveMessageLocale(options?.locale) === "de"
        ? GERMAN_REQUEST_FAILURE_COPY.format
        : PROVIDER_SCHEMA_REJECTION_USER_TEXT;
    }
    const bounded = detail.length > 600 ? `${truncateUtf16Safe(detail, 600)}…` : detail;
    return formatProviderRejectionMarkdown(bounded, options?.locale);
  }
  return resolveMessageLocale(options?.locale) === "de"
    ? "Die eingestellte Antwortlänge ist zu groß für dieses Modell. Verringere das Antwortlimit in den Einstellungen der OpenClaw-App oder wähle ein anderes Modell."
    : "The reply length is set too high for this model. Lower its reply limit in the OpenClaw app settings, or choose another model.";
}

/** Share bounded request-limit facts between live failures and persisted chat history. */
export function renderAssistantFormatFailureCopy(
  message: {
    errorMessage?: unknown;
    errorBody?: unknown;
    errorType?: unknown;
    errorCode?: unknown;
  },
  reason?: FailoverReason | null,
  options?: FailureCopyOptions,
): string | undefined {
  if (message.errorCode === "item_conflict" || message.errorMessage === ITEM_CONFLICT_USER_TEXT) {
    return resolveMessageLocale(options?.locale) === "de"
      ? renderAssistantRequestFailureCopy({ code: "item_conflict" }, "de")
      : ITEM_CONFLICT_USER_TEXT;
  }
  for (const [isBody, raw] of [
    [true, message.errorBody],
    [false, message.errorMessage],
  ] as const) {
    if (typeof raw !== "string") {
      continue;
    }
    const info = parseApiErrorInfo(raw);
    if (
      info?.code === "item_conflict" ||
      /^(?:LLM request rejected: )?An input item conflicts with an existing record\.$/u.test(
        info?.message ?? raw.trim(),
      )
    ) {
      return resolveMessageLocale(options?.locale) === "de"
        ? renderAssistantRequestFailureCopy({ code: "item_conflict" }, "de")
        : ITEM_CONFLICT_USER_TEXT;
    }
    if (isBody && !info?.message) {
      continue;
    }
    const status = extractErrorHttpStatus(raw)?.code;
    if (
      reason !== "format" &&
      !(
        typeof message.errorType === "string" &&
        message.errorType.toLowerCase().includes("invalid_request")
      ) &&
      !info?.type?.toLowerCase().includes("invalid_request") &&
      status !== 400 &&
      status !== 422
    ) {
      continue;
    }
    const copy = renderFormatErrorCopy(raw, options);
    if (
      copy !== PROVIDER_SCHEMA_REJECTION_USER_TEXT &&
      copy !== GERMAN_REQUEST_FAILURE_COPY.format
    ) {
      return copy;
    }
  }
  return undefined;
}

/** Render loading facts without trusting provider diagnostics or recovery instructions. */
export function renderModelLoadFailureCopy(
  message: {
    model?: unknown;
    errorCode?: unknown;
    errorBody?: unknown;
    errorMessage?: unknown;
  },
  reason?: FailoverReason | null,
): string | undefined {
  if (
    reason === "route_unavailable" &&
    extractFailoverSignalDetails(message.errorMessage, message.errorBody)?.some(
      isModelLoadMemoryErrorMessage,
    )
  ) {
    return MODEL_MEMORY_FAILURE_NOTICE;
  }
  if (
    message.errorCode !== "model_load_failed" ||
    typeof message.errorBody !== "string" ||
    typeof message.model !== "string"
  ) {
    return undefined;
  }
  const contextLength = asPositiveSafeInteger(
    safeParseJsonRecord(message.errorBody)?.requestedContextLength,
  );
  const model = redactSensitiveText(message.model, { mode: "tools" })
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim();
  if (!contextLength || !model) {
    return undefined;
  }
  const label = escapeMarkdownText(truncateUtf16Safe(model, 200));
  return `Could not load model "${label}" with ${contextLength} context tokens. Wait for loading to finish on the model server, then retry, or lower the model's configured context size.`;
}

/** Classify saved error facts without loading providers or publishing their raw diagnostics. */
export function renderRecordedAssistantFailureCopy(
  message: {
    model?: unknown;
    errorMessage?: unknown;
    errorBody?: unknown;
    errorCode?: unknown;
    errorType?: unknown;
    observedFailure?: { code?: unknown; reason?: unknown };
  },
  options?: FailureCopyOptions,
): string | undefined {
  const raw = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
  const info = parseApiErrorInfo(raw);
  const code = typeof message.errorCode === "string" ? message.errorCode : info?.code;
  const status = extractErrorHttpStatus(raw)?.code;
  const classification = classifyFailoverSignalCore({
    message: raw,
    code,
    errorType: typeof message.errorType === "string" ? message.errorType : info?.type,
    status,
    details: extractFailoverSignalDetails(message.errorBody),
  });
  const storageFailure = classifyGatewayStorageFailure(message);
  const modelLoadCopy = renderModelLoadFailureCopy(
    message,
    !storageFailure && classification?.kind === "reason" ? classification.reason : undefined,
  );
  if (modelLoadCopy) {
    return modelLoadCopy;
  }
  const approvalMessage = resolveExecutionApprovalFailureMessage(
    typeof message.errorMessage === "string" ? message.errorMessage : undefined,
  );
  if (approvalMessage) {
    return `⚠️ ${approvalMessage}`;
  }
  // Terminal lifecycle errors can already contain our safe copy without the original failure facts.
  for (const copy of [
    MODEL_REQUEST_POLICY_DENIED_TEXT,
    API_KEY_EXPIRED_USER_TEXT,
    MODEL_MEMORY_FAILURE_COPY,
    ...Object.values(ASSISTANT_REQUEST_FAILURE_COPY),
  ]) {
    if (copy && (raw === copy || raw === `⚠️ ${copy}`)) {
      return `⚠️ ${copy}`;
    }
  }
  if (raw === "Worker inference result exceeds the transcript message limit.") {
    return "The worker could not save the model response because it exceeded the message size limit. Retry with a smaller response or continue on the Gateway. Earlier actions may have completed; verify their results before continuing.";
  }
  if (
    raw ===
    "Cloud worker could not preserve authoritative provider replay. Stop or reclaim the cloud worker, then retry locally."
  ) {
    return "The worker could not preserve the model's continuation data. Stop or reclaim the worker, then retry on the Gateway. Earlier actions may have completed; verify their results before continuing.";
  }

  if (
    classification?.kind === "context_overflow" ||
    [message.errorCode, message.errorType, raw].some(
      (value) =>
        typeof value === "string" &&
        (normalizeLowercaseStringOrEmpty(value) === "context_overflow" ||
          isContextOverflowErrorFromTables(value)),
    )
  ) {
    return CONTEXT_OVERFLOW_ERROR_MESSAGE;
  }
  const formatCopy =
    !classification?.reason || classification.reason === "format"
      ? renderAssistantFormatFailureCopy(message, classification?.reason, options)
      : undefined;
  if (formatCopy) {
    return formatCopy;
  }
  const observed = message.observedFailure;
  const observedCopy = observed
    ? renderAssistantRequestFailureCopy({
        storageFailure,
        code: typeof observed.code === "string" ? observed.code : undefined,
        reason: FAILOVER_REASONS.find((reason) => reason === observed.reason),
      })
    : undefined;
  if (observedCopy) {
    return observedCopy;
  }
  const classifiedCopy = renderAssistantRequestFailureCopy({
    storageFailure,
    code,
    status,
    // The legacy timeout retry bucket also includes explicit server failures.
    reason:
      classification?.reason === "timeout" && isServerErrorMessage(raw)
        ? "server_error"
        : classification?.reason,
  });
  if (status !== undefined || (classification && classification.reason !== "timeout")) {
    return classifiedCopy;
  }
  return formatTransportErrorCopy([raw, code].filter(Boolean).join(" ")) ?? classifiedCopy;
}

export function renderControlUiAgentFailureCopy(locale?: string): string {
  if (resolveMessageLocale(locale) === "de") {
    return messageCopy(locale, "GENERIC_EXTERNAL_RUN_FAILURE_TEXT");
  }
  return `⚠️ OpenClaw couldn't finish this reply. Check the conversation before trying again. ${ERROR_DETAILS_HINT}`;
}
