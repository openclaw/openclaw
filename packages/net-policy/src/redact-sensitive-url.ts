import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

type ConfigUiHintTags = {
  tags?: string[];
};

export const SENSITIVE_URL_HINT_TAG = "url-secret";

const SENSITIVE_URL_QUERY_PARAM_NAMES = new Set([
  "token",
  "key",
  "api_key",
  "apikey",
  "secret",
  "access_token",
  "auth_token",
  "password",
  "pass",
  "passwd",
  "auth",
  "jwt",
  "session",
  "id_token",
  "code",
  "client_secret",
  "app_secret",
  "hook_token",
  "refresh_token",
  "signature",
  "x_amz_signature",
  "x_amz_security_token",
  "private_key",
  "credential",
  "authorization",
  "sig",
  "x_api_key",
  "x_access_token",
  "x_auth_token",
]);
// Accept the run-together spelling of every name above (`accesstoken` for
// `access_token`) so a missing separator cannot defeat recognition.
const SENSITIVE_URL_QUERY_PARAM_NAMES_WITHOUT_SEPARATORS = new Set(
  Array.from(SENSITIVE_URL_QUERY_PARAM_NAMES, (name) => name.replaceAll("_", "")),
);
// Words that mark a credential wherever they appear as a whole `_`-separated
// segment (`webhookSecret`, `url_signature`). Deliberately excludes `token` and
// `key`, which also appear in non-secret names such as `token_count`.
const SENSITIVE_URL_QUERY_PARAM_SEGMENT_WORDS = new Set([
  "secret",
  "password",
  "passwd",
  "credential",
  "credentials",
  "signature",
  "jwt",
  "bearer",
]);
// Words that describe a credential instead of carrying one: `signature_algorithm`
// names the algorithm, `SignatureVersion=2` the signing protocol. The segment rule
// above would read the `signature` in them as a credential marker and mask the
// diagnostic, which https://github.com/openclaw/openclaw/pull/116957 kept readable
// when it unified credential-query classification. Only the segment rule consults
// this: an exact name such as `signature` stays redacted.
const CREDENTIAL_METADATA_SEGMENT_WORDS = new Set([
  "algorithm",
  "algo",
  "method",
  "scheme",
  "version",
  "type",
  "format",
  "encoding",
  "expiry",
  "expires",
  "expiration",
  "ttl",
  "length",
  "count",
]);
// Align with FORM_BODY_KEY_SEPARATOR_RE: category-Lo Hangul fillers can splice sensitive names.
const URL_QUERY_NAME_SEPARATOR_RE = /[\p{C}\p{Z}\u115F\u1160\u3164\uFFA0+]/gu;
const SUFFIXED_OR_SCOPED_TOKEN_QUERY_PARAM_RE = /(?:^|_)token(?:_[a-f0-9]{16,})?$/u;

const TELEGRAM_BOT_TOKEN_PATH_RE = /\/bot\d{6,}(?::|%3[aA])[A-Za-z0-9_-]{20,}(?=\/|$)/giu;
const MAX_NESTED_URL_REDACTION_DEPTH = 8;
const URL_SCHEME_RE = /(?:^|[^a-z\d+.-])[a-z][a-z\d+.-]{0,31}:/iu;
const SPECIAL_SCHEME_AUTHORITY_RE = /\b(?:https?|wss?|ftp):[\\/]{0,2}[^\\/?#\s]*/giu;
const SPECIAL_SCHEME_SPILLED_USERINFO_RE =
  /\b(?:https?|wss?|ftp):(?:[\\/]{0,2}[^\s]*@[^\\/?#\s]*|[^\s]*)/giu;
const PROTOCOL_RELATIVE_AUTHORITY_RE = /[\\/]{2,}[^\\/?#\s]*/gu;
const DOTTED_HOST_PREFIX_RE = /^[^/?#\s][^/?#\s.]*\.[^/?#\s]+(?:[/?#]|$)/u;

type UrlRedactionResult = { value: string; parsedWholeUrl: boolean };

function redactSensitiveUrlPath(value: string): string {
  return value.replace(TELEGRAM_BOT_TOKEN_PATH_RE, "/bot***");
}

/**
 * Drops array and index subscripts, which address the same parameter:
 * `token[]`, `token[0]`.
 *
 * A forward scan rather than `/\[[^\]]*\]/g`: query names are unbounded here,
 * and that expression rescans the remaining suffix at every `[` it cannot
 * close, which is quadratic on input like `"[".repeat(n)`. Removing each `[`
 * through the first following `]` matches what the expression accepted, and the
 * cursor only moves forward.
 */
function stripUrlQueryParamSubscripts(name: string): string {
  if (!name.includes("[")) {
    return name;
  }
  let stripped = "";
  let index = 0;
  for (;;) {
    const open = name.indexOf("[", index);
    if (open < 0) {
      return stripped + name.slice(index);
    }
    const close = name.indexOf("]", open + 1);
    if (close < 0) {
      return stripped + name.slice(index);
    }
    stripped += name.slice(index, open);
    index = close + 1;
  }
}

/**
 * Collapses spelling variants of one parameter name onto a single canonical
 * `_`-separated form, so `accessToken`, `access-token`, `access.token` and
 * `access_token[]` all compare equal to `access_token`. Without this the
 * snake_case name was redacted while the camelCase spelling that most JSON and
 * JS APIs actually use leaked the credential.
 *
 * Every step is linear in the name's length: logging and URL diagnostics call
 * this synchronously on names no one has bounded.
 */
function canonicalizeUrlQueryParamName(name: string): string {
  return (
    normalizeLowercaseStringOrEmpty(
      stripUrlQueryParamSubscripts(name)
        // camelCase and PascalCase word starts: `accessToken`, `oauth2Token`.
        .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1_$2")
        // Trailing word after an acronym run: `APIKey` -> `API_Key`. The leading
        // uppercase is a fixed-width lookbehind, not `\p{Lu}+`, so a long
        // uppercase name has no run to backtrack through.
        .replace(/(?<=\p{Lu})(\p{Lu}\p{Ll})/gu, "_$1"),
    )
      .replace(/[-.]/gu, "_")
      // Collapse before trimming so the trim never sees a run to backtrack over.
      .replace(/_+/gu, "_")
      .replace(/^_+|_+$/gu, "")
  );
}

/**
 * The pre-canonicalization spelling: lowercased with `-` mapped to `_`.
 * Recognition also runs on this form so that splitting camelCase can never
 * make a name that used to be redacted stop matching. Splitting a digit from an
 * uppercase letter turns `token_0123456789ABCDEF` into `token_0123456789_abcdef`,
 * which the scoped-token suffix no longer accepts.
 */
function legacyUrlQueryParamName(name: string): string {
  return normalizeLowercaseStringOrEmpty(name).replaceAll("-", "_");
}

function normalizeUrlQueryParamName(name: string): {
  value: string;
  legacyValue: string;
  unresolvedEncoding: boolean;
} {
  let current = name.replace(URL_QUERY_NAME_SEPARATOR_RE, "");
  for (let depth = 0; depth <= MAX_NESTED_URL_REDACTION_DEPTH; depth += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current).replace(URL_QUERY_NAME_SEPARATOR_RE, "");
    } catch {
      break;
    }
    if (decoded === current) {
      return {
        value: canonicalizeUrlQueryParamName(current),
        legacyValue: legacyUrlQueryParamName(current),
        unresolvedEncoding: false,
      };
    }
    current = decoded;
  }
  return {
    value: canonicalizeUrlQueryParamName(current),
    legacyValue: legacyUrlQueryParamName(current),
    unresolvedEncoding: current.includes("%"),
  };
}

function looksLikeNestedUrlValue(value: string): boolean {
  if (URL_SCHEME_RE.test(value)) {
    return true;
  }
  const authorityIndex = value.search(/\/\/|\\\\/u);
  if (authorityIndex >= 0 && value.includes("@", authorityIndex + 2)) {
    return true;
  }
  const queryIndex = value.search(/[?&]/u);
  if (queryIndex >= 0 && value.includes("=", queryIndex + 1)) {
    return true;
  }
  const fragmentIndex = value.indexOf("#");
  if (fragmentIndex >= 0 && value.includes("=", fragmentIndex + 1)) {
    return true;
  }
  return /%[\da-f]{2}/iu.test(value);
}

/**
 * True when a canonical name carries a credential marker as a whole segment and
 * no segment turns the name into metadata about that credential. One pass over
 * the segments, so a long name cannot cost more than its length.
 */
function hasSensitiveSegmentWord(canonical: string): boolean {
  let marked = false;
  for (const segment of canonical.split("_")) {
    if (CREDENTIAL_METADATA_SEGMENT_WORDS.has(segment)) {
      return false;
    }
    marked ||= SENSITIVE_URL_QUERY_PARAM_SEGMENT_WORDS.has(segment);
  }
  return marked;
}

/** True for auth-like URL query parameter names that should be redacted. */
export function isSensitiveUrlQueryParamName(name: string): boolean {
  const normalized = normalizeUrlQueryParamName(name);
  if (normalized.unresolvedEncoding) {
    return true;
  }
  const canonical = normalized.value;
  const legacy = normalized.legacyValue;
  return (
    SENSITIVE_URL_QUERY_PARAM_NAMES.has(legacy) ||
    SUFFIXED_OR_SCOPED_TOKEN_QUERY_PARAM_RE.test(legacy) ||
    SENSITIVE_URL_QUERY_PARAM_NAMES.has(canonical) ||
    SENSITIVE_URL_QUERY_PARAM_NAMES_WITHOUT_SEPARATORS.has(canonical.replaceAll("_", "")) ||
    SUFFIXED_OR_SCOPED_TOKEN_QUERY_PARAM_RE.test(canonical) ||
    hasSensitiveSegmentWord(canonical)
  );
}

export function isSensitiveUrlConfigPath(path: string): boolean {
  return (
    path.endsWith(".baseUrl") ||
    path.endsWith(".httpUrl") ||
    path.endsWith(".cdpUrl") ||
    path.endsWith(".request.proxy.url") ||
    /^channels\.[^.]+(?:\.accounts\.[^.]+)?\.proxy$/.test(path) ||
    /(?:^|\.)tts(?:\.personas\.[^.]+)?\.providers\.[^.]+\.proxy$/.test(path) ||
    /^talk\.providers\.[^.]+\.proxy$/.test(path) ||
    /^(?:nodeHost\.)?mcp\.servers\.(?:\*|[^.]+)\.url$/.test(path)
  );
}

export function hasSensitiveUrlHintTag(hint: ConfigUiHintTags | undefined): boolean {
  return (
    hint?.tags?.some((tag) => normalizeLowercaseStringOrEmpty(tag) === SENSITIVE_URL_HINT_TAG) ===
    true
  );
}

function redactDirectSensitiveUrl(value: string): string {
  try {
    const parsed = new URL(value);
    let mutated = false;
    const redactedPath = redactSensitiveUrlPath(parsed.pathname);
    if (redactedPath !== parsed.pathname) {
      parsed.pathname = redactedPath;
      mutated = true;
    }
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? "***" : "";
      parsed.password = parsed.password ? "***" : "";
      mutated = true;
    }
    const seenSensitiveKeys = new Set<string>();
    let redactedQuery = false;
    const entries = Array.from(parsed.searchParams).flatMap(
      ([key, entryValue]): Array<[string, string]> => {
        if (!isSensitiveUrlQueryParamName(key)) {
          return [[key, entryValue]];
        }
        redactedQuery = true;
        if (seenSensitiveKeys.has(key)) {
          return [];
        }
        seenSensitiveKeys.add(key);
        return [[key, "***"]];
      },
    );
    if (redactedQuery) {
      parsed.search = new URLSearchParams(entries).toString();
      mutated = true;
    }
    return mutated ? parsed.toString() : value;
  } catch {
    return value;
  }
}

function redactQueryString(value: string, depth: number): string {
  const params = new URLSearchParams(value);
  const redactedEntries: Array<[string, string]> = [];
  const seenSensitiveKeys = new Set<string>();
  let mutated = false;

  for (const [key, entryValue] of params) {
    if (isSensitiveUrlQueryParamName(key)) {
      mutated = true;
      if (!seenSensitiveKeys.has(key)) {
        seenSensitiveKeys.add(key);
        redactedEntries.push([key, "***"]);
      }
      continue;
    }

    const redactedKey = redactNestedUrlValue(key, depth + 1);
    const redactedValue = redactNestedUrlValue(entryValue, depth + 1);
    if (redactedKey !== key || redactedValue !== entryValue) {
      mutated = true;
    }
    redactedEntries.push([redactedKey, redactedValue]);
  }

  if (!mutated) {
    return value;
  }
  return new URLSearchParams(redactedEntries).toString();
}

function redactUrlLikeFallback(value: string): string {
  const redactedFallback = redactEmbeddedUrlUserInfo(value).replace(
    /([?&])([^=&]+)(=[^&]*)?/g,
    (match, prefix: string, key: string, assignment?: string) =>
      assignment !== undefined && isSensitiveUrlQueryParamName(key) ? `${prefix}${key}=***` : match,
  );
  return redactSensitiveUrlPath(redactedFallback);
}

function redactAuthorityUserInfo(candidate: string, authorityStart: number): string {
  const authority = candidate.slice(authorityStart);
  const userInfoEnd = authority.lastIndexOf("@");
  if (userInfoEnd < 0) {
    return candidate;
  }
  return `${candidate.slice(0, authorityStart)}***:***@${authority.slice(userInfoEnd + 1)}`;
}

function skipAuthoritySeparators(candidate: string, start: number): number {
  let cursor = start;
  while (candidate[cursor] === "/" || candidate[cursor] === "\\") {
    cursor += 1;
  }
  return cursor;
}

function redactEmbeddedUrlUserInfo(value: string): string {
  return value
    .replace(SPECIAL_SCHEME_AUTHORITY_RE, (candidate) =>
      redactAuthorityUserInfo(
        candidate,
        skipAuthoritySeparators(candidate, candidate.indexOf(":") + 1),
      ),
    )
    .replace(SPECIAL_SCHEME_SPILLED_USERINFO_RE, (candidate) => {
      const authorityStart = skipAuthoritySeparators(candidate, candidate.indexOf(":") + 1);
      const userInfoEnd = candidate.lastIndexOf("@");
      const firstReservedDelimiter = candidate.slice(authorityStart).search(/[\\/?#]/u);
      if (userInfoEnd < 0 || firstReservedDelimiter < 0) {
        return candidate;
      }
      const absoluteReservedDelimiter = authorityStart + firstReservedDelimiter;
      if (absoluteReservedDelimiter >= userInfoEnd) {
        return candidate;
      }
      const credentialSeparator = candidate.indexOf(":", authorityStart);
      if (credentialSeparator < 0 || credentialSeparator > absoluteReservedDelimiter) {
        return candidate;
      }
      const authorityPrefix = candidate.slice(authorityStart, absoluteReservedDelimiter);
      const possiblePort = candidate.slice(credentialSeparator + 1, absoluteReservedDelimiter);
      if (/^\d+$/u.test(possiblePort) || /^\[[^\]]+\](?::\d+)?$/u.test(authorityPrefix)) {
        return candidate;
      }
      return `${candidate.slice(0, authorityStart)}***:***@${candidate.slice(userInfoEnd + 1)}`;
    })
    .replace(PROTOCOL_RELATIVE_AUTHORITY_RE, (candidate) =>
      redactAuthorityUserInfo(candidate, skipAuthoritySeparators(candidate, 0)),
    );
}

function createForwardSearch(value: string, pattern: RegExp): (start: number) => number {
  let found: number | undefined;
  return (start) => {
    if (found === undefined || (found >= 0 && found < start)) {
      pattern.lastIndex = start;
      found = pattern.exec(value)?.index ?? -1;
    }
    return found;
  };
}

function hasUnresolvedEmbeddedUrlUserInfo(value: string): boolean {
  const findUserInfoEnd = createForwardSearch(value, /(?<!\*\*\*:\*\*\*)@/gu);
  const findAuthorityEnd = createForwardSearch(value, /[\\/?#]/gu);
  const findColon = createForwardSearch(value, /:/gu);
  let hostStart = -1;
  let hostIsDotted = false;
  for (const match of value.matchAll(/(?:\b(?:https?|wss?|ftp):[\\/]{0,2}|[\\/]{2,})/giu)) {
    const start = (match.index ?? 0) + match[0].length;
    const userInfoEnd = findUserInfoEnd(start);
    if (userInfoEnd < 0) {
      return false;
    }
    const authorityEnd = findAuthorityEnd(start);
    if (authorityEnd < 0 || userInfoEnd <= authorityEnd) {
      return true;
    }
    if (value[authorityEnd] !== "/") {
      continue;
    }
    const pathColon = findColon(authorityEnd + 1);
    if (pathColon >= 0 && pathColon < userInfoEnd) {
      return true;
    }
    if (hostStart !== userInfoEnd + 1) {
      hostStart = userInfoEnd + 1;
      hostIsDotted = DOTTED_HOST_PREFIX_RE.test(value.slice(hostStart));
    }
    if (hostIsDotted) {
      return true;
    }
  }
  return false;
}

function redactRelativeUrlFragment(value: string, depth: number): string {
  const fragmentIndex = value.indexOf("#");
  if (fragmentIndex < 0) {
    return value;
  }
  const fragment = value.slice(fragmentIndex + 1);
  const redactedFragment = redactFragment(fragment, depth + 1);
  return redactedFragment === fragment
    ? value
    : `${value.slice(0, fragmentIndex + 1)}${redactedFragment}`;
}

function redactFragment(value: string, depth: number): string {
  if (!value) {
    return value;
  }
  if (depth > MAX_NESTED_URL_REDACTION_DEPTH && looksLikeNestedUrlValue(value)) {
    return "***";
  }

  const wholeUrl = redactSensitiveUrlAtDepth(value, depth);
  if (wholeUrl.parsedWholeUrl) {
    return redactUrlLikeFallback(wholeUrl.value);
  }

  const firstQueryDelimiter = value.search(/[?&]/u);
  const firstEquals = value.indexOf("=");
  if (firstEquals >= 0 && (firstQueryDelimiter < 0 || firstEquals < firstQueryDelimiter)) {
    return redactQueryString(value, depth);
  }

  const hashRouterQueryIndex = value.indexOf("?");
  if (hashRouterQueryIndex >= 0) {
    const query = value.slice(hashRouterQueryIndex + 1);
    const redactedQuery = redactQueryString(query, depth);
    const prefix = value.slice(0, hashRouterQueryIndex + 1);
    const redactedPrefix = redactEncodedUrlLikeString(redactUrlLikeFallback(prefix), depth + 1);
    return `${redactedPrefix}${redactedQuery}`;
  }

  const fallback = redactUrlLikeFallback(value);
  if (!looksLikeNestedUrlValue(fallback)) {
    return fallback;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(fallback);
  } catch {
    return "***";
  }
  if (decoded === fallback) {
    return fallback;
  }
  const redactedDecoded = redactFragment(decoded, depth + 1);
  return redactedDecoded === decoded ? fallback : encodeURIComponent(redactedDecoded);
}

function redactEncodedNestedUrlPath(value: string, depth: number): string {
  if (!looksLikeNestedUrlValue(value)) {
    return value;
  }
  if (depth > MAX_NESTED_URL_REDACTION_DEPTH) {
    return "***";
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return "***";
  }
  if (decoded === value) {
    return value;
  }

  const direct = redactSensitiveUrlLikeStringAtDepth(decoded, depth);
  if (direct.value !== decoded || hasUnresolvedEmbeddedUrlUserInfo(decoded)) {
    return direct.value !== decoded ? direct.value : "***";
  }
  if (direct.parsedWholeUrl) {
    return value;
  }

  const nested = redactEncodedNestedUrlPath(decoded, depth + 1);
  return nested === decoded ? value : nested;
}

function redactSensitiveUrlAtDepth(value: string, depth: number): UrlRedactionResult {
  try {
    const directRedaction = redactDirectSensitiveUrl(value);
    const parsed = new URL(directRedaction);
    if (depth > MAX_NESTED_URL_REDACTION_DEPTH) {
      return { value: "***", parsedWholeUrl: true };
    }
    let mutated = directRedaction !== value;
    const redactedNestedPath = redactEmbeddedUrlUserInfo(
      redactEncodedNestedUrlPath(parsed.pathname, depth + 1),
    );
    if (redactedNestedPath !== parsed.pathname) {
      const originalPath = parsed.pathname;
      parsed.pathname = redactedNestedPath;
      if (parsed.pathname === originalPath) {
        return { value: directRedaction, parsedWholeUrl: false };
      }
      mutated = true;
    }
    const redactedQuery = redactQueryString(parsed.search.slice(1), depth);
    if (redactedQuery !== parsed.search.slice(1)) {
      parsed.search = redactedQuery;
      mutated = true;
    }

    const fragment = parsed.hash.slice(1);
    const redactedHash = redactFragment(fragment, depth + 1);
    if (redactedHash !== fragment) {
      parsed.hash = redactedHash;
      mutated = true;
    }
    return { value: mutated ? parsed.toString() : value, parsedWholeUrl: true };
  } catch {
    return { value, parsedWholeUrl: false };
  }
}

function redactSensitiveUrlLikeStringAtDepth(value: string, depth: number): UrlRedactionResult {
  const redactedUrl = redactSensitiveUrlAtDepth(value, depth);
  if (redactedUrl.parsedWholeUrl) {
    return redactedUrl;
  }
  const redactedFallback = redactUrlLikeFallback(redactedUrl.value);
  const redactedRelativeFragment = redactRelativeUrlFragment(redactedFallback, depth);
  return {
    value: redactEncodedUrlLikeString(redactedRelativeFragment, depth + 1),
    parsedWholeUrl: false,
  };
}

function redactEncodedUrlLikeString(value: string, depth: number): string {
  if (!looksLikeNestedUrlValue(value)) {
    return value;
  }
  if (depth > MAX_NESTED_URL_REDACTION_DEPTH) {
    return "***";
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return "***";
  }
  if (decoded === value) {
    return value;
  }

  const redactedDecoded = redactSensitiveUrlLikeStringAtDepth(decoded, depth + 1);
  if (redactedDecoded.value !== decoded || redactedDecoded.parsedWholeUrl) {
    return redactedDecoded.value === decoded ? value : redactedDecoded.value;
  }
  return hasUnresolvedEmbeddedUrlUserInfo(decoded) ? "***" : value;
}

function redactNestedUrlValue(value: string, depth: number): string {
  if (!looksLikeNestedUrlValue(value)) {
    return value;
  }
  if (depth > MAX_NESTED_URL_REDACTION_DEPTH) {
    return "***";
  }

  const direct = redactSensitiveUrlLikeStringAtDepth(value, depth);
  if (direct.value !== value) {
    return direct.value;
  }
  if (hasUnresolvedEmbeddedUrlUserInfo(value)) {
    return "***";
  }
  if (direct.parsedWholeUrl) {
    return value;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return "***";
  }
  if (decoded === value || !looksLikeNestedUrlValue(decoded)) {
    return value;
  }

  const redactedDecoded = redactNestedUrlValue(decoded, depth + 1);
  return redactedDecoded === decoded ? value : encodeURIComponent(redactedDecoded);
}

export function redactSensitiveUrl(value: string): string {
  return redactSensitiveUrlLikeStringAtDepth(value, 0).value;
}

export function redactSensitiveUrlLikeString(value: string): string {
  return redactSensitiveUrlLikeStringAtDepth(value, 0).value;
}
