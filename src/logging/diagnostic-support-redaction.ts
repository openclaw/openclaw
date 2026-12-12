import { constants } from "node:os";
import path from "node:path";
import { getSystemErrorMap } from "node:util";
import { isSensitiveUrlQueryParamName } from "@openclaw/net-policy/redact-sensitive-url";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { valid as validVersion } from "semver";
import { sanitizeForLog, stripAnsi } from "../../packages/terminal-core/src/ansi-strip.js";
import { isSensitiveArgvFlag } from "../config/redact-argv.js";
import { REDACTED_SENTINEL } from "../config/redact-sentinel.js";
import { isSecretRefShape } from "../config/redact-snapshot.secret-ref.js";
import { isConfigTokenCountField } from "../config/sensitive-paths.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { UPDATE_CANDIDATE_STARTUP_FAILURES } from "../infra/update-preflight-details.js";
import { tokenizeConcreteConfigPath } from "../shared/dot-path.js";
import { readPublicSupportCauses } from "./diagnostic-support-causes.js";
import { createSupportKeyChecker } from "./diagnostic-support-key-check.js";
import { replaceRedactPattern } from "./redact-pattern-runtime.js";
import { AWS_SECRET_ACCESS_KEY_MATCHER, VENDOR_TOKEN_REDACT_PATTERNS } from "./redact-patterns.js";
import { redactSensitiveText, redactText, resolveRedactOptions } from "./redact.js";

const SECRET_SUPPORT_FIELD_RE =
  /(?:authorization|cookie|credential|key|password|passwd|secret|token)/iu;
const PAYLOAD_SUPPORT_FIELD_RE =
  /(?:body|chat|content|detail|error|header|instruction|message|payload|prompt|result|text|tool|transcript)/iu;
const IDENTIFIER_SUPPORT_FIELD_RE =
  /(?:account[-_]?id|chat[-_]?id|conversation[-_]?id|email|message[-_]?id|phone|thread[-_]?id|user[-_]?id|username)/iu;
const PRIVATE_MAP_SUPPORT_FIELD_RE =
  /^(?:accounts|chats|conversations|dms|messages|threads|users)$/iu;
const CONFIG_PRIVATE_FIELD_RE =
  /(?:allow[-_]?from|allow[-_]?to|deny[-_]?from|deny[-_]?to|blocked[-_]?from|blocked[-_]?users|owner[-_]?id|sender[-_]?id|recipient[-_]?id)/iu;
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
const LONG_DECIMAL_ID_RE = /\b\d{9,}\b/gu;
const MAX_SUPPORT_STRING_LENGTH = 2000;
const MAX_SUPPORT_SNAPSHOT_DEPTH = 10;
const MAX_SUPPORT_ARRAY_ITEMS = 1000;
const MAX_SUPPORT_OBJECT_ENTRIES = 1000;
const DEFAULT_TRUNCATION_SUFFIX = "...<truncated>";
const TRUNCATED_SUPPORT_FIELD = "<truncated>";

/** Context needed to redact paths and environment-derived private prefixes. */
export type SupportRedactionContext = {
  env: NodeJS.ProcessEnv;
  stateDir: string;
  /** Compact diagnostics can require relative paths to stay private too. */
  redactRelativePaths?: boolean;
  /** Shared only within one export; raw identifiers and their mapping never leave memory. */
  identifierKeys?: Map<string, string>;
  /** Exporters supply schema classification without adding it to shared logging's closure. */
  redactConfigPathSegment?: (parentParts: readonly string[], segment: string) => string;
};

type RedactSupportStringOptions = {
  maxLength?: number;
  truncationSuffix?: string;
};

type PathRedactionPrefix = {
  prefix: string;
  label: string;
  caseInsensitive: boolean;
};

type SupportObjectEntry = {
  key: string;
  value: unknown;
};

const isUnchangedSupportKey = createSupportKeyChecker(redactTextForSupport);

function isPrivateSupportField(key: string): boolean {
  return (
    SECRET_SUPPORT_FIELD_RE.test(key) ||
    PAYLOAD_SUPPORT_FIELD_RE.test(key) ||
    IDENTIFIER_SUPPORT_FIELD_RE.test(key)
  );
}

function sanitizeSecretRefForSupport(value: Record<string, unknown>): Record<string, unknown> {
  const sanitized = createSupportRecord();
  if (typeof value.source === "string") {
    sanitized.source = value.source;
  }
  if (typeof value.provider === "string") {
    sanitized.provider = value.provider;
  }
  sanitized.id = "<redacted>";
  return sanitized;
}

function sanitizeSupportKey(
  key: string,
  redaction: SupportRedactionContext,
  privateMap: boolean,
): string {
  // Reserve the placeholder namespace so literal keys cannot overwrite redacted entries.
  if (!privateMap && !key.startsWith("<identifier#") && isUnchangedSupportKey(key, redaction)) {
    return key;
  }
  const identifiers = (redaction.identifierKeys ??= new Map<string, string>());
  let placeholder = identifiers.get(key);
  if (placeholder === undefined) {
    placeholder = `<identifier#${identifiers.size + 1}>`;
    identifiers.set(key, placeholder);
  }
  return placeholder;
}

function createSupportRecord(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function countOwnObjectEntries(record: Record<string, unknown>): number {
  let count = 0;
  for (const key in record) {
    if (Object.hasOwn(record, key)) {
      count += 1;
    }
  }
  return count;
}

function limitedSupportObjectEntries(record: Record<string, unknown>): {
  count: number;
  entries: SupportObjectEntry[];
} {
  let count = 0;
  const entries: SupportObjectEntry[] = [];
  for (const key in record) {
    if (!Object.hasOwn(record, key)) {
      continue;
    }
    count += 1;
    if (isBlockedObjectKey(key) || entries.length >= MAX_SUPPORT_OBJECT_ENTRIES) {
      continue;
    }
    entries.push({ key, value: record[key] });
  }
  entries.sort((a, b) => a.key.localeCompare(b.key));
  return { count, entries };
}

function addTruncationMetadata(sanitized: Record<string, unknown>, count: number): void {
  if (count > MAX_SUPPORT_OBJECT_ENTRIES) {
    sanitized[TRUNCATED_SUPPORT_FIELD] = {
      truncated: true,
      count,
      limit: MAX_SUPPORT_OBJECT_ENTRIES,
    };
  }
}

function supportArrayResult(items: unknown[], count: number): unknown[] | Record<string, unknown> {
  if (count <= MAX_SUPPORT_ARRAY_ITEMS) {
    return items;
  }
  return {
    items,
    truncated: true,
    count,
    limit: MAX_SUPPORT_ARRAY_ITEMS,
  };
}

function isWindowsAbsolutePath(value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(value);
}

// Support sanitizers call this per string; absolute inputs fully determine the table.
let cachedPathRedactionPrefixes:
  | { inputs: readonly (string | undefined)[]; prefixes: PathRedactionPrefix[] }
  | undefined;

function pathRedactionPrefixes(options: SupportRedactionContext): PathRedactionPrefix[] {
  const inputs = [options.stateDir, options.env.HOME, options.env.USERPROFILE];
  // Relative inputs resolve against cwd, which can vanish mid-update; never read it here.
  if (inputs.some((value) => value && !path.isAbsolute(value) && !isWindowsAbsolutePath(value))) {
    return buildPathRedactionPrefixes(options);
  }
  const cached = cachedPathRedactionPrefixes;
  if (cached && inputs.every((value, index) => value === cached.inputs[index])) {
    return cached.prefixes;
  }
  const prefixes = buildPathRedactionPrefixes(options);
  cachedPathRedactionPrefixes = { inputs, prefixes };
  return prefixes;
}

function buildPathRedactionPrefixes(options: SupportRedactionContext): PathRedactionPrefix[] {
  const prefixes = new Map<string, PathRedactionPrefix>();
  for (const [value, label] of [
    [options.stateDir, "$OPENCLAW_STATE_DIR"],
    [options.env.HOME, "~"],
    [options.env.USERPROFILE, "~"],
  ] as const) {
    if (!value) {
      continue;
    }
    const normalized = isWindowsAbsolutePath(value)
      ? path.win32.resolve(value)
      : path.resolve(value);
    const caseInsensitive = isWindowsAbsolutePath(normalized);
    for (const prefix of caseInsensitive
      ? [normalized, normalized.replaceAll("\\", "/")]
      : [normalized]) {
      if (!prefixes.has(prefix)) {
        prefixes.set(prefix, { prefix, label, caseInsensitive });
      }
    }
  }
  return [...prefixes.values()].toSorted((a, b) => b.prefix.length - a.prefix.length);
}

function pathCandidates(file: string): string[] {
  if (!isWindowsAbsolutePath(file)) {
    return [path.resolve(file)];
  }
  const resolved = path.win32.resolve(file);
  const candidates = [resolved, resolved.replaceAll("\\", "/")];
  // path.win32.resolve preserves "\\?\" / "\\.\" namespace markers, but configured
  // prefixes never carry them; also match the unmarked spelling when one exists.
  const marker = WINDOWS_NAMESPACE_MARKER_RE.exec(file);
  if (marker) {
    const stripped = file.slice(marker[0].length);
    let unmarked: string | undefined;
    if (/^UNC[\\/]/iu.test(stripped)) {
      // "\\?\UNC\server\share" spells "\\server\share" without the marker.
      unmarked = path.win32.resolve(`\\\\${stripped.slice(4)}`);
    } else if (/^[A-Za-z]:[\\/]/u.test(stripped)) {
      unmarked = path.win32.resolve(stripped);
    }
    // Device paths ("\\.\pipe\...") and other suffixes without an absolute
    // unmarked spelling must not be resolved against the working directory.
    if (unmarked !== undefined) {
      candidates.push(unmarked, unmarked.replaceAll("\\", "/"));
    }
  }
  return candidates;
}

function hasPathPrefix(value: string, prefix: PathRedactionPrefix): boolean {
  return prefix.caseInsensitive
    ? value.toLowerCase().startsWith(prefix.prefix.toLowerCase())
    : value.startsWith(prefix.prefix);
}

function matchPathPrefix(file: string, prefix: PathRedactionPrefix): string | undefined {
  if (file.length === prefix.prefix.length && hasPathPrefix(file, prefix)) {
    return "";
  }
  if (!hasPathPrefix(file, prefix)) {
    return undefined;
  }
  const next = file[prefix.prefix.length];
  return next === "/" || next === "\\" ? file.slice(prefix.prefix.length) : undefined;
}

function isSupportAbsolutePath(value: string): boolean {
  return path.isAbsolute(value) || isWindowsAbsolutePath(value);
}

export function redactPathForSupport(
  file: string | null | undefined,
  options: SupportRedactionContext,
): string {
  if (file == null || typeof file !== "string") {
    return "";
  }
  if (file.startsWith("$")) {
    return file;
  }
  const candidates = pathCandidates(file);
  const prefixes = pathRedactionPrefixes(options);
  for (const next of candidates) {
    for (const prefix of prefixes) {
      const suffix = matchPathPrefix(next, prefix);
      if (suffix !== undefined) {
        return `${prefix.label}${suffix}`;
      }
    }
  }
  return redactSensitiveText(candidates[0] ?? file, { mode: "tools" });
}

// Win32 namespace markers ("\\?\" extended-length, "\\.\" device) can precede a known
// path prefix in raw fs error text; they must be redacted together with the path they decorate.
const WINDOWS_NAMESPACE_MARKER_RE = /^\\\\[?.][\\/]/u;
const WINDOWS_NAMESPACE_MARKER_LENGTH = 4;

function namespaceMarkerLengthBefore(value: string, endIndex: number): number {
  const start = endIndex - WINDOWS_NAMESPACE_MARKER_LENGTH;
  return WINDOWS_NAMESPACE_MARKER_RE.test(value.slice(start, endIndex))
    ? WINDOWS_NAMESPACE_MARKER_LENGTH
    : 0;
}

function replaceKnownPathPrefix(value: string, prefix: PathRedactionPrefix): string {
  const search = prefix.caseInsensitive ? prefix.prefix.toLowerCase() : prefix.prefix;
  const haystack = prefix.caseInsensitive ? value.toLowerCase() : value;
  let offset = 0;
  let next = "";
  while (offset < value.length) {
    const index = haystack.indexOf(search, offset);
    if (index === -1) {
      next += value.slice(offset);
      break;
    }
    // Consume a Win32 namespace marker directly preceding the matched prefix so it is
    // not left orphaned in front of the replacement label.
    next += value.slice(offset, index - namespaceMarkerLengthBefore(value, index));
    next += prefix.label;
    offset = index + prefix.prefix.length;
  }
  return next;
}

export function redactKnownPathPrefixesForSupport(
  value: string,
  redaction: SupportRedactionContext,
): string {
  let next = value;
  for (const prefix of pathRedactionPrefixes(redaction)) {
    next = replaceKnownPathPrefix(next, prefix);
  }
  return next;
}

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
      .replace(LONG_DECIMAL_ID_RE, "<redacted-id>")
  );
}

export function redactSupportString(
  value: string,
  redaction: SupportRedactionContext,
  options: RedactSupportStringOptions = {},
): string {
  const maxLength = options.maxLength ?? MAX_SUPPORT_STRING_LENGTH;
  const truncationSuffix = options.truncationSuffix ?? DEFAULT_TRUNCATION_SUFFIX;
  const redacted = redactTextForSupport(value);
  const pathRedacted = isSupportAbsolutePath(redacted)
    ? redactPathForSupport(redacted, redaction)
    : redactKnownPathPrefixesForSupport(redacted, redaction);
  if (pathRedacted.length <= maxLength) {
    return pathRedacted;
  }
  return `${truncateUtf16Safe(pathRedacted, maxLength)}${truncationSuffix}`;
}

/** One diagnostic line; paths never expose private suffixes in public reports. */
export function redactSupportDiagnosticLine(
  value: string,
  context: SupportRedactionContext,
  maxLength = 200,
): string {
  const first = sanitizeForLog(
    stripAnsi(value)
      .split(/[\r\n\u2028\u2029]/u)
      .find((line) => line.trim()) ?? "",
  );
  const redacted = redactSupportString(first, context, { maxLength: Number.MAX_SAFE_INTEGER });
  // Paths may contain spaces and quotes; neither can safely mark the end of private text.
  // Relative paths require dropping the prefix too; closed causes survive below.
  const paths = redacted.replace(
    context.redactRelativePaths
      ? /^.*[\\/].*/u
      : /["'`]?(?:file:\/\/|\$OPENCLAW_STATE_DIR|(?:^|(?<=[\s=(:["'`]))(?:~[\\/]|[A-Za-z]:[\\/]|\/+|\\+)).*/gu,
    "[redacted-path]",
  );
  const commandRedacted = paths.replace(
    /\b(?:Command failed:|command (?:sh|cmd|powershell|bash)\b).*/giu,
    "[redacted-command]",
  );
  // Causes can follow a path, URL, or progress banner (git prints "Cloning into" first),
  // or arrive as a later worker cause. Retain closed causes before either boundary removes them.
  const missingGlibc = /\bversion [`'"](GLIBC_\d{1,3}(?:\.\d{1,3}){1,2})['"] not found\b/u.exec(
    value,
  )?.[1];
  const kept = commandRedacted.trim();
  const causes = [
    ...(missingGlibc ? [`${missingGlibc} not found`] : []),
    ...readPublicSupportCauses(stripAnsi(value)),
  ].filter(
    (cause, index, all) =>
      all.indexOf(cause) === index && !kept.toLowerCase().includes(cause.toLowerCase()),
  );
  return truncateUtf16Safe([...causes, kept].filter(Boolean).join("; "), maxLength);
}

const PUBLIC_ERROR_CODES = new Set([
  ...Array.from(getSystemErrorMap().values(), ([code]) => code),
  "ENOTFOUND",
  "EOTP",
  "ERESOLVE",
  "E401",
  "E403",
  "E404",
  "ETARGET",
  "EUSAGE",
  "EOVERRIDE",
  "EINVALIDTAGNAME",
  "EUNSUPPORTEDPROTOCOL",
  "EBADENGINE",
  "EINTEGRITY",
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_SQLITE_ERROR",
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_READONLY",
  "SQLITE_IOERR",
  "SQLITE_FULL",
]);

/** Error-code syntax alone cannot distinguish private identifiers from known errors. */
export function normalizeSupportDiagnosticErrorCode(value: string | undefined): string | undefined {
  return value && PUBLIC_ERROR_CODES.has(value) ? value : undefined;
}

/** Custom SemVer labels can contain private project or host names. */
export function redactPublicSupportVersion(version: string): string {
  return version === "unknown" ||
    version === "unspecified" ||
    (validVersion(version) &&
      /^\d+\.\d+\.\d+(?:-(?:0|(?:alpha|beta|rc|dev)(?:\.\d{1,8})?))?$/u.test(version))
    ? version
    : "[redacted-version]";
}

/** Validation paths may include operator-defined keys at any depth. */
export function redactPublicSupportConfigKey(
  value: string,
  redactSegment?: SupportRedactionContext["redactConfigPathSegment"],
): string {
  if (redactSegment) {
    if (!value || value === "<root>") {
      return "<root>";
    }
    try {
      const parts = tokenizeConcreteConfigPath(value).tokens.map(String);
      if (parts.length > 32) {
        return "[redacted-key]";
      }
      return parts
        .map((part, index) => redactSegment(parts.slice(0, index), part))
        .join(".")
        .slice(0, 128);
    } catch {
      return "[redacted-key]";
    }
  }
  const anchor =
    /^(mcp(?:\.servers)?|models(?:\.providers)?|plugins(?:\.entries)?|skills(?:\.entries)?|auth(?:\.profiles)?|cron(?:\.jobs)?|agents(?:\.list)?|hooks(?:\.internal\.entries)?|engines(?:\.node)?|channels|commands|gateway|messages|session|stateDir|tools)(?:\.|$)/u.exec(
      value,
    )?.[1];
  return anchor ? (value === anchor ? anchor : `${anchor}.*`) : "[redacted-key]";
}

const CONFIG_TYPES =
  "string|number|boolean|object|array|null|undefined|bigint|symbol|function|date|nan|int";
const CONFIG_TYPE_ISSUE = new RegExp(
  `^(?:Invalid input: )?expected (${CONFIG_TYPES}), (?:received|got) (${CONFIG_TYPES})$`,
  "u",
);

/** Only validator vocabulary and this known retired field leave private diagnostics. */
export function publicConfigIssueMessage(issue: { path: string; message: string }): string {
  const type = CONFIG_TYPE_ISSUE.exec(issue.message);
  if (type) {
    return type[2] === "undefined" ? "missing required" : `expected ${type[1]}, got ${type[2]}`;
  }
  if (issue.message === "missing required") {
    return issue.message;
  }
  if (/^(?:Unrecognized keys?: |unrecognized key )/u.test(issue.message)) {
    // Retired schema keys are public vocabulary; naming them tells the user which repair runs.
    const retired =
      issue.path === "skills" &&
      /^(?:Unrecognized key: "workshop"|unrecognized key workshop)$/u.test(issue.message);
    return `unrecognized key ${retired ? "workshop" : "<key>"}`;
  }
  return "Invalid configuration field";
}

/** Protocol-1 admission and startup diagnostics carry bounded field lines. */
export function parsePublicConfigDiagnosticLines(
  value: string,
): Array<{ path: string; message: string }> {
  return value.split(/[\r\n\u2028\u2029]|; /u).flatMap((line) => {
    const issue = /^(?:- )?(?:.+:\d+ — )?(.+?): (.+)$/u.exec(line);
    if (!issue?.[1] || !issue[2]) {
      return [];
    }
    const message = publicConfigIssueMessage({ path: issue[1], message: issue[2] });
    return message !== "Invalid configuration field" || issue[2] === message
      ? [{ path: issue[1], message }]
      : [];
  });
}

/** Public diagnostics expose recognized causes, never arbitrary prose or executable arguments. */
export function redactPublicSupportDiagnosticLine(
  value: string,
  context: SupportRedactionContext,
): string {
  const line = redactSupportDiagnosticLine(value, context);
  if (
    /^Client credential socket material is invalid\.(?: Failed migrating shared state database schema at \[redacted-path\])?$/u.test(
      line,
    )
  ) {
    return "Client credential socket material is invalid.";
  }
  const startupSignal = /^startup crash with signal (SIG[A-Z0-9]+)$/u.exec(line)?.[1];
  if (
    !/[\r\n\u2028\u2029]/u.test(value) &&
    (line === "readiness timeout" ||
      UPDATE_CANDIDATE_STARTUP_FAILURES.some(([, cause]) => cause === line) ||
      (startupSignal && Object.hasOwn(constants.signals, startupSignal)))
  ) {
    return line;
  }
  const gatewayStatus =
    /^Gateway readiness was not verified; service status: (running|stopped|unknown)(?=[;.])/u.exec(
      line,
    )?.[1];
  if (gatewayStatus) {
    // Startup phases and profile arguments can contain private text. Publish only
    // the closed service status and canonical read-only recovery advice.
    return `Gateway readiness was not verified; service status: ${gatewayStatus}. Check openclaw gateway status --deep.`;
  }
  if (
    /^Package recovery (?:anchor|control|journal|helper|rollback-journal) "[A-Za-z0-9_.-]{1,64}" unsafe: mode=[0-7]{4} nlink=\d{1,8} uid=\d{1,8}; expected owner-only mode(?: nlink=1)?\.(?: Run openclaw doctor --fix\.)?$/u.test(
      line,
    )
  ) {
    return line;
  }
  // Package drift reports carry only a bounded relative entry and closed field names,
  // never contents, hash values, absolute installation paths, or arbitrary error prose.
  const packageEntry =
    /^Package rollback entry "([A-Za-z0-9_@.+/-]{1,90})": fields=((?:added|removed|dev:ino|mode|uid|gid|nlink|size|mtimeNs|ctimeNs|target|sha256)(?:,(?:dev:ino|mode|uid|gid|nlink|size|mtimeNs|ctimeNs|target|sha256))*)$/u.exec(
      line,
    );
  const packagePath = packageEntry?.[1];
  if (
    packagePath &&
    !packagePath.startsWith("/") &&
    packagePath
      .split("/")
      .every((part) => part !== ".." && (!part.includes("@") || part === "@openclaw"))
  ) {
    return line;
  }
  if (line === "Invalid configuration field" || line === "Configuration could not be read.") {
    return line;
  }
  if (line.startsWith("System-scope Gateway package update cannot write its install root ")) {
    return "System-scope Gateway package update cannot write its install root.";
  }
  if (
    [
      "The npm global install layout cannot stage a candidate. Reinstall with npm into its default global layout, then retry the update.",
      "Cannot locate the installed updater; run `openclaw doctor` before retrying.",
      "Managed update handoff requires a user-scope systemd unit; perform a manual system-service update.",
      "managed update handoff requires a finite restart deadline",
      "systemd-run is required to launch a transient user scope",
      "managed update handoff process start identity is unavailable",
      "managed update handoff returned an invalid readiness response",
      "managed update handoff helper lease identity is unavailable",
      "managed update handoff control input closed",
      "managed update ownership transfer failed",
      "requester-revoked",
      "interrupted",
      "Doctor could not enter maintenance. An agent database is in use. Stop the Gateway and other OpenClaw processes or reboot, then rerun openclaw doctor --fix.",
    ].includes(line)
  ) {
    return line;
  }
  const maintenance =
    /^(?:(?:Error|DoctorMaintenanceRefusalError): )?Doctor could not enter maintenance\.(?: Error: The update parent owns Gateway activation\.)?/u.exec(
      line,
    );
  if (maintenance) {
    return maintenance[0];
  }
  const requirement = /^Required: openclaw@(\S+) (.*); detected: Node (\S+) at /u.exec(line);
  if (requirement) {
    const [, target = "", required = "", detected = ""] = requirement;
    const engine = /^(?:Node [0-9.<>=|^~* +]+|a working Node runtime)$/u.test(required)
      ? required
      : "[redacted-requirement]";
    return truncateUtf16Safe(
      `Target package: openclaw@${redactPublicSupportVersion(target)}; Required runtime: ${engine}; Running Node: ${redactPublicSupportVersion(detected)}`,
      200,
    );
  }
  const runtime =
    /^Target package: openclaw@(\S+); Minimum Node engine: (\S+); Running Node: (\S+)$/u.exec(line);
  if (runtime) {
    const [target, minimum, running] = runtime.slice(1).map(redactPublicSupportVersion);
    return truncateUtf16Safe(
      `Target package: openclaw@${target}; Minimum Node engine: ${minimum}; Running Node: ${running}`,
      200,
    );
  }
  if (
    /^Gateway readiness endpoint returned HTTP (?:[1-5]\d{2}|unavailable); expected HTTP 200\.$/u.test(
      line,
    )
  ) {
    return line;
  }
  const lines = value
    .split(/[\r\n\u2028\u2029]/u)
    .map((entry) => redactSupportDiagnosticLine(entry, context))
    .join("\n");
  const codes = (lines.match(/\b[A-Z][A-Z0-9_]+\b/gu) ?? []).filter((code) =>
    normalizeSupportDiagnosticErrorCode(code),
  );
  const causes = readPublicSupportCauses(lines);
  // Candidate admission's existing text protocol carries only these fixed validation lines.
  const configFields = parsePublicConfigDiagnosticLines(value).map(
    (issue) =>
      `${redactPublicSupportConfigKey(issue.path, context.redactConfigPathSegment)}: ${issue.message}`,
  );
  return truncateUtf16Safe(
    [...new Set([...codes, ...causes, ...configFields])].join("; ") || "[redacted-diagnostic]",
    200,
  );
}

function sanitizeCommandArguments(args: unknown[], sanitize: (arg: unknown) => unknown): unknown[] {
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

/** Sanitizes general diagnostic snapshots while keeping bounded object/array structure. */
export function sanitizeSupportSnapshotValue(
  value: unknown,
  redaction: SupportRedactionContext,
  key = "",
  depth = 0,
): unknown {
  return sanitizeSupportValue(value, redaction, key, depth, false);
}

/** Sanitizes config-shaped values with stricter private field handling. */
export function sanitizeSupportConfigValue(
  value: unknown,
  redaction: SupportRedactionContext,
  key = "",
  depth = 0,
): unknown {
  return sanitizeSupportValue(value, redaction, key, depth, true);
}

function sanitizeSupportValue(
  value: unknown,
  redaction: SupportRedactionContext,
  key: string,
  depth: number,
  config: boolean,
): unknown {
  if (value == null || typeof value === "boolean") {
    return value;
  }
  const privateField = isPrivateSupportField(key) || (config && CONFIG_PRIVATE_FIELD_RE.test(key));
  if (typeof value === "number") {
    const isModelLimit = config && (key === "contextWindow" || isConfigTokenCountField(key));
    return privateField && !isModelLimit ? "<redacted>" : value;
  }
  if (typeof value === "string") {
    return privateField || (config && value === REDACTED_SENTINEL)
      ? "<redacted>"
      : redactSupportString(value, redaction);
  }
  if (depth >= MAX_SUPPORT_SNAPSHOT_DEPTH) {
    return "<truncated>";
  }
  if (Array.isArray(value)) {
    if (config && privateField) {
      return {
        redacted: true,
        count: value.length,
      };
    }
    const count = value.length;
    const items = value.slice(0, MAX_SUPPORT_ARRAY_ITEMS);
    const sanitizeItem = (entry: unknown) =>
      sanitizeSupportValue(entry, redaction, key, depth + 1, config);
    // Config and plugin argument lists do not share one field name.
    return supportArrayResult(
      config || key === "programArguments"
        ? sanitizeCommandArguments(items, sanitizeItem)
        : items.map(sanitizeItem),
      count,
    );
  }
  const record = asOptionalRecord(value);
  if (!record) {
    return "<unsupported>";
  }
  const isConfigSection =
    config && depth === 1 && (key === "tools" || key === "messages" || key === "secrets");
  if (config && privateField && !isConfigSection) {
    return isSecretRefShape(record) ? sanitizeSecretRefForSupport(record) : "<redacted>";
  }
  const privateMap = !isConfigSection && PRIVATE_MAP_SUPPORT_FIELD_RE.test(key);
  if (!config && privateMap) {
    return { count: countOwnObjectEntries(record) };
  }
  const sanitized = createSupportRecord();
  const { count, entries } = limitedSupportObjectEntries(record);
  for (const { key: entryKey, value: entryValue } of entries) {
    const outputKey = sanitizeSupportKey(entryKey, redaction, privateMap);
    sanitized[outputKey] =
      !config && isPrivateSupportField(entryKey)
        ? "<redacted>"
        : sanitizeSupportValue(entryValue, redaction, entryKey, depth + 1, config);
  }
  addTruncationMetadata(sanitized, count);
  return sanitized;
}
