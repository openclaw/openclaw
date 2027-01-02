import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
type ErrorPattern = RegExp | string;

const MODEL_MEMORY_SIGNATURE_RE =
  /\bmodel requires more system memory\b|\bCUDA(?: error:)? out of memory\b/i;
const MODEL_EXECUTION_CONTEXT_RE =
  /\b(?:(?:load(?:ing)?|run(?:ning)?) (?:the |a )?model|model (?:load(?:ing)?|loader|inference)|llama(?:\.cpp|-server|_[a-z_]+)|ggml_[a-z0-9_]+)\b/gi;
const MODEL_MEMORY_FAILURE_RE =
  /\bout[ -]of[ -]memory\b|\b(?:insufficient|not enough) (?:(?:system|GPU|device|host) )?memory\b|\b(?:failed|unable) to allocate\b[^\r\n]{0,80}\b(?:memory|buffers?|graph)\b/i;

export function isModelLoadMemoryErrorMessage(raw: string): boolean {
  if (MODEL_MEMORY_SIGNATURE_RE.test(raw)) {
    return true;
  }
  for (const context of raw.matchAll(MODEL_EXECUTION_CONTEXT_RE)) {
    const nearby = raw.slice(
      Math.max(0, context.index - 160),
      context.index + context[0].length + 160,
    );
    if (MODEL_MEMORY_FAILURE_RE.test(nearby)) {
      return true;
    }
  }
  return false;
}

const EXECUTION_APPROVAL_FAILURE_MESSAGES = new Set([
  "Codex node execution approval expired before a decision. Retry the action and approve the new request.",
  "Codex node execution was denied. Retry the action and choose Allow once or Allow always to continue.",
  "Codex node execution requires an available approval reviewer.",
]);

export function resolveExecutionApprovalFailureMessage(
  raw: string | undefined,
): string | undefined {
  const message = raw?.trim().replace(/\s+\|\s+INVALID_REQUEST$/, "");
  return message && EXECUTION_APPROVAL_FAILURE_MESSAGES.has(message) ? message : undefined;
}

const STATED_TOKEN_SIZES_RE =
  /(?:\btpm\b|tokens per minute)[^.\n]*?\blimit\s+([\d,]+)[^.\n]*?\brequested\s+([\d,]+)/i;

function readStatedTokenCount(digits: string | undefined): number | undefined {
  const parsed = Number(digits?.replaceAll(",", ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function readProviderRequestSizeCeiling(errorMessage?: string) {
  if (!errorMessage) {
    return undefined;
  }
  const stated = STATED_TOKEN_SIZES_RE.exec(errorMessage);
  const limit = readStatedTokenCount(stated?.[1]);
  const requested = readStatedTokenCount(stated?.[2]);
  return limit !== undefined && requested !== undefined && requested > limit
    ? { requested, limit }
    : undefined;
}

export function isProviderRequestSizeCeilingError(errorMessage?: string): boolean {
  return readProviderRequestSizeCeiling(errorMessage) !== undefined;
}

export const INCOMPLETE_ASSISTANT_STREAM_RE =
  /^(?:[\w -]*stream ended (?:before (?:message_?stop|(?:a )?terminal (?:finish reason|response event|event))|without (?:a terminal )?finish[_ ]reason|with an incomplete frame)|Responses stream ended with unresolved tool calls)[.!]?$/i;
export const MALFORMED_SSE_MESSAGE_RE =
  /^Error reading response: malformed server-sent event JSON\.$/i;
export const TERMINATED_TRANSPORT_MESSAGE_RE = /^terminated$/i;
const PRE_DISPATCH_TOOL_CALL_REJECTION_MESSAGES = new Set([
  "Provider completed tool call with malformed JSON arguments",
  "Provider completed stream with an incomplete tool call",
  "Provider returned an incomplete or malformed tool call",
  "Mistral completed tool call has invalid JSON arguments",
  "Responses stream completed tool call with invalid JSON arguments",
]);

const GATEWAY_INVALID_TOOL_INPUT_RE =
  /^Upstream returned invalid tool input for '[^'\r\n]{1,128}'\.?$/;

export function isPreDispatchToolCallRejectionMessage(errorMessage?: string): boolean {
  if (errorMessage === undefined) {
    return false;
  }
  return (
    PRE_DISPATCH_TOOL_CALL_REJECTION_MESSAGES.has(errorMessage) ||
    errorMessage.startsWith("Provider completed stream with an incomplete tool call: ") ||
    GATEWAY_INVALID_TOOL_INPUT_RE.test(errorMessage.trim())
  );
}
const PERIODIC_USAGE_LIMIT_RE =
  /\bhit your (?:[\w-]+ ){0,2}limit\b[^\n]{0,40}\bresets?\b|\b(?:daily|weekly|monthly)(?:\/(?:daily|weekly|monthly))* (?:usage )?limit(?:s)?(?: (?:exhausted|reached|exceeded))?\b|已达到 Token Plan 用量上限|已达到每[日周月天](?:\/每[日周月天])*使用上限|(?:配额|额度)已用尽/i;

const HIGH_CONFIDENCE_AUTH_PERMANENT_PATTERNS = [
  /api[_ ]?key[_ ]?(?:revoked|deactivated|deleted)/i,
  /deactivated[_ ]workspace/i,
  "key has been disabled",
  "key has been revoked",
  "account has been deactivated",
  "not allowed for this organization",
  "organization has disabled claude subscription access",
] as const satisfies readonly ErrorPattern[];
const INVALID_API_KEY_RE =
  /(?:invalid[_ ]?api[_ ]?key(?![a-z0-9])|api[_ ]?key(?:[_ ]?(?:is[_ ]?)?(?:invalid(?![a-z0-9])|not[_ ]?valid(?![a-z0-9]))))/i;

export function isRejectedApiKeyMessage(raw: string): boolean {
  return (
    INVALID_API_KEY_RE.test(raw) ||
    /\b(?:incorrect[_ ]api[_ ]key|api[_ ]?key[_ ]?(?:has been |is )?(?:revoked|deactivated|deleted|disabled))\b/iu.test(
      raw,
    )
  );
}

const AMBIGUOUS_AUTH_ERROR_PATTERNS = [
  INVALID_API_KEY_RE,
  /could not (?:authenticate|validate).*(?:api[_ ]?key|credentials)/i,
  "permission_error",
] as const satisfies readonly ErrorPattern[];

const AUTH_HTTP_STATUS_RE =
  /^\s*(?:401|403)\b|\b(?:http(?:[ _-]?status)?|status(?:[ _-]?code)?|response(?:[ _-]?code)?|error(?:[ _-]?code)?)\b[\s:=#"'(]{0,6}(?:401|403)\b|["'](?:status|code)["']\s*:\s*["']?(?:401|403)\b/i;

const COMMON_AUTH_ERROR_PATTERNS = [
  "incorrect api key",
  "invalid token",
  "authentication",
  "re-authenticate",
  "oauth token refresh failed",
  "unauthorized",
  "forbidden",
  "access denied",
  "insufficient permissions",
  "insufficient permission",
  /missing scopes?:/i,
  /(?<!deadline )expired/i,
  AUTH_HTTP_STATUS_RE,
  "no credentials found",
  "no api key found",
  /\bfailed to (?:extract|parse|validate|decode)\b.*\btoken\b/,
] as const satisfies readonly ErrorPattern[];

const CJK_AUTH_ERROR_PATTERNS = [
  "无权访问",
  "认证失败",
  "鉴权失败",
  "密钥无效",
  "apikey 无效",
  /(?:当前\s*ak|ce-011).*?(?:违规请求|禁止访问)|(?:违规请求|禁止访问).*?(?:当前\s*ak|ce-011)/i,
  /\bce-011\b/i,
] as const satisfies readonly ErrorPattern[];

const ZAI_BILLING_CODE_1311_RE = /"code"\s*:\s*1311\b/;
const ZAI_AUTH_CODE_1113_RE = /"code"\s*:\s*1113\b/;
const VOLCENGINE_INVALID_SUBSCRIPTION_RE = /"code"\s*:\s*"InvalidSubscription"/i;
const STATUS_INTERNAL_SERVER_ERROR_RE = /\bstatus:\s*internal server error\b/i;
const STATUS_INTERNAL_SERVER_ERROR_WITH_500_RE =
  /^(?=[\s\S]*\bstatus:\s*internal server error\b)(?=[\s\S]*\bcode["']?\s*[:=]\s*500\b)/i;
const HTTP_5XX_STATUS_RE = /\bHTTP\s+5\d\d\b/i;
const BILLING_ERROR_HARD_402_RE =
  /["']?(?:status|code)["']?\s*[:=]\s*402\b|\bhttp\s*402\b|\berror(?:\s+code)?\s*[:=]?\s*402\b|^\s*402\s+payment/i;

const RATE_LIMIT_429_RE =
  /^\s*429\b|\b(?:https?|status(?:[ _-]?code)?|response(?:[ _-]?code)?|http(?:[ _-]?status)?)\b[\s:=#"'(]{0,6}429\b|["'](?:status|code)["']\s*:\s*429\b|\b429\b[\s:)\].,-]*(?:rate[_ -]?limit(?:ed|ing)?|too many requests|resource has been exhausted|quota(?:\s+(?:exceeded|exhausted|depleted|reached))?)\b/i;
// Provider request validation that names a published tool definition rather than
// the conversation, e.g. `tools.2.custom.input_schema: ...`. The index identifies
// a position in the request's tool array, so the text never names the tool.
const TOOL_DEFINITION_SCHEMA_REJECTION_RE = /\btools\.\d+\.(?:custom\.)?input_schema\b/i;

const ERROR_PATTERNS = {
  rateLimit: [
    /rate[_ ]limit|too many requests/i,
    RATE_LIMIT_429_RE,
    /too many (?:concurrent )?requests/i,
    /\bthrottl(?:ing[_]?exception|ing|ed)\b/i,
    /\bconcurrency limit\b.*\b(?:breached|reached)\b/i,
    "model_cooldown",
    "exceeded your current quota",
    /^you have exceeded your monthly quota\b/i,
    /\bresource[_ -]?exhausted\b/i,
    /\bquota[_ -]?exceeded\b/i,
    "usage limit",
    /\btpm\b/i,
    "tokens per minute",
    "tokens per day",
    "请求过于频繁",
    "调用频率",
    "频率限制",
    "配额不足",
    "配额已用尽",
    "额度不足",
    "额度已用尽",
  ],
  overloaded: [
    "overloaded",
    /\b(?:selected\s+)?model\s+(?:is\s+)?at capacity\b/i,
    /\bservice(?:[_ ]temporarily)?[_ ]unavailable\b/i,
    "high demand",
    "high load",
    "服务过载",
    "当前负载过高",
    "访问量过大",
  ],
  serverError: [
    MALFORMED_SSE_MESSAGE_RE,
    "an error occurred while processing",
    "internal server error",
    "internal_error",
    "server_error",
    "bad gateway",
    "gateway timeout",
    "upstream error",
    "upstream connect error",
    "connection reset",
    "内部错误",
    "服务器错误",
    "系统错误",
    "系统繁忙",
    "系统异常",
  ],
  timeout: [
    "timeout",
    "timed out",
    "deadline exceeded",
    "deadline expired",
    /^(?=[\s\S]*\bgot status:\s*internal\b)(?=[\s\S]*\bcode["']?\s*[:=]\s*500\b)/i,
    /^(?=[\s\S]*["']status["']\s*:\s*["']internal["'])(?=[\s\S]*["']code["']\s*:\s*500\b)/i,
    "connection error",
    "network error",
    "network request failed",
    "fetch failed",
    "socket hang up",
    /^stream disconnected before completion(?::[\s\S]*)?$/i,
    /^premature close of server response while trying to fetch\b/i,
    INCOMPLETE_ASSISTANT_STREAM_RE,
    "网络错误",
    "网络异常",
    "服务暂时不可用",
    "服务繁忙",
    "请求超时",
    "连接超时",
    "连接错误",
    /\b(?:econn(?:refused|reset|aborted)|enet(?:unreach|reset)|ehost(?:unreach|down)|e(?:socket)?timedout|epipe|enotfound|eai_again)\b/i,
    /without sending (?:any )?chunks?/i,
    /\breason:\s*(?:abort|malformed_response|network_error)\b/i,
    /\bfinish_reason:\s*(?:abort|malformed_response|network_error)\b/i,
    /\boperation was aborted\b/i,
    /\bstream (?:was )?(?:closed|aborted)\b/i,
    TERMINATED_TRANSPORT_MESSAGE_RE,
    /^stream_read_error$/i,
    /\bund_err_(?:socket|connect|headers?|body|req_content_length_mismatch|aborted|closed)\b/i,
    /^request failed$/i,
    /\brequest failed after repeated internal retries\b/i,
    /^llm request failed\.$/i,
  ],
  billing: [
    BILLING_ERROR_HARD_402_RE,
    /\breturned a billing error\b/i,
    /\b(?:got|returned|received)\s+(?:a\s+)?402\b(?!\s+records\b)/i,
    "payment required",
    "insufficient credits",
    /used\s+all\s+available\s+credits/i,
    /(?:monthly\s+)?spend(?:ing)?\s+limit/i,
    /insufficient[_ ]quota/i,
    /\b(?:go|free)usagelimiterror\b/i,
    "available balance",
    "out of budget",
    "credit balance",
    "plans & billing",
    /insufficient[_ ]balance/i,
    /\binsufficient\s+\w+\s+balance\b/i,
    "insufficient usd or diem balance",
    /requires?\s+more\s+credits/i,
    /out of extra usage/i,
    /draw from your extra usage/i,
    /extra usage is required(?: for long context requests)?/i,
    "余额不足",
    "欠费",
    VOLCENGINE_INVALID_SUBSCRIPTION_RE,
    /\bdoes not have a valid coding\s*plan subscription\b/i,
    ZAI_BILLING_CODE_1311_RE,
    /\bcurrent\s+subscription\s+plan\b.*\b(?:does\s+not|doesn't|not)\b.*\binclude\s+access\b/i,
    /\bmodel\b.*\bnot\s+available\b.*\bcurrent\s+plan\b/i,
  ],
  authPermanent: HIGH_CONFIDENCE_AUTH_PERMANENT_PATTERNS,
  auth: [
    ...AMBIGUOUS_AUTH_ERROR_PATTERNS,
    ...COMMON_AUTH_ERROR_PATTERNS,
    ZAI_AUTH_CODE_1113_RE,
    ...CJK_AUTH_ERROR_PATTERNS,
  ],
  format: [
    "string should match pattern",
    "tool_use.id",
    "tool_use_id",
    "invalid request format",
    /tool call id was.*must be/i,
    "does not support assistant message prefill",
    "conversation must end with a user message",
    /agent harness .* does not support .*provider is not one of/i,
    // A rejected tool definition is a property of the published tool set, not of
    // the candidate model: every fallback candidate is offered the same tools and
    // fails identically. Classify it so the ladder reports the tool-definition
    // fault instead of "unknown", which reads as an unexplained dead turn.
    TOOL_DEFINITION_SCHEMA_REJECTION_RE,
    // Anthropic Messages rejects a union at the root of a tool input schema.
    "input_schema does not support oneof, allof, or anyof at the top level",
  ],
} as const;

const BILLING_ERROR_HEAD_RE =
  /^(?:error[:\s-]+)?billing(?:\s+error)?(?:[:\s-]+|$)|^(?:error[:\s-]+)?(?:credit balance|insufficient credits?|payment required|http\s*402\b)/i;
function matchesErrorPatterns(raw: string, patterns: readonly ErrorPattern[]): boolean {
  if (!raw) {
    return false;
  }
  const value = normalizeLowercaseStringOrEmpty(raw);
  return patterns.some((pattern) =>
    pattern instanceof RegExp ? pattern.test(value) : value.includes(pattern),
  );
}

export function matchesFormatErrorPattern(raw: string): boolean {
  return matchesErrorPatterns(raw, ERROR_PATTERNS.format);
}
export function isUnsupportedReasoningEffortParameterError(raw: string, code?: string): boolean {
  if (/supported values(?: are)?:/i.test(raw)) {
    return false;
  }
  return (
    code === "unsupported_parameter" ||
    /\b(?:unknown|unrecognized|unsupported|unexpected)\s+(?:field|parameter|(?:keyword\s+)?argument)\s*:?\s*["'`\\]*reasoning_effort(?![\w./-])/i.test(
      raw,
    ) ||
    /(?<![\w./-])reasoning_effort["'`\\]*\s+(?:parameter\s+)?(?:is\s+)?(?:not supported|unsupported)\b/i.test(
      raw,
    )
  );
}
export function isSessionTranscriptValidationErrorMessage(raw: string): boolean {
  return /\b(?:invalid session transcript entry|persisted legacy session transcripts require doctor\/import migration)\b/i.test(
    raw,
  );
}
export function isRateLimitErrorMessage(raw: string): boolean {
  return matchesErrorPatterns(raw, ERROR_PATTERNS.rateLimit);
}
export function isPlainRequestAbort(message: string | undefined, code?: string): boolean {
  return (
    (!code || code === "ABORT_ERR" || code === "20") &&
    /^(?:AbortError:\s*)?(?:(?:the|this) )?(?:operation was aborted|request (?:was )?aborted)\.?(?: \| 20)?$/i.test(
      message?.trim() ?? "",
    )
  );
}

export function isTimeoutErrorMessage(raw: string): boolean {
  return matchesErrorPatterns(raw, ERROR_PATTERNS.timeout);
}

const PROVIDER_COMPLETED_ERROR_FINISH_REASON_PATTERNS = [
  /\bfinish_reason:\s*error\b/i,
  /\breason:\s*error\b/i,
] as const satisfies readonly ErrorPattern[];
export function isProviderCompletedErrorFinishReasonMessage(raw: string): boolean {
  return matchesErrorPatterns(raw, PROVIDER_COMPLETED_ERROR_FINISH_REASON_PATTERNS);
}
export function isPeriodicUsageLimitErrorMessage(raw: string): boolean {
  return PERIODIC_USAGE_LIMIT_RE.test(raw);
}
export function isBillingErrorMessage(raw: string): boolean {
  const value = normalizeLowercaseStringOrEmpty(raw);
  if (!value) {
    return false;
  }
  if ([...raw.matchAll(/(?:^|\n)##\s+\S/g)].length > 1) {
    return false;
  }
  if (matchesErrorPatterns(value, ERROR_PATTERNS.billing)) {
    return true;
  }
  if (!BILLING_ERROR_HEAD_RE.test(raw)) {
    return false;
  }
  return ["upgrade", "credits", "payment", "purchase", "subscription", "plan"].some((hint) =>
    value.includes(hint),
  );
}
export function isAuthPermanentErrorMessage(raw: string): boolean {
  return matchesErrorPatterns(raw, ERROR_PATTERNS.authPermanent);
}
const AUTH_WRAPPED_UPSTREAM_TRANSIENT_STATUS_RE =
  /\b(?:authentication\s+failed|failed\s+to\s+authenticate)\s*\(\s*(?:(?:http\s+)?status\s*[:=]\s*)?(429|5\d{2})\s*\)/i;
const TOO_MANY_CONCURRENT_REQUESTS_RE = /\btoo many concurrent requests\b/i;

export function extractAuthWrappedTransientHttpStatus(raw: string | undefined): number | undefined {
  if (!raw || isAuthPermanentErrorMessage(raw)) {
    return undefined;
  }
  const match = AUTH_WRAPPED_UPSTREAM_TRANSIENT_STATUS_RE.exec(raw);
  if (!match) {
    return undefined;
  }
  const code = Number(match[1]);
  return Number.isInteger(code) && (code === 429 || (code >= 500 && code <= 599))
    ? code
    : undefined;
}

export function isTooManyConcurrentRequestsErrorMessage(raw: string | undefined): boolean {
  return Boolean(
    raw && !isAuthPermanentErrorMessage(raw) && TOO_MANY_CONCURRENT_REQUESTS_RE.test(raw),
  );
}
export function isAuthErrorMessage(raw: string): boolean {
  return (
    !resolveExecutionApprovalFailureMessage(raw) &&
    extractAuthWrappedTransientHttpStatus(raw) === undefined &&
    !isTooManyConcurrentRequestsErrorMessage(raw) &&
    matchesErrorPatterns(raw, ERROR_PATTERNS.auth)
  );
}
export function isOverloadedErrorMessage(raw: string): boolean {
  return matchesErrorPatterns(raw, ERROR_PATTERNS.overloaded);
}
export function isServerErrorMessage(raw: string): boolean {
  const value = normalizeLowercaseStringOrEmpty(raw);
  if (!value) {
    return false;
  }
  if (STATUS_INTERNAL_SERVER_ERROR_WITH_500_RE.test(value) || HTTP_5XX_STATUS_RE.test(value)) {
    return true;
  }
  const scrubbed = value.replace(STATUS_INTERNAL_SERVER_ERROR_RE, "").trim();
  if (scrubbed === "") {
    return true;
  }
  return matchesErrorPatterns(scrubbed, ERROR_PATTERNS.serverError);
}

const FAILOVER_AGGREGATE_PREFIX_RE = /^all(?: [\w-]+)? models failed \(\d+\):\s*/i;
const FAILOVER_AGGREGATE_LEG_SPLIT_RE = /\s\|\s|;\s(?=\S+\/\S+:\s)/;
const FAILOVER_LEG_ROUTE_PREFIX_RE = /^\S+\/\S+:\s+/;

export function splitFailoverAggregateLegs(raw: string): string[] {
  const withoutPrefix = raw.trim().replace(FAILOVER_AGGREGATE_PREFIX_RE, "");
  if (withoutPrefix === raw.trim()) {
    return [];
  }
  return withoutPrefix
    .split(FAILOVER_AGGREGATE_LEG_SPLIT_RE)
    .map((leg) => leg.trim().replace(FAILOVER_LEG_ROUTE_PREFIX_RE, "").trim())
    .filter(Boolean);
}
