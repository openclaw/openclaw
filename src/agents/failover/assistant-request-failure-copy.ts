import { isIP } from "node:net";
import { extractBalancedJsonPrefix } from "@openclaw/normalization-core";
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
  type ApiRejection,
  captureApiRejection,
  extractErrorHttpStatus,
  formatGatewayCredentialError,
  formatTransportErrorCopy,
  parseApiErrorInfo,
} from "../../shared/assistant-error-format.js";
import { readStandaloneClaudeLimitReset } from "../../shared/claude-cli-usage-limit.js";
import { formatProviderRejectionMarkdown } from "../../shared/provider-rejection-text.js";
import {
  API_KEY_EXPIRED_ERROR_CODE,
  API_KEY_EXPIRED_USER_TEXT,
  ASSISTANT_REQUEST_FAILURE_COPY,
  ERROR_DETAILS_HINT,
  ERROR_DETAILS_SEPARATOR,
  ITEM_CONFLICT_USER_TEXT,
  PROVIDER_SCHEMA_REJECTION_USER_TEXT,
  renderClassifiedAssistantRequestFailureCopy,
} from "../../shared/provider-run-failure-presentation.js";
import {
  formatRunFailurePresentationText,
  HISTORY_SUMMARY_FAILED_MESSAGE,
  RUNNER_OFFLINE_PRESENTATION,
} from "../../shared/run-failure-notice.js";
import { escapeMarkdownText } from "../../shared/text/escape-markdown.js";
import {
  classifySummaryExplanation,
  isThinkingParentField,
  MAX_PROVIDER_ERROR_DEPTH,
  isValidationEnvelope,
  selectProviderRejection,
  type SelectedProviderRejection,
  readValidationContent,
} from "../embedded-agent-helpers/thinking-rejection.js";
import { MODEL_REQUEST_POLICY_DENIED_TEXT } from "../harness/errors.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../model-fallback.types.js";
import { failoverReasonFromClassification } from "./classification-rules.js";
import { classifyFailoverSignalCore } from "./classify-core.js";
import { isContextOverflowErrorFromTables } from "./context-overflow-tables.js";
import {
  CLI_INPUT_CLOSED_CODE,
  CLI_INPUT_CLOSED_LABEL,
  CLI_INPUT_CLOSED_TEXT,
  isFailoverError,
} from "./error.js";
import {
  isModelLoadMemoryErrorMessage,
  isServerErrorMessage,
  isSessionTranscriptValidationErrorMessage,
  isUnsupportedReasoningEffortParameterError,
  resolveExecutionApprovalFailureMessage,
} from "./message-patterns.js";
import { classifySpecificProviderAccessFailure } from "./provider-access-failure.js";
import { extractFailoverSignalDetails } from "./signal-details.js";
import type { FailoverReason } from "./signal.js";

export const ERROR_PREFIX_RE =
  /^(?:error|(?:[a-z][\w-]*\s+)?api\s*error|openai\s*error|anthropic\s*error|gateway\s*error|codex\s*error|request failed|failed|exception)(?:\s+\d{3})?[:\s-]+/i;
export { API_KEY_EXPIRED_ERROR_CODE, ERROR_DETAILS_HINT, PROVIDER_SCHEMA_REJECTION_USER_TEXT };
const PROVIDER_OUTPUT_TOKEN_LIMIT_RE =
  /^['"]?(max_(?:tokens|output_tokens|completion_tokens|new_tokens))['"]?\s*(?:[:=]\s*)?\(?(\d[\d,]*)\)?\s+exceeds?\b.{0,120}?\b(?:maximum|max|limit)\b(?:\s+(?:output\s+)?tokens?)?(?:\s+(?:is|of)|\s*[:=])?\s*\(?(\d[\d,]*)\)?(?:\D|$)/i;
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
  PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED:
    "Model settings changed during this reply. Check what finished before retrying.",
  codex_node_disconnected: "Codex execution node disconnected. Start a fresh attempt.",
  node_runner_update_required:
    "The device worker requires an update before it can host sessions. On the device, stop the node, run `openclaw update`, then start the node again, even if the update fails. If the update succeeds but the device is still refused, this Gateway may need a newer release than the device's update channel offers.",
  "runner-offline": formatRunFailurePresentationText(RUNNER_OFFLINE_PRESENTATION),
};

export const SESSION_REPLAY_ADMISSION_CONFLICT_NOTICE = "This chat changed. Check recent messages.";

const MODEL_MEMORY_FAILURE_COPY =
  "The model could not be loaded because the model server ran out of memory. Choose a smaller model or free up memory on the server, then try again.";
export const MODEL_MEMORY_FAILURE_NOTICE = `⚠️ ${MODEL_MEMORY_FAILURE_COPY}`;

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
  reason:
    | FailoverReason
    | "missing_auth"
    | "expired_key"
    | "login_refresh"
    | "gateway_credential_missing"
    | "gateway_provider_not_in_session"
    | undefined;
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
    case "gateway_provider_not_in_session":
      cause = "This assistant couldn’t sign in to the AI service.";
      action = owner
        ? "The Gateway owner can add the existing provider to this credential gateway session."
        : undefined;
      break;
    case "gateway_credential_missing":
      cause = "This assistant couldn’t sign in to the AI service.";
      action = owner
        ? "The Gateway owner can add or reconnect the provider in the credential gateway or vault."
        : undefined;
      break;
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
  const credentialCopy = formatGatewayCredentialError(undefined, facts.code);
  if (credentialCopy) {
    return credentialCopy;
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

export function renderCliInputClosedFailure(error: unknown): string | undefined {
  if (!isFailoverError(error)) {
    return undefined;
  }
  const { attempts, requested } = error;
  if (!attempts?.length) {
    return error.code === CLI_INPUT_CLOSED_CODE ? CLI_INPUT_CLOSED_TEXT : undefined;
  }
  if (!attempts.some((attempt) => attempt.code === CLI_INPUT_CLOSED_CODE)) {
    return undefined;
  }
  const failed = attempts.filter((attempt) => attempt.code !== MODEL_FALLBACK_SKIPPED_CODE);
  const summary = attempts.map(({ provider, model, code, reason }) => {
    const label =
      code === CLI_INPUT_CLOSED_CODE
        ? CLI_INPUT_CLOSED_LABEL
        : code === MODEL_FALLBACK_SKIPPED_CODE
          ? "skipped"
          : reason.replaceAll("_", " ");
    return `${provider}/${model}: ${label}`;
  });
  const subject = failed.length === attempts.length ? "All models" : "All attempted models";
  const text = `${subject} failed (${failed.length}): ${summary.join(" | ")}`;
  const selected = requested
    ? failed.find(
        ({ provider, model }) => provider === requested.provider && model === requested.model,
      )
    : failed[0];
  if (!selected || failed.every((attempt) => attempt.code === CLI_INPUT_CLOSED_CODE)) {
    return text;
  }
  const recovery =
    selected.code === CLI_INPUT_CLOSED_CODE
      ? CLI_INPUT_CLOSED_TEXT
      : renderAssistantRequestFailureCopy({
          reason: selected.reason,
          status: selected.status,
          code: selected.code,
        });
  return recovery ? `${text}\n${recovery}` : text;
}

export function renderRuntimeCoordinationFailureCopy(code: string | undefined): string | undefined {
  const copy = code ? RUNTIME_COORDINATION_FAILURE_CODE_COPY[code] : undefined;
  return copy ? `⚠️ ${copy}` : undefined;
}

type FailureCopyOptions = {
  includeRawFormatDetails?: boolean;
};

function readProviderErrorMessage(
  raw: string,
  purpose: "validation" | "detail" = "validation",
): string {
  const trimmed = raw.trim();
  const normalized =
    extractErrorHttpStatus(trimmed)?.rest ??
    (purpose === "validation" ? trimmed.replace(ERROR_PREFIX_RE, "").trim() : trimmed);
  let candidate = extractErrorHttpStatus(normalized)?.rest ?? normalized;
  for (let depth = 0; depth <= MAX_PROVIDER_ERROR_DEPTH; depth++) {
    // A nested rejection can carry both a proxy and a provider status. Compare
    // the same public prose as the selector, even inside another envelope.
    const content =
      extractErrorHttpStatus(candidate, purpose === "validation" ? "rejection" : "display")?.rest ??
      candidate;
    candidate = readValidationContent(content, purpose);
    if (depth === MAX_PROVIDER_ERROR_DEPTH) {
      break;
    }
    const parsedMessage = parseApiErrorInfo(candidate)?.message?.trim();
    if (!parsedMessage || parsedMessage === candidate) {
      break;
    }
    candidate = parsedMessage;
  }
  return candidate;
}

function sanitizeProviderErrorMessage(message: string): string {
  const detail = redactSensitiveText(message, { mode: "tools" })
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim();
  return detail.length > 600 ? `${truncateUtf16Safe(detail, 600)}…` : detail;
}

const PROVIDER_DETAIL_REASONS = new Set<FailoverReason | undefined>([
  undefined,
  "unknown",
  "unclassified",
  "auth",
  "auth_permanent",
  "billing",
  "rate_limit",
  "overloaded",
  "server_error",
  "route_unavailable",
  "timeout",
]);

const ECHOED_OUTPUT_PATTERN =
  /```[\s\S]*?(?:```|$)|`[^`]*`|"[^"]{24,}"|'[^']{24,}'|[{[][^{}[\]]*[}\]]/gu;

const IDENTIFIER_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b[a-z][\w+.-]*:\/\/\S+/giu, "[url]"],
  [/[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/gu, "[email]"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/gu, "[ip]"],
  [/(?:\b[a-z]:[/\\]|\\\\|~[/\\]|\.{0,2}\/)[^\s<>"']+/giu, "[path]"],
  [/\b(?=[a-z\d.-]*[a-z])[a-z\d][a-z\d.-]*:\d+\b/giu, "[host]"],
  [/\b(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}\b/giu, "[host]"],
  [
    /\b(?:org|user|usr|acct|account|proj|project|sess|team|ws)[-_][\w-]{4,}|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|\b\d{10,}\b|\b(?=\w*\d)(?=\w*[a-z])\w{24,}\b/giu,
    "[id]",
  ],
];

function stripIdentifiers(detail: string): string {
  return IDENTIFIER_PATTERNS.reduce(
    (value, [pattern, label]) => value.replace(pattern, label),
    detail
      .replace(/\[(?!output\])[\w.-]+\](?::\d+)?/giu, "[host]")
      .replace(/\[([\da-f:.]+(?:%[\w.-]+)?)\](?::\d+)?/giu, (match, host: string) =>
        isIP(host.split("%")[0] ?? "") ? "[ip]" : match,
      )
      .replace(/(?<![\w:])(?:[\da-f]{0,4}:){2,}[\da-f:.]*(?:%[\w.-]+)?(?![\w:])/giu, (host) => {
        const address = host.replace(/\.+$/u, "");
        const candidate = isIP(address.split("%")[0] ?? "") ? address : address.replace(/:$/u, "");
        return isIP(candidate.split("%")[0] ?? "") ? `[ip]${host.slice(candidate.length)}` : host;
      }),
  );
}

function sanitizeSharedErrorMessage(message: string): string {
  const sentence = sanitizeProviderErrorMessage(message.split(/\r?\n/u)[0] ?? "").split(
    /(?<=[.!?])\s/u,
  )[0];
  const detail = stripIdentifiers((sentence ?? "").replace(ECHOED_OUTPUT_PATTERN, "[output]"));
  return detail.length > 200 ? `${truncateUtf16Safe(detail, 200)}…` : detail;
}

function readTimeoutWatchdogDetail(raw: string): string | undefined {
  if (
    /^(?:Execution|Result processing) time limit reached; elapsed: \d+(?:\.\d+)?s; limit: \d+(?:\.\d+)?s; pending stage: (?:saving conversation progress|saving the response|waiting for turn notifications|not reported)\.$/u.test(
      raw,
    )
  ) {
    return raw;
  }
  const match = raw.match(
    /^LLM idle timeout \((\d+)s\): (no response from model|no model progress)$/iu,
  );
  return match
    ? `Model response watchdog limit: ${match[1]}s; elapsed time not reported; ${match[2]}`
    : undefined;
}

/**
 * Public pages a provider sends people to. A query string can identify the account, so it goes.
 * The address must end there: a longer path is some other page and stays redacted.
 */
const PUBLIC_SETTINGS_ADDRESS =
  /( claude\.ai\/settings\/usage |https:\/\/openrouter\.ai\/settings\/(?:credits|privacy)(?=[?\s"'\\]|[.,;:)]+(?:\s|$)|$))(?:\?[^\s"'\\]*)?/u;

function addressSuffix(raw: string): string {
  const address = PUBLIC_SETTINGS_ADDRESS.exec(raw)?.[1]?.trim();
  return address ? ` at ${address}` : "";
}

/** OpenRouter answers 404 when account privacy settings exclude every endpoint for a model. */
export function formatDataPolicyErrorCopy(raw: string): string | undefined {
  if (!/\bno endpoints\b[^]*\bdata policy\b/i.test(raw)) {
    return undefined;
  }
  return `Your privacy settings with this provider block this model. Change them${addressSuffix(raw) || " in your provider account"} and try again, or choose another model.`;
}

/** OpenRouter names its free daily quota by an internal key. */
function formatFreeDailyLimitCopy(raw: string): string | undefined {
  if (!/\bfree-models-per-day\b/i.test(raw)) {
    return undefined;
  }
  const credits = /\bcredits\b/i.test(raw) ? `, add credits${addressSuffix(raw)}` : "";
  return `You have used today's free requests. Try again after the daily limit resets${credits}, or connect another provider.`;
}

export function appendProviderErrorDetail(
  copy: string,
  raw: unknown,
  reason?: FailoverReason | null,
  code?: string,
  shared = false,
): string {
  if (
    typeof raw !== "string" ||
    !PROVIDER_DETAIL_REASONS.has(reason ?? undefined) ||
    code === "selected_auth_profile_unavailable" ||
    renderAssistantRequestFailureCopy({ code }) ||
    classifySpecificProviderAccessFailure({
      message: raw,
      code,
      status: extractErrorHttpStatus(raw)?.code,
    }) ||
    copy.includes(ERROR_DETAILS_SEPARATOR) ||
    formatTransportErrorCopy(raw)
  ) {
    return copy;
  }
  if (code === "openclaw.provider_headers_timeout") {
    return copy.includes(raw) ? copy : `${copy}${ERROR_DETAILS_SEPARATOR}${raw}`;
  }
  const genericTimeout =
    reason === "timeout" && /^(?:request|llm request)?\s*timed? out[.!]?$/iu.test(raw.trim());
  const watchdogDetail = reason === "timeout" ? readTimeoutWatchdogDetail(raw) : undefined;
  const message = watchdogDetail
    ? watchdogDetail
    : genericTimeout
      ? "Timeout stage and duration were not reported."
      : reason === "timeout"
        ? undefined
        : shared
          ? parseApiErrorInfo(raw)?.message
          : readProviderErrorMessage(raw, "detail");
  const plain =
    message && (formatDataPolicyErrorCopy(message) ?? formatFreeDailyLimitCopy(message));
  return appendSanitizedErrorDetail(copy, plain || message, shared);
}

function appendSanitizedErrorDetail(
  copy: string,
  message: string | undefined,
  shared: boolean,
): string {
  const detail =
    !message || /^[{[<]|\{"/u.test(message)
      ? ""
      : shared
        ? sanitizeSharedErrorMessage(message)
        : sanitizeProviderErrorMessage(message)
            .split(PUBLIC_SETTINGS_ADDRESS)
            .map((part, index) => (index % 2 ? part : stripIdentifiers(part)))
            .join("");
  return !detail ||
    copy.includes(ERROR_DETAILS_SEPARATOR) ||
    copy.includes(detail) ||
    copy.includes(escapeMarkdownText(detail))
    ? copy
    : `${copy}${ERROR_DETAILS_SEPARATOR}${detail}`;
}

export function appendFailoverErrorDetail(text: string, error: unknown, shared = false): string {
  if (!isFailoverError(error) || error.providerAuthoredUserMessage) {
    return text;
  }
  const { requested, attempts } = error;
  const attempt = requested
    ? attempts?.findLast((a) => a.provider === requested.provider && a.model === requested.model)
    : undefined;
  const useRequested = Boolean(
    attempt &&
    (attempt.errorIsProviderDiagnostic ||
      (attempt.reason === "timeout" && (attempt.timeout || attempt.cliTimeout))),
  );
  const selected = useRequested && attempt ? attempt : error;
  const raw = useRequested
    ? attempt?.errorIsProviderDiagnostic
      ? attempt.error
      : undefined
    : error.rawError;
  if (
    raw &&
    (formatTransportErrorCopy(raw) ||
      (selected.reason === "rate_limit" && readStandaloneClaudeLimitReset(raw)))
  ) {
    return text;
  }
  if (selected.reason === "timeout" && (selected.timeout || selected.cliTimeout)) {
    const phase = selected.timeout?.timeoutPhase;
    const stages = {
      queue: "waiting in the queue",
      preflight: "preparing the request",
      provider: "model request",
      tool_execution: "tool execution",
      post_turn: "processing the result",
      gateway_draining: "Gateway shutdown",
    };
    const cli = selected.cliTimeout;
    const parts = [
      `Stage: ${cli ? (cli.mode === "no-output" ? "waiting for CLI output" : "CLI execution") : phase ? stages[phase] : "not reported"}`,
      cli && Number.isFinite(cli.timeoutSeconds) && cli.timeoutSeconds >= 0
        ? `${cli.mode === "no-output" ? "no-output limit" : "execution limit"}: ${cli.timeoutSeconds}s`
        : (raw && readTimeoutWatchdogDetail(raw)) || "duration not reported",
    ];
    const retries = selected.timeout?.retryCount;
    if (retries !== undefined && Number.isSafeInteger(retries) && retries >= 0) {
      parts.push(`retries: ${retries}`);
    }
    return appendSanitizedErrorDetail(text, parts.join("; ") + ".", shared);
  }
  return appendProviderErrorDetail(text, raw, selected.reason, selected.code, shared);
}

// A saved preview may end inside a trace after a complete error. Only
// its matching field can veto a headline remedy. Never quote a fragment
// or use it for retry selection.
function readClippedHeadlineField(body: string, headline: string) {
  const prefix = /^\{\s*"error"\s*:\s*/u.exec(body);
  if (!prefix || !body.endsWith("... [truncated]")) {
    return undefined;
  }
  const value = extractBalancedJsonPrefix(body.slice(prefix[0].length));
  const error = value?.startIndex === 0 && safeParseJsonRecord(value.json);
  return error && error.message === headline
    ? normalizeLowercaseStringOrEmpty(error.param)
    : undefined;
}

// These diagnoses are fully specified by the headline. A clipped diagnostic
// cannot establish the final cache or reasoning failure behind a proxy.
function renderHeadlineRecovery(candidate: string, field?: string): string | undefined {
  // Transcript repair concerns local history. A rejected provider field
  // cannot establish a fault in the local store.
  if (!field && isSessionTranscriptValidationErrorMessage(candidate)) {
    return "OpenClaw couldn't read this conversation's history. Ask the Gateway operator to try `openclaw doctor --fix`. If it still fails, preserve the history and contact support with the Gateway logs.";
  }
  const embeddingModel = candidate.match(/^"([\w./:-]{1,200})" does not support chat$/u)?.[1];
  if (embeddingModel && (!field || field === "model")) {
    const model = escapeMarkdownText(redactSensitiveText(embeddingModel, { mode: "tools" }));
    return `${model} is an embedding model and cannot chat; pick a chat model with /model (or remove it from models.providers.ollama.models).`;
  }
  const limit = candidate.length <= 300 && candidate.match(PROVIDER_OUTPUT_TOKEN_LIMIT_RE)?.[1];
  if (limit && (!field || field === limit.toLowerCase())) {
    return "The reply length is set too high for this model. Lower its reply limit in the OpenClaw app settings, or choose another model.";
  }
  return undefined;
}

function renderFormatErrorCopy(
  raw: string,
  options?: FailureCopyOptions,
  rejectedParam?: string,
): string {
  const candidate = readProviderErrorMessage(raw);
  // Match the rejected parameter even when the prose names another one.
  // A nested reasoning.max_tokens budget is distinct from the reply cap.
  const field = rejectedParam?.toLowerCase();
  const recovery = renderHeadlineRecovery(candidate, field);
  if (recovery) {
    return recovery;
  }
  // Cache controls can belong to individual content blocks.
  if (
    (!field || /(?:^|\.)cache_control$/u.test(field)) &&
    PROVIDER_CACHE_CONTROL_LIMIT_RE.test(candidate)
  ) {
    return "The AI service couldn't accept this conversation. Start a new conversation with /new, or choose another model in the OpenClaw app.";
  }
  if (!candidate || isValidationEnvelope(candidate) || options?.includeRawFormatDetails === false) {
    return PROVIDER_SCHEMA_REJECTION_USER_TEXT;
  }
  return renderRejectionDetail(candidate);
}

function renderRejectionDetail(candidate: string) {
  const detail = sanitizeProviderErrorMessage(candidate);
  return detail ? formatProviderRejectionMarkdown(detail) : PROVIDER_SCHEMA_REJECTION_USER_TEXT;
}

type AssistantFormatFailure = {
  errorMessage?: unknown;
  errorBody?: unknown;
  errorType?: unknown;
  errorCode?: unknown;
};

type FormatFailureOptions = FailureCopyOptions & {
  failure?: ApiRejection;
  liveAssistant?: boolean;
};

function renderThinkingFailureCopy(
  failure: SelectedProviderRejection,
  options?: FormatFailureOptions,
) {
  const rejection = failure.thinking;
  const field = failure.param;
  if (rejection?.kind === "summary") {
    const detail = failure.explanation;
    if (
      options?.includeRawFormatDetails !== false &&
      detail &&
      !isValidationEnvelope(detail) &&
      detail === readProviderErrorMessage(failure.message)
    ) {
      const kind = classifySummaryExplanation(detail);
      if (kind) {
        return renderRejectionDetail(
          kind === "named" ? detail : `Invalid reasoning summary setting. ${detail}`,
        );
      }
    }
    return "The AI service rejected the reasoning summary setting. Use /model list to find another model, then try again.";
  }
  // Saved and thrown errors can carry just the headline of a summary failure.
  // Only the live assistant historically offered a hint from wording alone.
  if (
    rejection?.kind === "effort" &&
    rejection.requiresReasoning &&
    (options?.liveAssistant || (field && !isThinkingParentField(field)))
  ) {
    return (
      "Reasoning is required for this model endpoint. " +
      "Use /think minimal (or any non-off level) and try again."
    );
  }
  if (
    rejection?.kind === "unsupported-effort" &&
    isUnsupportedReasoningEffortParameterError(rejection.raw)
  ) {
    return "This model endpoint does not support reasoning_effort. Set compat.supportsReasoningEffort: false on this model in your custom provider configuration and try again.";
  }
  return undefined;
}

export function renderAssistantFormatFailureCopy(
  message: AssistantFormatFailure,
  reason?: FailoverReason | null,
  options?: FormatFailureOptions,
): string | undefined {
  const recovery = renderAssistantRequestFailureCopy({
    code: typeof message.errorCode === "string" ? message.errorCode : undefined,
  });
  if (recovery || message.errorMessage === ITEM_CONFLICT_USER_TEXT) {
    return recovery ?? ITEM_CONFLICT_USER_TEXT;
  }
  if (reason && reason !== "format") {
    return undefined;
  }
  const body = typeof message.errorBody === "string" ? message.errorBody.trim() : "";
  const raw =
    (typeof message.errorMessage === "string" && message.errorMessage.trim()) ||
    (parseApiErrorInfo(body, "rejection") && body);
  if (!raw) {
    return undefined;
  }
  const captured = options?.failure ?? captureApiRejection(raw, message);
  const failure = selectProviderRejection(captured, body);
  if (failure.kind === "item-conflict") {
    return ITEM_CONFLICT_USER_TEXT;
  }
  if (failure.kind === "upstream") {
    const { status } = failure;
    return renderAssistantRequestFailureCopy({
      status,
      reason: failoverReasonFromClassification(classifyFailoverSignalCore({ status })),
    });
  }
  if (failure.kind === "incomplete") {
    if (failure.canUseHeadline) {
      const headline = failure.headline ?? raw;
      const headlineCopy = renderHeadlineRecovery(
        headline,
        readClippedHeadlineField(body, headline),
      );
      if (headlineCopy) {
        return headlineCopy;
      }
    }
    return failure.headline && options?.includeRawFormatDetails !== false
      ? renderRejectionDetail(failure.headline)
      : renderAssistantRequestFailureCopy({ status: failure.status });
  }
  const thinking = renderThinkingFailureCopy(failure, options);
  if (thinking) {
    return thinking;
  }
  const status = extractErrorHttpStatus(raw)?.code ?? captured.status;
  if (
    reason !== "format" &&
    !(
      typeof message.errorType === "string" &&
      message.errorType.toLowerCase().includes("invalid_request")
    ) &&
    !failure.type?.toLowerCase().includes("invalid_request") &&
    status !== 400 &&
    status !== 422
  ) {
    return undefined;
  }
  const detail = failure.explanation;
  const visible =
    detail === undefined ||
    detail === raw ||
    detail === readProviderErrorMessage(failure.message) ||
    (body && detail === readProviderErrorMessage(body));
  const copy = renderFormatErrorCopy(
    detail ?? raw,
    visible ? options : { includeRawFormatDetails: false },
    failure.param,
  );
  return copy === PROVIDER_SCHEMA_REJECTION_USER_TEXT ? undefined : copy;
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
  const credentialCopy = formatGatewayCredentialError(
    raw,
    code,
    status,
    typeof message.errorBody === "string" ? message.errorBody : undefined,
  );
  if (!storageFailure && credentialCopy) {
    return credentialCopy;
  }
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
    HISTORY_SUMMARY_FAILED_MESSAGE,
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
  const observed = message.observedFailure;
  if (!classification?.reason || classification.reason === "format") {
    if (observed?.code === "item_conflict") {
      return ITEM_CONFLICT_USER_TEXT;
    }
    const formatCopy = renderAssistantFormatFailureCopy(message, classification?.reason, options);
    if (formatCopy) {
      return formatCopy;
    }
  }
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
