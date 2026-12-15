import {
  RETRY_AFTER_INSTRUCTION_RE,
  parseRetryAfterTextSeconds,
} from "@openclaw/ai/internal/retry-after";
import { UNSUPPORTED_SERVICE_TIER_ERROR_CODE } from "@openclaw/llm-core/types";
import { isPrivateOrLoopbackIpAddress, isUnspecifiedIpAddress } from "@openclaw/net-policy/ip";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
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
  isCloudflareOrHtmlErrorPage,
  parseApiErrorInfo,
} from "../../shared/assistant-error-format.js";
import { PROVIDER_FAILURE_DETAIL_SEPARATOR } from "../../shared/provider-failure-detail.js";
import { formatProviderRejectionMarkdown } from "../../shared/provider-rejection-text.js";
import {
  API_KEY_EXPIRED_ERROR_CODE,
  API_KEY_EXPIRED_USER_TEXT,
  ASSISTANT_REQUEST_FAILURE_COPY,
  ERROR_DETAILS_HINT,
  ITEM_CONFLICT_USER_TEXT,
  PROVIDER_SCHEMA_REJECTION_USER_TEXT,
  renderClassifiedAssistantRequestFailureCopy,
} from "../../shared/provider-run-failure-presentation.js";
import { escapeMarkdownText } from "../../shared/text/escape-markdown.js";
import { MODEL_REQUEST_POLICY_DENIED_TEXT } from "../harness/errors.js";
import { classifyFailoverSignalCore } from "./classify-core.js";
import { isContextOverflowErrorFromTables } from "./context-overflow-tables.js";
import {
  isModelLoadMemoryErrorMessage,
  isRejectedApiKeyMessage,
  isServerErrorMessage,
  isSessionTranscriptValidationErrorMessage,
  isUnsupportedReasoningEffortParameterError,
  resolveExecutionApprovalFailureMessage,
} from "./message-patterns.js";
import { extractFailoverSignalDetails } from "./signal-details.js";
import type { FailoverReason } from "./signal.js";

export const ERROR_PREFIX_RE =
  /^(?:error|(?:[a-z][\w-]*\s+)?api\s*error|openai\s*error|anthropic\s*error|gateway\s*error|codex\s*error|request failed|failed|exception)(?:\s+\d{3})?[:\s-]+/i;
export { API_KEY_EXPIRED_ERROR_CODE, ERROR_DETAILS_HINT, PROVIDER_SCHEMA_REJECTION_USER_TEXT };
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

function redactProviderFailureText(value: string): string {
  const isPrivateAddress = (address: string) =>
    isPrivateOrLoopbackIpAddress(address) || isUnspecifiedIpAddress(address);
  const redactAddress = (address: string) => {
    const candidate = address.replace(/\.+$/u, "");
    return isPrivateAddress(candidate) || isPrivateAddress(candidate.replace(/:\d{1,5}$/u, ""))
      ? `[host redacted]${address.slice(candidate.length)}`
      : address;
  };
  const redactUrl = (url: string) => {
    try {
      const host = new URL(url).hostname.replace(/\.$/u, "");
      if (!host.includes(".") && !host.includes(":")) {
        return "[endpoint redacted]";
      }
    } catch {
      return "[endpoint redacted]";
    }
    return redactSensitiveUrlLikeString(url);
  };
  return redactSensitiveText(value.replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/giu, redactUrl), {
    mode: "tools",
  })
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, "[email redacted]")
    .replace(/\b(?:org|acct|proj)[_-][\w-]+\b/giu, "[account redacted]")
    .replace(
      /\b((?:account|organization|org|project)[ _-]?id\s*[:=]\s*)[\w.-]+/giu,
      "$1[account redacted]",
    )
    .replace(
      /\b(?:localhost|[\w-]+(?:\.[\w-]+)*\.(?:home\.arpa|internal|local|lan))\b/giu,
      "[host redacted]",
    )
    .replace(/(?<![\w:])\[?(?:[\da-f]{0,4}:){2,}[\da-f:.]*(?:%[\w.-]+)?\]?(?!\w)/giu, redactAddress)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, redactAddress)
    .replace(/(\bgetaddrinfo\s+E(?:NOTFOUND|AI_AGAIN)\s+)(?!\[)[\w.-]+/giu, "$1[host redacted]");
}

export function appendProviderFailureDetail(
  text: string,
  facts: AssistantRequestFailureCopyFacts & { providerDiagnostic?: string },
  options?: { format: "plain" },
): string {
  if (!facts.provider || !facts.model || facts.providerDiagnostic === undefined) {
    return text;
  }
  const raw =
    facts.code === DEGENERATE_OUTPUT_ERROR_CODE
      ? "The model returned only blank output in a tool call."
      : facts.providerDiagnostic.trim();
  const suffixRequestId = /; request ID: ([\w.:-]{1,128})$/u.exec(raw)?.[1];
  const diagnostic = (
    suffixRequestId ? raw.slice(0, raw.lastIndexOf("; request ID: ")) : raw
  ).replace(/; Retry-After: (?:\d+(?:\.\d+)?(?:e[+-]?\d+)?|Infinity) seconds$/iu, "");
  let response = extractErrorHttpStatus(diagnostic);
  const providerMessage = response?.rest || diagnostic;
  const unwrapped = providerMessage.replace(/^Google Interactions API error (?=HTTP \d{3}:)/iu, "");
  const providerResponse = unwrapped !== providerMessage ? extractErrorHttpStatus(unwrapped) : null;
  response ??= providerResponse;
  const localValidation = facts.code === UNSUPPORTED_SERVICE_TIER_ERROR_CODE;
  const status =
    localValidation || (facts.reason === "timeout" && facts.status === 408 && !response)
      ? undefined
      : (response?.code ?? facts.status);
  const rest = providerResponse?.rest || response?.rest || diagnostic;
  const parsed = parseApiErrorInfo(rest);
  const requestId = suffixRequestId ?? parsed?.requestId;
  const plain =
    parsed?.message ??
    (rest.startsWith("{") ||
    rest.startsWith("[") ||
    rest.startsWith("<") ||
    isCloudflareOrHtmlErrorPage(rest)
      ? ""
      : rest);
  const safe = (value: string, limit: number) => {
    const bounded = truncateUtf16Safe(
      redactProviderFailureText(value)
        .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
        .trim(),
      limit,
    );
    return options?.format === "plain" ? bounded : escapeMarkdownText(bounded);
  };
  const removeTimedInstruction = (instruction: string, delay: string) => {
    return parseRetryAfterTextSeconds(delay.trim()) !== undefined ? "" : instruction;
  };
  const message = /^(?:unknown (?:provider )?error)(?: \(no error details in response\))?$/iu.test(
    plain,
  )
    ? "Provider reported a failure without error details."
    : plain
        .replace(/^Error Code [^:]+:\s*/iu, "")
        .replace(RETRY_AFTER_INSTRUCTION_RE, removeTimedInstruction)
        .trim();
  const code =
    parsed?.code ??
    (facts.code === "incomplete_result" || facts.code === "embedded_error_payload"
      ? undefined
      : facts.code);
  const detail = [
    localValidation
      ? "Local request validation"
      : status !== undefined
        ? `HTTP ${status}`
        : undefined,
    code && code !== String(status) && /^[\w.:-]{1,128}$/u.test(code)
      ? `Code ${safe(code, 80)}`
      : undefined,
    safe(message || "Provider reported a failure without a readable message.", 220),
    requestId && /^[\w.:-]{1,128}$/u.test(requestId)
      ? `Request ID: ${safe(requestId, 128)}`
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  if (!detail) {
    return text;
  }
  const diagnosticText = `${safe(facts.provider, 48)}/${safe(facts.model, 96)}: ${detail}`;
  return text
    ? `${redactProviderFailureText(text)}${PROVIDER_FAILURE_DETAIL_SEPARATOR}${diagnosticText}`
    : diagnosticText;
}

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

const MODEL_MEMORY_FAILURE_COPY =
  "The model could not be loaded because the model server ran out of memory. Choose a smaller model or free up memory on the server, then try again.";
export const MODEL_MEMORY_FAILURE_NOTICE = `⚠️ ${MODEL_MEMORY_FAILURE_COPY}`;

export function classifySpecificProviderAccessFailure(facts: {
  message?: string;
  body?: string;
  code?: string;
  errorType?: string;
  status?: number;
}):
  | typeof API_KEY_EXPIRED_ERROR_CODE
  | "api_key_rejected"
  | "free_tier_client_restricted"
  | undefined {
  const { message, body, code, errorType, status } = facts;
  const response = parseApiErrorInfo(message);
  const bodyInfo = parseApiErrorInfo(body);
  const codes = [code, response?.code, bodyInfo?.code];
  if (codes.includes(API_KEY_EXPIRED_ERROR_CODE)) {
    return API_KEY_EXPIRED_ERROR_CODE;
  }
  if (status === 403 && [errorType, response?.type, bodyInfo?.type].includes("FreeTierError")) {
    return "free_tier_client_restricted";
  }
  if (
    (status === 401 || status === 403) &&
    [...codes, response?.message ?? message, bodyInfo?.message].some(
      (value) => value !== undefined && isRejectedApiKeyMessage(value),
    )
  ) {
    return "api_key_rejected";
  }
  return undefined;
}

export function renderSpecificProviderAccessFailureCopy(
  failure: ReturnType<typeof classifySpecificProviderAccessFailure>,
): string | undefined {
  if (failure === API_KEY_EXPIRED_ERROR_CODE) {
    // Keep the existing plain-channel and recorded-copy forms in sync.
    return `⚠️ ${API_KEY_EXPIRED_USER_TEXT}`;
  }
  return failure && renderClassifiedAssistantRequestFailureCopy({ code: failure });
}

function renderCompletedWorkGuidance(retryAt?: string): string {
  return `Check the conversation for completed work before trying again${retryAt ? ` after ${retryAt}` : ""}.`;
}

export function renderContextOverflowReplyCopy(params: {
  checkWork?: boolean;
  retryAt?: string;
}): string {
  const guidance = params.checkWork
    ? renderCompletedWorkGuidance(params.retryAt)
    : "If your message is long, try a shorter version.";
  return `⚠️ This chat has more information than the model can accept at once. ${guidance}`;
}

export function renderSharedProviderFailureCopy(params: {
  reason: FailoverReason | "missing_auth" | "expired_key" | "login_refresh" | undefined;
  owner: boolean;
  retryAt?: string;
  checkWork?: boolean;
}): string | undefined {
  const { owner, reason, retryAt, checkWork } = params;
  const retry = checkWork
    ? undefined
    : retryAt
      ? `Try again after ${retryAt}.`
      : "Try again later.";
  const models = "The Gateway owner can check the connection under Models in the OpenClaw app.";
  const switchModel =
    "The Gateway owner can choose another model under Models in the OpenClaw app.";
  let cause: string;
  let action: string | undefined;
  switch (reason) {
    case "missing_auth":
      cause = "This assistant can’t reply because its AI service connection isn’t set up.";
      action = owner ? models : undefined;
      break;
    case "expired_key":
      cause = "The key this assistant uses for the AI service has expired.";
      action = owner
        ? "The Gateway owner can replace the expired key for this connection."
        : undefined;
      break;
    case "login_refresh":
      cause = "This assistant couldn’t renew its sign-in to the AI service.";
      action = owner ? models : undefined;
      break;
    case "auth":
    case "auth_permanent":
      cause = "This assistant couldn’t sign in to the AI service.";
      action = owner ? models : undefined;
      break;
    case "billing":
      cause = "The AI service reported a billing problem with the account this assistant uses.";
      action = owner
        ? "The Gateway owner can check that account’s billing with the AI service."
        : undefined;
      break;
    case "rate_limit":
    case "overloaded":
      cause =
        reason === "rate_limit"
          ? "The AI service is rate limiting this assistant."
          : "This assistant’s AI service is busy.";
      action = reason === "overloaded" && owner && checkWork ? switchModel : retry;
      break;
    case "session_expired":
      cause = "The previous AI conversation is no longer available.";
      action = owner
        ? "The Gateway owner can start a new conversation with /new and check Models in the OpenClaw app if this happens again."
        : "Someone with permission to reset this chat can start a new conversation with /new.";
      break;
    case "context_overflow":
      return renderContextOverflowReplyCopy({ checkWork, retryAt });
    case "timeout":
      if (!checkWork) {
        return undefined;
      }
      cause = "The request to this assistant’s AI service timed out.";
      break;
    case "server_error":
      cause = "This assistant’s AI service couldn’t complete the request.";
      action = owner ? switchModel : retry;
      break;
    case "route_unavailable":
      cause = "The AI service can’t serve the model this assistant uses right now.";
      action = owner ? switchModel : undefined;
      break;
    case "model_not_found":
      cause = "The AI service couldn’t find the model this assistant uses.";
      action = owner ? switchModel : undefined;
      break;
    case "tls_certificate":
      cause = "This assistant couldn’t connect securely to the AI service.";
      action = owner
        ? "The Gateway owner can check the certificate for that connection."
        : undefined;
      break;
    default:
      return undefined;
  }
  const status = checkWork ? ` ${renderCompletedWorkGuidance(retryAt)}` : "";
  return `⚠️ ${cause}${status}${action ? ` ${action}` : ""}`;
}

export function renderStorageFailureSummary(
  storageFailure: GatewayStorageFailure | undefined,
): string | undefined {
  return storageFailure ? STORAGE_FAILURE_COPY[storageFailure] : undefined;
}

export function renderAssistantRequestFailureCopy(
  facts: AssistantRequestFailureCopyFacts,
): string | undefined {
  if (facts.storageFailure) {
    return `⚠️ ${STORAGE_FAILURE_COPY[facts.storageFailure]} ${ERROR_DETAILS_HINT}`;
  }
  if (facts.code === "incomplete_tool_call") {
    return "⚠️ The task couldn't finish. Some actions may have completed; check their results before continuing.";
  }
  if (facts.code === DEGENERATE_OUTPUT_ERROR_CODE) {
    return "⚠️ The model returned only blank output in a tool call, so OpenClaw stopped this reply. Earlier actions in this turn may have completed; ask it to continue, or choose another model.";
  }
  const copy = renderClassifiedAssistantRequestFailureCopy(facts);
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
  return `⚠️ OpenClaw couldn't finish this reply. ${ERROR_DETAILS_HINT}`;
}

export function renderRuntimeCoordinationFailureCopy(code: string | undefined): string | undefined {
  const copy = code ? RUNTIME_COORDINATION_FAILURE_CODE_COPY[code] : undefined;
  return copy ? `⚠️ ${copy}` : undefined;
}

type FailureCopyOptions = {
  includeRawFormatDetails?: boolean;
};

export function renderFormatErrorCopy(raw: string, options?: FailureCopyOptions): string {
  const trimmed = raw.trim();
  const normalized =
    extractErrorHttpStatus(trimmed)?.rest ?? trimmed.replace(ERROR_PREFIX_RE, "").trim();
  let candidate = extractErrorHttpStatus(normalized)?.rest ?? normalized;
  for (let depth = 0; depth < 4; depth++) {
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
    return "OpenClaw couldn't read this conversation's history. Ask the Gateway operator to try `openclaw doctor --fix`. If it still fails, preserve the history and contact support with the Gateway logs.";
  }
  const embeddingModel = candidate.match(/^"([\w./:-]{1,200})" does not support chat$/u)?.[1];
  if (embeddingModel) {
    const model = escapeMarkdownText(redactSensitiveText(embeddingModel, { mode: "tools" }));
    return `${model} is an embedding model and cannot chat; pick a chat model with /model (or remove it from models.providers.ollama.models).`;
  }
  if (PROVIDER_CACHE_CONTROL_LIMIT_RE.test(candidate)) {
    return "The AI service couldn't accept this conversation. Start a new conversation with /new, or choose another model in the OpenClaw app.";
  }
  if (isUnsupportedReasoningEffortParameterError(candidate)) {
    return "This model endpoint does not support reasoning_effort. Set compat.supportsReasoningEffort: false on this model in your custom provider configuration and try again.";
  }
  if (candidate.length > 300 || !PROVIDER_OUTPUT_TOKEN_LIMIT_RE.test(candidate)) {
    if (!candidate || /^[{<]/u.test(candidate)) {
      return PROVIDER_SCHEMA_REJECTION_USER_TEXT;
    }
    if (candidate.startsWith("[")) {
      try {
        JSON.parse(candidate);
        return PROVIDER_SCHEMA_REJECTION_USER_TEXT;
      } catch {
        if (!/^\[[a-z_$][\w$.-]*\](?:\s|:|$)/iu.test(candidate)) {
          return PROVIDER_SCHEMA_REJECTION_USER_TEXT;
        }
      }
    }
    if (options?.includeRawFormatDetails === false) {
      return PROVIDER_SCHEMA_REJECTION_USER_TEXT;
    }
    const detail = redactProviderFailureText(candidate)
      .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
      .trim();
    if (!detail) {
      return PROVIDER_SCHEMA_REJECTION_USER_TEXT;
    }
    const bounded = detail.length > 600 ? `${truncateUtf16Safe(detail, 600)}…` : detail;
    return formatProviderRejectionMarkdown(bounded);
  }
  return "The reply length is set too high for this model. Lower its reply limit in the OpenClaw app settings, or choose another model.";
}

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
  if (message.errorCode === UNSUPPORTED_SERVICE_TIER_ERROR_CODE) {
    return renderAssistantRequestFailureCopy({ code: message.errorCode });
  }
  if (message.errorCode === "item_conflict" || message.errorMessage === ITEM_CONFLICT_USER_TEXT) {
    return ITEM_CONFLICT_USER_TEXT;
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
      return ITEM_CONFLICT_USER_TEXT;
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
    if (copy !== PROVIDER_SCHEMA_REJECTION_USER_TEXT) {
      return copy;
    }
  }
  return undefined;
}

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

export function renderSandboxMountTimeoutCopy(message: string): string | undefined {
  if (message.split(" | ", 1)[0] !== "Sandbox container mount inspection timed out.") {
    return undefined;
  }
  return "Sandbox setup timed out while checking the container mounts. Try again. If it happens again, ask an operator to check the container engine.";
}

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
  for (const copy of [
    MODEL_REQUEST_POLICY_DENIED_TEXT,
    API_KEY_EXPIRED_USER_TEXT,
    MODEL_MEMORY_FAILURE_COPY,
    ...ASSISTANT_REQUEST_FAILURE_COPY,
  ]) {
    if (copy && (raw === copy || raw === `⚠️ ${copy}`)) {
      return `⚠️ ${copy}`;
    }
  }
  const sandboxMountTimeoutCopy = renderSandboxMountTimeoutCopy(raw);
  if (sandboxMountTimeoutCopy) {
    return sandboxMountTimeoutCopy;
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
