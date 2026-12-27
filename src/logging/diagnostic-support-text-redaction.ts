import { isSensitiveUrlQueryParamName } from "@openclaw/net-policy/redact-sensitive-url";
import { isSensitiveArgvFlag } from "../config/redact-argv.js";
import { replaceRedactPattern } from "./redact-pattern-runtime.js";
import { AWS_SECRET_ACCESS_KEY_MATCHER, VENDOR_TOKEN_REDACT_PATTERNS } from "./redact-patterns.js";
import { redactSensitiveText, redactText, resolveRedactOptions } from "./redact.js";

const SENSITIVE_COMMAND_ARG_RE =
  /^--(?:aws[-_]?secret[-_]?access[-_]?key|awsSecretAccessKey|SecretAccessKey|api[-_]?key|hook[-_]?token|password|password-file|passwd|secret|token)$/iu;
const BASIC_AUTH_RE = /\bBasic\s+[A-Za-z0-9+/]+={0,2}/giu;
const COOKIE_HEADER_RE = /\b(Cookie|Set-Cookie)\s*:\s*[^\r\n]+/giu;
const AWS_ACCESS_KEY_ID_RE = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu;
// Reuse canonical matcher fast paths; AWS keeps its support-specific full mask below.
const vendorTokenPatterns = resolveRedactOptions({
  patterns: VENDOR_TOKEN_REDACT_PATTERNS,
}).patterns.filter((pattern) => pattern !== AWS_SECRET_ACCESS_KEY_MATCHER);
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu;
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/@\s:?#]+)(?::([^/@\s?#]+))?@/giu;
const URL_PARAM_RE = /([?&])([^=&\s]+)=([^&#\s]+)/giu;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu;
const MATRIX_USER_ID_RE = /@[A-Za-z0-9._=-]+:[A-Za-z0-9.-]+/gu;
const MATRIX_ROOM_ID_RE = /![A-Za-z0-9._=-]+:[A-Za-z0-9.-]+/gu;
const MATRIX_EVENT_ID_RE = /\$[A-Za-z0-9_-]{16,}/gu;
// Public OpenClaw package references must remain usable in repair commands.
const HANDLE_RE = /(^|[^\w:/])@(?!openclaw\/[a-z0-9])[A-Za-z0-9_]{5,}\b(?!\.)/gu;
const LONG_DECIMAL_ID_RE = /\b\d{9,}(?:\.\d{6})?\b/gu;
const CHANNEL_ID_RE =
  /(?<![A-Za-z0-9])(?:[0-9A-F]{32}|(?:(?:c2c|channel|direct|group|team|user):|(?<=\bslack:(?:[\w.%:-]{0,80}:)?))(?:[0-9A-Fa-f]{32}|[uwcdgt](?=[a-z]{0,11}\d)[a-z0-9]{8,12}(?![_-]))|ROBOT1\.0_[\w.!+/=-]+|o[ucmn]_[0-9a-z]{32}|npub1[02-9ac-hj-np-z]{58}|(?<![_-])(?=[UWCDGT][A-Z]{0,11}\d)(?<!\bsha(?:1|256|384|512)-[A-Za-z0-9+/]{0,88})[A-Z0-9]{9,13}(?![_-]))(?![A-Za-z0-9])/gu;

export function redactTextForSupport(value: string): string {
  const redacted = value
    .replace(BASIC_AUTH_RE, "Basic <redacted>")
    .replace(COOKIE_HEADER_RE, "$1: <redacted>")
    .replace(AWS_ACCESS_KEY_ID_RE, "<redacted-aws-key>")
    .replace(JWT_RE, "<redacted-jwt>");
  // Whole vendor tokens precede bare keys; field masking must not consume the full support mask.
  const credentialsRedacted = replaceRedactPattern(
    redactText(redacted, vendorTokenPatterns, { fullContext: true }),
    AWS_SECRET_ACCESS_KEY_MATCHER,
    () => "<redacted-aws-secret-key>",
  );
  return (
    redactSensitiveText(credentialsRedacted, { mode: "tools" })
      .replace(URL_USERINFO_RE, (_match, scheme: string, _username: string, password?: string) =>
        password ? `${scheme}<redacted>:<redacted>@` : `${scheme}<redacted>@`,
      )
      .replace(URL_PARAM_RE, (match, prefix: string, key: string) =>
        isSensitiveUrlQueryParamName(key) ? `${prefix}${key}=<redacted>` : match,
      )
      .replace(MATRIX_USER_ID_RE, "<redacted-matrix-user>")
      .replace(MATRIX_ROOM_ID_RE, "<redacted-matrix-room>")
      // Saved support artifacts can pass through redaction again; preserve our exact path marker.
      .replace(MATRIX_EVENT_ID_RE, (eventId) =>
        eventId === "$OPENCLAW_STATE_DIR" ? eventId : "<redacted-matrix-event>",
      )
      .replace(EMAIL_RE, "<redacted-email>")
      .replace(HANDLE_RE, "$1<redacted-handle>")
      .replace(CHANNEL_ID_RE, "<redacted-id>")
      .replace(LONG_DECIMAL_ID_RE, "<redacted-id>")
  );
}

export function sanitizeCommandArguments(
  args: unknown[],
  sanitize: (arg: unknown) => unknown,
): unknown[] {
  let redactNext = false;
  return args.map((arg) => {
    if (redactNext) {
      redactNext = false;
      return typeof arg === "string" ? "<redacted>" : sanitize(arg);
    }
    if (typeof arg !== "string") {
      return sanitize(arg);
    }
    const equalsIndex = arg.indexOf("=");
    const flag = equalsIndex < 0 ? arg : arg.slice(0, equalsIndex);
    if (isSensitiveArgvFlag(flag) || SENSITIVE_COMMAND_ARG_RE.test(flag)) {
      redactNext = equalsIndex < 0;
      return redactNext ? arg : `${flag}=<redacted>`;
    }
    return sanitize(arg);
  });
}
