import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { escapeRegExp } from "../shared/regexp.js";
import { splitShellArgs } from "../utils/shell-argv.js";
import { resolvePathViaExistingAncestorSync } from "./boundary-path.js";
import { buildGuardedPayloadCandidates } from "./command-analysis/risks.js";
import {
  CommandExplanationWorkLimitError,
  explainShellCommand,
} from "./command-explainer/extract.js";
import type {
  CommandExplanation,
  CommandOperator,
  CommandStep,
} from "./command-explainer/types.js";
import { isPathInside } from "./path-guards.js";

type UnsafeExecControlShellCommandKind =
  | "approve"
  | "channel-login"
  | "live-state-sqlite"
  | "incomplete-analysis";

type ExecControlShellCommandContext = {
  stateDir?: string;
  workdir?: string;
};

const SQLITE_OPTIONS_WITH_VALUES = new Map<string, number>([
  ["cmd", 1],
  ["escape", 1],
  ["heap", 1],
  ["init", 1],
  ["lookaside", 2],
  ["maxsize", 1],
  ["mmap", 1],
  ["newline", 1],
  ["nonce", 1],
  ["nullvalue", 1],
  ["pagecache", 2],
  ["separator", 1],
  ["vfs", 1],
]);

const SQLITE_OPEN_OPTIONS_WITH_VALUES = new Map<string, number>([
  ["hexkey", 1],
  ["key", 1],
  ["maxsize", 1],
  ["textkey", 1],
]);

function isExecApprovalShellCommand(raw: string): boolean {
  return /^\/approve(?:@[^\s]+)?\s+([A-Za-z0-9][A-Za-z0-9._:-]*)\s+(allow-once|allow-always|always|deny)\b/i.test(
    raw.trimStart(),
  );
}

// A command whose syntax the explainer could not verify still names a guarded command in
// its raw text. Fail closed on that name instead of answering "unknown". The work-limit
// path keeps the broad keyword scan; the partial-parse path narrows it below.
const RAW_APPROVE_INVOCATION_PATTERN =
  /\/approve(?:@[^\s]+)?\s+[A-Za-z0-9][A-Za-z0-9._:-]*\s+(?:allow-once|allow-always|always|deny)\b/iu;
const RAW_CHANNEL_LOGIN_PATTERN = /\bopenclaw\s+(?:channels|channel)\s+login\b/iu;

// On the work-limit path only these two markers may decide the verdict. The general guard
// refuses them on its own, so the verdict survives wherever the guard runs. A bare `sqlite3`
// name is not a state reference, and the live-state guard runs only on the gateway host, so
// that name keeps the base's hard `incomplete-analysis` stop instead of naming a kind the
// general guard would let through.
const RAW_WORK_LIMIT_CONTROL_PATTERNS: ReadonlyArray<
  readonly [UnsafeExecControlShellCommandKind, RegExp]
> = [
  ["approve", RAW_APPROVE_INVOCATION_PATTERN],
  ["channel-login", RAW_CHANNEL_LOGIN_PATTERN],
];

// A guard-scoped `sqlite3` that only appears as another command's argument is not a live
// state open; the partial-parse path decides it with state-path evidence instead of
// matching the bare word (`printf "%s" sqlite3` stays allowed). The `/approve` and
// channels-login markers are the opposite direction: any occurrence in the raw text of an
// unparseable command is unsafe, so those are matched as markers.
const RAW_APPROVE_MARKER_PATTERN = /\/approve(?:@[^\s]+)?/iu;
const RAW_SQLITE_MARKER_PATTERN = /\bsqlite3(?:\.exe|\.cmd)?\b/iu;

function detectWorkLimitExecControlShellCommand(
  rawCommand: string,
): UnsafeExecControlShellCommandKind | null {
  for (const [kind, pattern] of RAW_WORK_LIMIT_CONTROL_PATTERNS) {
    if (pattern.test(rawCommand)) {
      return kind;
    }
  }
  return null;
}

function normalizeCommandBaseName(token: string | undefined): string {
  if (!token) {
    return "";
  }
  const base = normalizeLowercaseStringOrEmpty(token.split(/[\\/]/u).at(-1));
  return base.replace(/\.(?:cmd|exe)$/u, "");
}

function stripOpenClawPackageRunner(argv: string[]): string[] {
  const commandName = normalizeCommandBaseName(argv[0]);
  if (commandName === "openclaw") {
    return argv;
  }
  if (
    (commandName === "pnpm" || commandName === "npm" || commandName === "yarn") &&
    normalizeCommandBaseName(argv[1]) === "openclaw"
  ) {
    return argv.slice(1);
  }
  if (
    (commandName === "pnpm" || commandName === "npm" || commandName === "yarn") &&
    (argv[1] === "exec" || argv[1] === "dlx" || argv[1] === "run") &&
    normalizeCommandBaseName(argv[2]) === "openclaw"
  ) {
    return argv.slice(2);
  }
  if (commandName === "npx" || commandName === "bunx") {
    let idx = 1;
    while (idx < argv.length) {
      const token = expectDefined(argv[idx], "argv entry at idx");
      if (token === "--") {
        idx += 1;
        break;
      }
      if (!token.startsWith("-") || token === "-") {
        break;
      }
      idx += 1;
      if ((token === "-p" || token === "--package") && idx < argv.length) {
        idx += 1;
      }
    }
    if (normalizeCommandBaseName(argv[idx]) === "openclaw") {
      return argv.slice(idx);
    }
  }
  return argv;
}

function parseOpenClawChannelsLoginShellCommand(raw: string): boolean {
  const argv = splitShellArgs(raw);
  if (!argv) {
    return false;
  }
  const openclawArgv = stripOpenClawPackageRunner(argv);
  return (
    normalizeCommandBaseName(openclawArgv[0]) === "openclaw" &&
    (openclawArgv[1] === "channels" || openclawArgv[1] === "channel") &&
    openclawArgv[2] === "login"
  );
}

function parseSqliteOpenCommandDatabaseToken(command: string): string | null {
  const argv = splitShellArgs(command);
  if (!argv || !/^\.op(?:e(?:n)?)?$/u.test(argv[0] ?? "")) {
    return null;
  }
  for (let index = 1; index < argv.length; index += 1) {
    const token = expectDefined(argv[index], "sqlite3 .open argv entry");
    if (token === "--") {
      return argv[index + 1] ?? null;
    }
    if (token === "-" || !token.startsWith("-")) {
      return token;
    }
    const optionName = token.replace(/^-+/u, "").split("=", 1)[0]?.toLowerCase() ?? "";
    if (!token.includes("=")) {
      index += SQLITE_OPEN_OPTIONS_WITH_VALUES.get(optionName) ?? 0;
    }
  }
  return null;
}

function parseSqliteDatabaseTokens(argv: string[]): string[] {
  if (normalizeCommandBaseName(argv[0]) !== "sqlite3") {
    return [];
  }
  const databaseTokens: string[] = [];
  const commandTokens: string[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const token = expectDefined(argv[index], "sqlite3 argv entry");
    if (token === "--") {
      const databaseToken = argv[index + 1];
      if (databaseToken) {
        databaseTokens.push(databaseToken);
      }
      commandTokens.push(...argv.slice(index + 2));
      break;
    }
    if (token === "-" || !token.startsWith("-")) {
      databaseTokens.push(token);
      commandTokens.push(...argv.slice(index + 1));
      break;
    }
    const optionName = token.replace(/^-+/u, "").split("=", 1)[0]?.toLowerCase() ?? "";
    if (optionName === "cmd") {
      const commandToken = token.includes("=")
        ? token.slice(token.indexOf("=") + 1)
        : argv[index + 1];
      if (commandToken) {
        commandTokens.push(commandToken);
      }
    }
    if (!token.includes("=")) {
      index += SQLITE_OPTIONS_WITH_VALUES.get(optionName) ?? 0;
    }
  }
  for (const commandToken of commandTokens) {
    const databaseToken = parseSqliteOpenCommandDatabaseToken(commandToken);
    if (databaseToken) {
      databaseTokens.push(databaseToken);
    }
  }
  return databaseTokens;
}

// Recognized variable-bearing file: URI bodies whose variables the shell
// expands even inside double quotes. An optional empty or "localhost"
// authority ("file://$VAR/…") expands to the valid URI "file:///<path>/…".
// Other file: URIs (absolute, relative, opaque, tilde) keep fileURLToPath
// semantics.
const SQLITE_URI_RECOGNIZED_VARIABLE_BODY =
  /^(?:\/\/(?:localhost)?)?\$(?:\{?OPENCLAW_STATE_DIR\}?|\{?HOME\}?)(?=$|[\\/])/iu;
const SQLITE_URI_EMPTY_AUTHORITY = /^\/\/(?:localhost)?(?=\$)/iu;

function expandSqliteDatabaseToken(token: string, stateDir: string): string | null {
  let expanded = token.trim();
  if (!expanded || expanded === ":memory:") {
    return null;
  }
  const fileUriBody = expanded.toLowerCase().startsWith("file:")
    ? expanded.slice("file:".length)
    : null;
  if (fileUriBody !== null) {
    let filename: string | undefined;
    if (SQLITE_URI_RECOGNIZED_VARIABLE_BODY.test(fileUriBody)) {
      // Strip recognized variable-bearing URI decoration before the expansions below;
      // fileURLToPath would otherwise prefix the literal variable with "/".
      filename = fileUriBody.replace(SQLITE_URI_EMPTY_AUTHORITY, "").split(/[?#]/u, 1)[0] ?? "";
    } else {
      // Other file: URIs retain fileURLToPath host, percent, and resolution semantics.
      try {
        expanded = fileURLToPath(expanded);
      } catch {
        filename = fileUriBody.split(/[?#]/u, 1)[0] ?? "";
      }
    }
    if (filename !== undefined) {
      if (!filename) {
        return null;
      }
      try {
        expanded = decodeURIComponent(filename);
      } catch {
        expanded = filename;
      }
    }
  }
  const stateVariable = expanded.match(
    /^\$(?:OPENCLAW_STATE_DIR|\{OPENCLAW_STATE_DIR\})(?=$|[\\/])/u,
  );
  if (stateVariable) {
    expanded = `${stateDir}${expanded.slice(stateVariable[0].length)}`;
  }
  const homeVariable = expanded.match(/^\$(?:HOME|\{HOME\})(?=$|[\\/])/u);
  if (homeVariable) {
    expanded = `${os.homedir()}${expanded.slice(homeVariable[0].length)}`;
  }
  if (expanded === "~" || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(os.homedir(), expanded.slice(2));
  }
  return expanded;
}

// One reference directory a shell could be in when it runs a candidate. The guard always
// keeps the declared workdir and adds the shift a literal `cd` would produce, because the
// command text alone cannot prove the `cd` succeeded; `unknown` stands for a `cd` whose
// target only the shell can resolve (a variable, a substitution, `-`, or no operand).
type WorkdirReading = { kind: "known"; dir: string } | { kind: "unknown" };

function declaredWorkdirReadings(context: ExecControlShellCommandContext): WorkdirReading[] {
  return [{ kind: "known", dir: context.workdir ?? process.cwd() }];
}

function workdirReadingsKey(readings: readonly WorkdirReading[]): string {
  return readings.map((reading) => (reading.kind === "known" ? `k:${reading.dir}` : "?")).join("|");
}

function targetsLiveStateSqliteDatabase(
  argv: string[],
  context: ExecControlShellCommandContext,
  readings: readonly WorkdirReading[],
): boolean {
  return parseSqliteDatabaseTokens(argv).some((databaseToken) =>
    resolvesInsideStateDir(databaseToken, context, readings),
  );
}

// Whether one token names a path that lands inside the state directory for any of the
// workdir readings. A relative target under an unknown workdir may point into the state
// directory, so it stays unsafe; an absolute target is judged on its own, exactly as before.
function resolvesInsideStateDir(
  token: string,
  context: ExecControlShellCommandContext,
  readings: readonly WorkdirReading[],
): boolean {
  const stateDir = context.stateDir?.trim();
  if (!stateDir) {
    return false;
  }
  const expandedTarget = expandSqliteDatabaseToken(token, stateDir);
  if (!expandedTarget) {
    return false;
  }
  const canonicalStateDir = resolvePathViaExistingAncestorSync(stateDir);
  const landsInside = (dir: string): boolean => {
    const targetPath = path.isAbsolute(expandedTarget)
      ? expandedTarget
      : path.resolve(dir, expandedTarget);
    const canonicalTarget = resolvePathViaExistingAncestorSync(targetPath);
    return (
      canonicalTarget === canonicalStateDir || isPathInside(canonicalStateDir, canonicalTarget)
    );
  };
  if (path.isAbsolute(expandedTarget)) {
    // An absolute target does not depend on where the shell stands.
    return landsInside(context.workdir ?? process.cwd());
  }
  if (readings.some((reading) => reading.kind === "unknown")) {
    return true;
  }
  return readings.some((reading) => reading.kind === "known" && landsInside(reading.dir));
}

// A `cd` operand the shell would expand at run time cannot pin the workdir. Anything but a
// plain literal directory name (a variable, a substitution, a glob, a tilde, `-`, an option,
// a missing operand) is treated as unknown, never guessed.
function isLiteralDirectoryTarget(token: string): boolean {
  if (!token || token === "-" || token.startsWith("-") || token.startsWith("~")) {
    return false;
  }
  return !/[$`*?[\]]/u.test(token);
}

// The reading change one `cd` step makes, or null when the step is not a `cd` at all.
function resolveCdWorkdirReadings(argv: string[]): WorkdirReading[] | null {
  if (normalizeCommandBaseName(argv[0]) !== "cd") {
    return null;
  }
  const operands = argv.slice(1);
  if (operands.length !== 1) {
    // `cd` (no operand goes to $HOME) and any option/extra operand form stay unknown.
    return [{ kind: "unknown" }];
  }
  const target = (operands[0] ?? "").trim();
  return isLiteralDirectoryTarget(target)
    ? [{ kind: "known", dir: target }]
    : [{ kind: "unknown" }];
}

// A bound on the readings one line may accumulate. More chained `cd`s than this stop being
// pinned and fall back to `unknown`, which is the strict direction.
const MAX_WORKDIR_READINGS = 16;

// Apply one `cd` to the current readings. The declared reading is always retained: a `cd`
// that failed (or was never reached) leaves the shell where it started, so a candidate is
// unsafe when *any* reading points into the state directory. An absolute target only adds
// itself, and an unknown target keeps the whole reference unknown.
function applyCdWorkdirReadings(
  readings: readonly WorkdirReading[],
  delta: readonly WorkdirReading[],
): WorkdirReading[] {
  const next = [...readings];
  const seen = new Set(next.map((reading) => workdirReadingsKey([reading])));
  const push = (reading: WorkdirReading): void => {
    const key = workdirReadingsKey([reading]);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    next.push(reading);
  };
  for (const reading of delta) {
    if (reading.kind === "unknown") {
      push(reading);
      continue;
    }
    const bases = readings.filter((base) => base.kind === "known");
    if (path.isAbsolute(reading.dir)) {
      push({ kind: "known", dir: path.normalize(reading.dir) });
      continue;
    }
    for (const base of bases) {
      push({ kind: "known", dir: path.resolve(base.dir, reading.dir) });
    }
  }
  if (next.length > MAX_WORKDIR_READINGS) {
    return [readings[0] ?? { kind: "unknown" }, { kind: "unknown" }];
  }
  return next;
}

const MAX_GUARD_SHELL_LINE_DEPTH = 32;
const MAX_GUARD_PAYLOAD_DEPTH = 512;

// A database file ending. The live state directory holds the gateway and agent databases,
// so a raw-text mention of the state directory (or of a database file inside it) is the
// fail-closed evidence this path uses.
const RAW_DB_ENDING_PATTERN = "\\.(?:sqlite3?|db)\\b";

// A POSIX `\`-newline continues the logical line, so a state path the author wrapped onto
// the next physical line survives the flattening below. Only an unescaped backslash
// continues; `\\` stays a literal backslash.
function joinLineContinuations(text: string): string {
  let joined = "";
  let index = 0;
  while (index < text.length) {
    const ch = text.charAt(index);
    if (ch !== "\\") {
      joined += ch;
      index += 1;
      continue;
    }
    const start = index;
    while (text.charAt(index) === "\\") {
      index += 1;
    }
    const count = index - start;
    const next = text.charAt(index);
    const continued =
      count % 2 === 1 && (next === "\n" || (next === "\r" && text.charAt(index + 1) === "\n"));
    if (continued) {
      joined += "\\".repeat(count - 1);
      index += next === "\r" ? 2 : 1;
      continue;
    }
    joined += "\\".repeat(count);
  }
  return joined;
}

function collapseRawWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

// One blunt read of the raw text of an unparseable command: join `\`-newline continuations,
// drop the remaining backslashes, expand the state and home variables the shell would expand,
// and collapse every whitespace run. The transform only *gains* matches, so a hit here was
// already carried by the raw text. Nothing interprets quoting or escapes: an unparseable
// command is not guessed at, it is searched for evidence.
function normalizeRawCommandText(
  rawCommand: string,
  context: ExecControlShellCommandContext,
): string {
  const stateDir = context.stateDir?.trim() ?? "";
  return collapseRawWhitespace(
    joinLineContinuations(rawCommand)
      .replace(/\\/gu, "")
      .replace(/\$(?:\{OPENCLAW_STATE_DIR\}|OPENCLAW_STATE_DIR)/gu, stateDir)
      .replace(/\$(?:\{HOME\}|HOME)/gu, os.homedir())
      .replace(/~/gu, os.homedir()),
  );
}

// One path component: the characters that keep a name together. A state-dir needle may only
// match at such a boundary, so a sibling that merely continues the component (`<state>-backup`,
// `<state>XYZ`) or embeds the relative name (`coldstate`) is not a state reference. Quoting,
// whitespace, shell separators, and the text edges are boundaries because none of them is a
// path component character.
//
// Known residual, and the direction is deliberate: any character *outside* this class counts as
// a boundary, so a foreign name that carries the state path as a prefix and continues with such
// a character — `state+backup` behind `<state>` — still matches. That is visible only on the
// blunt unparseable fallback (a command whose quoting cannot be parsed); the parsed path stays
// tight. Such a hit is stricter than the reference, never looser: it can only block more, and
// the parsed path is where a command that a shell can actually resolve is judged.
const RAW_PATH_COMPONENT_PATTERN = "[A-Za-z0-9._~-]";

// The left edge is one path component *plus the directory separator*. A needle that directly
// follows a `/` continues a longer path (`<root>/offline/<state>`, `<root>/other/<state>`) and
// is not a state path of its own. Only the left side is tightened: the right side must keep
// allowing `/`, because a database one directory below the state dir (`<state>/agents/…`) is
// still a state reference.
const RAW_LEFT_BOUNDARY_PATTERN = "[A-Za-z0-9._~/-]";

// The state directory readings a shell could have written: the configured value, its
// canonical form, and its workdir-relative form (a relative open resolves against the
// workdir). Every reading is anchored on both sides at a path boundary (the left edge also
// refuses a preceding `/`, see above); the relative reading additionally needs a separator or
// database ending after it, so a bare
// directory word does not count. The match is case-sensitive: a POSIX file system resolves
// `STATE` and `state` to different directories, so a mention of a case-variant path is not a
// mention of the state directory (the command words below stay case-insensitive).
function rawStateDirNeedles(context: ExecControlShellCommandContext): RegExp[] {
  const stateDir = context.stateDir?.trim();
  if (!stateDir) {
    return [];
  }
  const normalizedStateDir = collapseRawWhitespace(stateDir);
  const normalizedCanonical = collapseRawWhitespace(resolvePathViaExistingAncestorSync(stateDir));
  const relative = collapseRawWhitespace(path.relative(context.workdir ?? process.cwd(), stateDir));
  const absoluteForms = [...new Set([normalizedStateDir, normalizedCanonical])].filter(
    (form) => form.length > 0,
  );
  const needles = absoluteForms.map(
    (form) =>
      new RegExp(
        `(?<!${RAW_LEFT_BOUNDARY_PATTERN})${escapeRegExp(form)}(?!${RAW_PATH_COMPONENT_PATTERN})`,
        "u",
      ),
  );
  if (relative && !relative.startsWith("..")) {
    needles.push(
      new RegExp(
        `(?<!${RAW_LEFT_BOUNDARY_PATTERN})${escapeRegExp(relative)}(?=$|[\\\\/]|${RAW_DB_ENDING_PATTERN})`,
        "u",
      ),
    );
  }
  return needles;
}

// The raw text of a command whose syntax could not be verified. Evidence is a blunt substring
// test on the normalized text: the command mentions the live state directory (or a database
// file inside it) together with a guarded marker word. A report of a path that points
// elsewhere (an offline copy) carries no state-dir mention and stays allowed.
function rawNamesStatePath(rawCommand: string, context: ExecControlShellCommandContext): boolean {
  const needles = rawStateDirNeedles(context);
  if (needles.length === 0) {
    return false;
  }
  const normalizedText = normalizeRawCommandText(rawCommand, context);
  return needles.some((needle) => needle.test(normalizedText));
}

// Partial-parse fallback. `/approve` and the channels-login phrase fire on any marker
// occurrence in the raw text; sqlite3 stays narrow and needs state-path evidence too.
function detectUnparsedExecControlShellCommand(
  rawCommand: string,
  context: ExecControlShellCommandContext,
): UnsafeExecControlShellCommandKind | null {
  if (RAW_APPROVE_MARKER_PATTERN.test(rawCommand)) {
    return "approve";
  }
  if (RAW_CHANNEL_LOGIN_PATTERN.test(rawCommand)) {
    return "channel-login";
  }
  if (RAW_SQLITE_MARKER_PATTERN.test(rawCommand) && rawNamesStatePath(rawCommand, context)) {
    return "live-state-sqlite";
  }
  return null;
}

type GuardedCandidate = {
  argv: string[];
  readings: readonly WorkdirReading[];
};

// The cd door on the unparseable path. A `cd` mention whose chain the syntax analysis could
// not verify leaves the workdir unknown, so a relative database operand beside it is the same
// fail-closed evidence the parsed path uses for an unknown `cd` target. The scan is blunt by
// design, like the rest of this stage: it reads the normalized text, requires the `cd` command
// word at a boundary, and only counts an operand that looks like a database file (a `/` or a
// database ending), so an option value such as `.tables` is never read as a target.
const RAW_CD_MENTION_PATTERN = /(?:^|[\s;&|()'"])cd(?=[\s;&|)]|$)/u;
const RAW_SQLITE3_OPERAND_TEXT_PATTERN = /\bsqlite3(?:\.exe|\.cmd)?\b([^;&|()<>]*)/giu;
const RAW_DB_LOOKING_OPERAND_PATTERN = /^[^/]*\/|\.(?:sqlite3?|db)$/iu;

function rawNamesRelativeSqlite3Target(
  rawCommand: string,
  context: ExecControlShellCommandContext,
): boolean {
  const text = normalizeRawCommandText(rawCommand, context);
  if (!RAW_CD_MENTION_PATTERN.test(text)) {
    return false;
  }
  for (const match of text.matchAll(RAW_SQLITE3_OPERAND_TEXT_PATTERN)) {
    const operand =
      (match[1] ?? "")
        .trim()
        .split(/\s+/u)[0]
        ?.replace(/^["']+|["']+$/gu, "") ?? "";
    if (!operand || operand === ":memory:" || operand.startsWith("-")) {
      continue;
    }
    // A recognized absolute, home, or state-variable form is not a relative target.
    if (operand.startsWith("/") || operand.startsWith("~") || operand.startsWith("$")) {
      continue;
    }
    if (RAW_DB_LOOKING_OPERAND_PATTERN.test(operand)) {
      return true;
    }
  }
  return false;
}

type GuardCandidateSink = {
  candidates: GuardedCandidate[];
  keys: Set<string>;
  markIncomplete: () => void;
};

function pushGuardCandidate(
  sink: GuardCandidateSink,
  candidate: string[],
  readings: readonly WorkdirReading[],
): void {
  if (candidate.length === 0) {
    return;
  }
  const key = `${candidate.join("\u0000")}\u0001${workdirReadingsKey(readings)}`;
  if (sink.keys.has(key)) {
    return;
  }
  sink.keys.add(key);
  sink.candidates.push({ argv: candidate, readings });
}

// Payload walk for one argv: collect the candidates it can name, and analyze each shell
// string it carries (an `eval`/`flock -c` payload) as a line of its own. The workdir
// readings travel with the candidates: a payload line starts where its carrier ran.
async function collectGuardedCandidates(
  argv: string[],
  sink: GuardCandidateSink,
  shellDepth: number,
  readings: readonly WorkdirReading[],
): Promise<void> {
  const result = buildGuardedPayloadCandidates(argv, new Set<string>(), 0, MAX_GUARD_PAYLOAD_DEPTH);
  for (const candidate of result.candidates) {
    pushGuardCandidate(sink, candidate, readings);
  }
  if (result.incomplete) {
    sink.markIncomplete();
  }
  for (const line of result.shellLines) {
    await collectGuardShellLine(line, sink, shellDepth + 1, readings);
  }
}

// Operators that make a step conditional: the step runs only when the shell keeps going past
// its predecessor. `sequence` and `newline-sequence` always continue, so they are not gates.
const CONDITIONAL_OPERATOR_KINDS = new Set(["and", "or", "pipe", "stderr-pipe", "background"]);

// The reading a step runs under, keyed by its index in the step list. `cd` steps are applied
// in source order, so every later step sees the shifts (or the unknown marker) written before
// it.
//
// A `cd` may only pin the workdir when it is guaranteed to run: the step is read as pinned
// when every operator that gates it is a plain sequence or a preceding `cd` (a `cd` that
// gates the step must have succeeded for the step to run at all, so its shift holds). A `cd`
// behind any other gated predecessor (`foo && cd state && …`, `foo || cd state && …`) is not
// inferred: the workdir becomes unknown, which keeps a relative database candidate unsafe.
function guardStepWorkdirReadings(
  steps: readonly CommandStep[],
  base: readonly WorkdirReading[],
  operators: readonly CommandOperator[] = [],
): readonly WorkdirReading[][] {
  const order = steps.map((step, index) => ({ index, startIndex: step.span.startIndex }));
  order.sort((left, right) => left.startIndex - right.startIndex);
  const kindsByFromId = new Map<string, string[]>();
  for (const operator of operators) {
    const kinds = kindsByFromId.get(operator.fromCommandId) ?? [];
    kinds.push(operator.kind);
    kindsByFromId.set(operator.fromCommandId, kinds);
  }
  const byIndex: WorkdirReading[][] = steps.map(() => [...base]);
  const pinned: boolean[] = steps.map(() => true);
  let readings: WorkdirReading[] = [...base];
  let previousIndex: number | undefined;
  for (const { index } of order) {
    const step = steps[index];
    if (previousIndex !== undefined) {
      const previous = steps[previousIndex];
      const previousKinds = previous?.id ? (kindsByFromId.get(previous.id) ?? []) : [];
      const gated = previousKinds.some((kind) => CONDITIONAL_OPERATOR_KINDS.has(kind));
      if (gated) {
        pinned[index] =
          resolveCdWorkdirReadings(previous?.argv ?? []) !== null && pinned[previousIndex] === true;
      }
    }
    const cd = resolveCdWorkdirReadings(step?.argv ?? []);
    if (cd) {
      readings = applyCdWorkdirReadings(
        readings,
        pinned[index] === true ? cd : [{ kind: "unknown" }],
      );
    }
    byIndex[index] = readings;
    previousIndex = index;
  }
  return byIndex;
}

async function collectGuardShellLine(
  line: string,
  sink: GuardCandidateSink,
  shellDepth: number,
  readings: readonly WorkdirReading[],
): Promise<void> {
  if (shellDepth > MAX_GUARD_SHELL_LINE_DEPTH) {
    sink.markIncomplete();
    return;
  }
  let explanation: CommandExplanation | null;
  try {
    explanation = await explainShellCommand(line);
  } catch {
    explanation = null;
  }
  if (explanation?.ok) {
    const steps = [...explanation.topLevelCommands, ...explanation.nestedCommands];
    const stepReadings = guardStepWorkdirReadings(steps, readings, explanation.operators);
    for (const [index, step] of steps.entries()) {
      await collectGuardedCandidates(step.argv, sink, shellDepth, stepReadings[index] ?? readings);
    }
    return;
  }
  // A payload that will not parse still decides nothing on its own; the raw rule does.
  sink.markIncomplete();
}

export async function detectUnsafeExecControlShellCommand(
  command: string,
  context: ExecControlShellCommandContext = {},
): Promise<UnsafeExecControlShellCommandKind | null> {
  const rawCommand = command.trim();
  let explanation: CommandExplanation | null;
  let analysisIncomplete = false;
  try {
    explanation = await explainShellCommand(rawCommand);
  } catch (error) {
    if (error instanceof CommandExplanationWorkLimitError) {
      // The work limit is an analysis failure, not evidence of a state reference: only a marker
      // the general guard rejects anyway may decide the verdict. Everything else keeps the
      // base's hard stop so no host runs a command whose syntax was never analyzed.
      return detectWorkLimitExecControlShellCommand(rawCommand) ?? "incomplete-analysis";
    }
    explanation = null;
    analysisIncomplete = true;
  }
  if (!explanation?.ok) {
    // Partial or failed syntax analysis cannot prove the command is safe.
    analysisIncomplete = true;
  }
  const sink: GuardCandidateSink = {
    candidates: [],
    keys: new Set<string>(),
    markIncomplete: () => {
      analysisIncomplete = true;
    },
  };
  if (explanation?.ok) {
    const steps = [...explanation.topLevelCommands, ...explanation.nestedCommands];
    const stepReadings = guardStepWorkdirReadings(
      steps,
      declaredWorkdirReadings(context),
      explanation.operators,
    );
    for (const [index, step] of steps.entries()) {
      await collectGuardedCandidates(
        step.argv,
        sink,
        0,
        stepReadings[index] ?? declaredWorkdirReadings(context),
      );
    }
  }
  const controlCandidates = uniqueStrings(
    sink.candidates.map((candidate) => candidate.argv.join(" ")),
  );
  for (const candidate of controlCandidates) {
    if (isExecApprovalShellCommand(candidate)) {
      return "approve";
    }
    if (parseOpenClawChannelsLoginShellCommand(candidate)) {
      return "channel-login";
    }
  }
  for (const { argv, readings } of sink.candidates) {
    if (targetsLiveStateSqliteDatabase(argv, context, readings)) {
      return "live-state-sqlite";
    }
  }
  if (analysisIncomplete) {
    return (
      detectUnparsedExecControlShellCommand(rawCommand, context) ??
      (rawNamesRelativeSqlite3Target(rawCommand, context) ? "live-state-sqlite" : null)
    );
  }
  return null;
}

function rejectIncompleteCommandAnalysis(
  unsafeKind: UnsafeExecControlShellCommandKind | null,
): void {
  if (unsafeKind === "incomplete-analysis") {
    throw new Error(
      "exec cannot run a shell command that exceeds the command explanation work limit. Simplify the command so its complete syntax can be inspected before execution.",
    );
  }
}

export async function rejectUnsafeExecControlShellCommand(command: string): Promise<void> {
  const unsafeKind = await detectUnsafeExecControlShellCommand(command);
  rejectIncompleteCommandAnalysis(unsafeKind);
  if (unsafeKind === "approve") {
    throw new Error(
      [
        "exec cannot run /approve commands.",
        "Show the /approve command to the user as chat text, or route it through the approval command handler instead of shell execution.",
      ].join(" "),
    );
  }
  if (unsafeKind === "channel-login") {
    throw new Error(
      [
        "exec cannot run interactive OpenClaw channel login commands.",
        "Run `openclaw channels login` in a terminal on the gateway host, or use the channel-specific login agent tool when available (for WhatsApp: `whatsapp_login`).",
      ].join(" "),
    );
  }
}

export async function rejectUnsafeExecLiveStateSqliteShellCommand(
  command: string,
  context: Required<ExecControlShellCommandContext>,
): Promise<void> {
  const unsafeKind = await detectUnsafeExecControlShellCommand(command, context);
  rejectIncompleteCommandAnalysis(unsafeKind);
  if (unsafeKind !== "live-state-sqlite") {
    return;
  }
  throw new Error(
    [
      "external sqlite3 cannot open databases under the active OpenClaw state directory.",
      "Use OpenClaw commands for live state, or inspect a private backup copy outside `OPENCLAW_STATE_DIR`.",
    ].join(" "),
  );
}
