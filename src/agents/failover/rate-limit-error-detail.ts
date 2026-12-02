import {
  extractLeadingHttpStatus,
  isCloudflareOrHtmlErrorPage,
  parseApiErrorInfo,
  POSSIBLE_TOOL_SIDE_EFFECTS_NOTE,
} from "../../shared/assistant-error-format.js";
import { ERROR_PREFIX_RE } from "./assistant-request-failure-copy.js";

const PROVIDER_RATE_LIMIT_MESSAGE_MAX_LENGTH = 300;
const RATE_LIMIT_SPECIFIC_HINT_RE =
  /\bmin(ute)?s?\b|\bhours?\b|\bseconds?\b|\btry again (?:in|at)\b|\bresets?\b|\bplan\b|\bquota\b|重置|分钟|小时|秒后|额度|配额/i;

/** Codex startup failures may reach chat before they acquire failover attribution. */
export function isCodexUsageLimitPromptError(error: unknown): boolean {
  return error instanceof Error && error.name === "CodexUsageLimitPromptError";
}

export function extractProviderRateLimitMessage(raw: string): string | undefined {
  const withoutPrefix = raw.replace(ERROR_PREFIX_RE, "").trim();
  const info = parseApiErrorInfo(raw) ?? parseApiErrorInfo(withoutPrefix);
  const candidate =
    info?.message ?? (extractLeadingHttpStatus(withoutPrefix)?.rest || withoutPrefix);
  if (!candidate || !RATE_LIMIT_SPECIFIC_HINT_RE.test(candidate)) {
    return undefined;
  }
  if (isCloudflareOrHtmlErrorPage(withoutPrefix)) {
    return undefined;
  }
  const trimmed = candidate.trim().replace(/\s+\((?:rate_limit|overloaded|unknown)\)$/iu, "");
  if (
    trimmed.length > PROVIDER_RATE_LIMIT_MESSAGE_MAX_LENGTH ||
    trimmed.startsWith("{") ||
    /^(?:<!doctype\s+html\b|<html\b)/i.test(trimmed)
  ) {
    return undefined;
  }
  return `⚠️ ${trimmed}`;
}

/** Only the Codex harness formats these usage-limit notices. */
export function renderCodexUsageLimitCopy(raw: string): string | undefined {
  const text = raw.replace(/^⚠️\s*/u, "");
  if (
    !text.startsWith("Codex reported a usage or quota limit.") &&
    !text.startsWith("Codex rejected the request with a usage-limit error,")
  ) {
    return undefined;
  }
  // The host appends this note after rendering the provider notice.
  const suffix = ` ${POSSIBLE_TOOL_SIDE_EFFECTS_NOTE}`;
  const hasNote = text.endsWith(suffix);
  const body = hasNote ? text.slice(0, -suffix.length) : text;
  // The quota and reset come first. Long optional provider advice must not
  // replace those complete sentences with a generic retry.
  const end = body.lastIndexOf(". ", PROVIDER_RATE_LIMIT_MESSAGE_MAX_LENGTH - 1);
  const bounded =
    body.length > PROVIDER_RATE_LIMIT_MESSAGE_MAX_LENGTH && end >= 0
      ? body.slice(0, end + 1)
      : body;
  const notice = extractProviderRateLimitMessage(bounded);
  return notice && hasNote ? notice + suffix : notice;
}
