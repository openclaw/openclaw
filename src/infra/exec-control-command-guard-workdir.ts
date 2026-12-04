import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveGuardedWrapperPayloadArgv } from "./command-analysis/risks.js";
import type { CommandOperator, CommandStep } from "./command-explainer/types.js";

// Working-directory readings for the exec control guard.
//
// A relative database target is resolved against the directory the shell is in, so the guard
// has to know which directory that can be. The answer is read from the command text:
//
// - Every shell *scope* keeps the reading it entered with (the declared workdir, or the
//   reading of the enclosing scope). That reading is always retained, so a verdict can only
//   become stricter, never looser.
// - A literal `cd` on a guaranteed step starts (or continues) the scope's chain. The chain is
//   resolved link by link — each target against the directory the previous link produced — so
//   the last `cd` decides it and the intermediate results are not kept as further readings.
// - Anything the guard cannot prove — a variable, a glob, a wrapper, a `cd` behind a fallible
//   predecessor — keeps the reading unknown, which leaves a relative database candidate
//   unsafe.
// - A `cd` only moves its own scope: a subshell, a command substitution, or a `-c` shell
//   string is a scope of its own and never shifts the surrounding line.

/** One reference directory a shell could be in when it runs a candidate. */
export type WorkdirReading = { kind: "known"; dir: string } | { kind: "unknown" };

/** The executable name of a token: its last path component, without a Windows script ending. */
export function normalizeCommandBaseName(token: string | undefined): string {
  if (!token) {
    return "";
  }
  const base = normalizeLowercaseStringOrEmpty(token.split(/[\\/]/u).at(-1));
  return base.replace(/\.(?:cmd|exe)$/u, "");
}

export function declaredWorkdirReadings(context: { workdir?: string }): WorkdirReading[] {
  return [{ kind: "known", dir: context.workdir ?? process.cwd() }];
}

export function workdirReadingsKey(readings: readonly WorkdirReading[]): string {
  return readings.map((reading) => (reading.kind === "known" ? `k:${reading.dir}` : "?")).join("|");
}

const MAX_WORKDIR_READINGS = 16;

function readingKey(reading: WorkdirReading): string {
  return reading.kind === "known" ? `k:${reading.dir}` : "?";
}

/** The readings of one list, with the other list's readings added, and `unknown` kept. */
function mergeWorkdirReadings(
  first: readonly WorkdirReading[],
  second: readonly WorkdirReading[],
): WorkdirReading[] {
  const merged: WorkdirReading[] = [];
  const seen = new Set<string>();
  for (const reading of [...first, ...second]) {
    const key = readingKey(reading);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(reading);
  }
  if (merged.length > MAX_WORKDIR_READINGS) {
    return [first[0] ?? { kind: "unknown" }, { kind: "unknown" }];
  }
  return merged;
}

/** The same readings with an unknown reference added (the strict direction). */
function withUnknownReading(readings: readonly WorkdirReading[]): WorkdirReading[] {
  return mergeWorkdirReadings(readings, [{ kind: "unknown" }]);
}

// Resolve one `cd` against the readings it applies to: each known directory is moved by the
// target, an absolute target only names itself, and an unknown reference stays unknown.
function applyWorkdirShift(
  from: readonly WorkdirReading[],
  delta: readonly WorkdirReading[],
): WorkdirReading[] {
  const shifted: WorkdirReading[] = [];
  for (const reading of from) {
    if (reading.kind === "unknown") {
      shifted.push(reading);
      continue;
    }
    for (const move of delta) {
      if (move.kind === "unknown") {
        shifted.push(move);
        continue;
      }
      shifted.push(
        path.isAbsolute(move.dir)
          ? { kind: "known", dir: path.normalize(move.dir) }
          : { kind: "known", dir: path.resolve(reading.dir, move.dir) },
      );
    }
  }
  if (from.length === 0) {
    return [...delta];
  }
  return mergeWorkdirReadings([], shifted);
}

// A `cd` operand the shell would expand at run time cannot pin the workdir. Anything but a
// plain literal directory name (a variable, a substitution, a glob, `-`, an option, a missing
// operand, a tilde) is treated as unknown, never guessed. The decoded argv token is what the
// builtin sees; the raw spelling decides whether the shell would have expanded anything, so a
// quoted token stays literal (`cd 'offline[1]'` names that directory, it does not glob).
function isLiteralDirectoryTarget(token: string, rawSpelling: string | undefined): boolean {
  if (!token || token === "-" || token.startsWith("-")) {
    return false;
  }
  if (rawSpelling === undefined ? token.startsWith("~") : rawSpelling.startsWith("~")) {
    return false;
  }
  return !hasUnquotedShellExpansion(rawSpelling, token);
}

// Whether the raw spelling carries a shell expansion outside quoting and escapes: a variable,
// a command substitution, or a glob metacharacter. Only the raw spelling can tell: the argv
// token has its quotes and escapes already removed.
function hasUnquotedShellExpansion(rawSpelling: string | undefined, token: string): boolean {
  if (rawSpelling === undefined) {
    return /[$`*?[\]]/u.test(token);
  }
  const expansion = (ch: string): boolean =>
    ch === "$" || ch === "`" || ch === "*" || ch === "?" || ch === "[" || ch === "]";
  let index = 0;
  while (index < rawSpelling.length) {
    const ch = rawSpelling.charAt(index);
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "'") {
      const end = rawSpelling.indexOf("'", index + 1);
      index = end < 0 ? rawSpelling.length : end + 1;
      continue;
    }
    if (ch === '"') {
      // Inside double quotes only a variable and a command substitution still expand.
      index += 1;
      while (index < rawSpelling.length) {
        const inner = rawSpelling.charAt(index);
        if (inner === "\\") {
          index += 2;
          continue;
        }
        if (inner === '"') {
          index += 1;
          break;
        }
        if (inner === "$" || inner === "`") {
          return true;
        }
        index += 1;
      }
      continue;
    }
    if (expansion(ch)) {
      return true;
    }
    index += 1;
  }
  return false;
}

// A bound on the transparent wrapper levels unwrapped while looking for a hidden `cd`.
const MAX_CD_WRAPPER_DEPTH = 8;

// The argv of a `cd` hidden behind transparent wrappers, or null while no wrapper hides one.
function resolveWrappedCdArgv(argv: string[]): string[] | null {
  let current = argv;
  const seen = new Set<string>([current.join("\u0000")]);
  for (let depth = 0; depth < MAX_CD_WRAPPER_DEPTH; depth += 1) {
    const payload = resolveGuardedWrapperPayloadArgv(current);
    if (!payload || payload.length === 0) {
      return null;
    }
    if (normalizeCommandBaseName(payload[0]) === "cd") {
      return payload;
    }
    const key = payload.join("\u0000");
    if (seen.has(key)) {
      return null;
    }
    seen.add(key);
    current = payload;
  }
  return null;
}

// The reading change one `cd` step makes, or null when the step is not a `cd` at all.
//
// A `cd` behind a transparent wrapper (`time cd state`, `nice -n 5 cd state`) is not a plainly
// guaranteed `cd` step: the wrapper keeps the change opaque, so the workdir is unknown instead
// of inferred. The same holds when the operand cannot be resolved statically.
function resolveCdWorkdirReadings(argv: string[], rawTarget?: string): WorkdirReading[] | null {
  if (normalizeCommandBaseName(argv[0]) !== "cd") {
    return resolveWrappedCdArgv(argv) ? [{ kind: "unknown" }] : null;
  }
  const operands = argv.slice(1);
  if (operands.length !== 1) {
    // `cd` (no operand goes to $HOME) and any option/extra operand form stay unknown.
    return [{ kind: "unknown" }];
  }
  const target = operands[0] ?? "";
  return isLiteralDirectoryTarget(target, rawTarget)
    ? [{ kind: "known", dir: target }]
    : [{ kind: "unknown" }];
}

// Operators that make a step conditional: the step runs only when the shell keeps going past
// its predecessor. `sequence` and `newline-sequence` always continue, so they are not gates.
const CONDITIONAL_OPERATOR_KINDS = new Set(["and", "or", "pipe", "stderr-pipe", "background"]);

/** One shell scope and the working directories its steps can run in. */
type WorkdirScope = {
  /** Where the scope entered (the declared workdir or the enclosing scope's readings). */
  base: WorkdirReading[];
  /** The scope's `cd` chain result, or null while no literal `cd` has moved it. */
  chain: WorkdirReading[] | null;
};

function scopeReadings(scope: WorkdirScope): WorkdirReading[] {
  return scope.chain ? mergeWorkdirReadings(scope.base, scope.chain) : scope.base;
}

// The unclosed subshell scopes at a source offset, innermost last. Quoting and escapes are
// honored so a `(` inside a string never opens a scope.
function subshellScopeStack(source: string, offset: number): number[] {
  const stack: number[] = [];
  let index = 0;
  const limit = Math.min(offset, source.length);
  while (index < limit) {
    const ch = source.charAt(index);
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "'") {
      const end = source.indexOf("'", index + 1);
      index = end < 0 ? limit : end + 1;
      continue;
    }
    if (ch === '"') {
      index += 1;
      while (index < limit) {
        const inner = source.charAt(index);
        if (inner === "\\") {
          index += 2;
          continue;
        }
        if (inner === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (ch === "(") {
      stack.push(index);
      index += 1;
      continue;
    }
    if (ch === ")") {
      stack.pop();
      index += 1;
      continue;
    }
    index += 1;
  }
  return stack;
}

// The scope a step runs in: its own shell string or command substitution, or the subshell it
// sits in. The enclosing scope is the parent, so a nested scope inherits the readings of the
// scope it was started from.
function stepScopeKey(
  step: CommandStep,
  source: string,
): { key: string; parentKey: string | undefined } {
  if (step.context !== "top-level") {
    return {
      key: `${step.context}:${step.parentCommandId ?? ""}`,
      parentKey: `top:${subshellScopeStack(source, step.span.startIndex).at(-1) ?? -1}`,
    };
  }
  const stack = subshellScopeStack(source, step.span.startIndex);
  const own = stack.at(-1) ?? -1;
  return {
    key: `top:${own}`,
    parentKey: own === -1 ? undefined : `top:${stack.at(-2) ?? -1}`,
  };
}

// The raw spelling of one argv token, from the source span the explainer recorded for it. It
// is what decides whether the shell would have expanded the token.
function rawArgvToken(
  step: CommandStep | undefined,
  index: number,
  source: string,
): string | undefined {
  const span = step?.argvSpans?.[index];
  return span ? source.slice(span.startIndex, span.endIndex) : undefined;
}

// The reading a step runs under, keyed by its index in the step list. Steps are read in source
// order, so every later step sees the `cd` moves written before it — within its own scope.
//
// A `cd` may only pin the workdir when it is guaranteed to run: a step behind a fallible
// predecessor (`foo && cd state && …`, `foo || cd state && …`) is not inferred at all, and the
// reading becomes unknown, which keeps a relative database candidate unsafe.
export function guardStepWorkdirReadings(
  steps: readonly CommandStep[],
  base: readonly WorkdirReading[],
  operators: readonly CommandOperator[] = [],
  source = "",
): readonly WorkdirReading[][] {
  const order = steps.map((step, index) => ({ index, startIndex: step.span.startIndex }));
  order.sort((left, right) => left.startIndex - right.startIndex);
  const kindsByFromId = new Map<string, string[]>();
  for (const operator of operators) {
    const kinds = kindsByFromId.get(operator.fromCommandId) ?? [];
    kinds.push(operator.kind);
    kindsByFromId.set(operator.fromCommandId, kinds);
  }
  const scopes = new Map<string, WorkdirScope>();
  const byIndex: WorkdirReading[][] = steps.map(() => [...base]);
  // Whether the step's `cd` is guaranteed to run: its predecessor must not gate it through a
  // fallible operator, unless that predecessor is itself a pinned `cd` (a `cd` that gates the
  // step must have succeeded for the step to run at all, so the chain holds).
  const pinned: boolean[] = steps.map(() => true);
  let previousIndex: number | undefined;
  for (const { index } of order) {
    const step = steps[index];
    if (!step) {
      continue;
    }
    const { key, parentKey } = stepScopeKey(step, source);
    let scope = scopes.get(key);
    if (!scope) {
      const parent = parentKey === undefined ? undefined : scopes.get(parentKey);
      scope = { base: parent ? [...scopeReadings(parent)] : [...base], chain: null };
      scopes.set(key, scope);
    }
    const argv = step.argv;
    const cd = resolveCdWorkdirReadings(argv, rawArgvToken(step, 1, source));
    if (cd) {
      const previous = previousIndex === undefined ? undefined : steps[previousIndex];
      const previousKinds = previous?.id ? (kindsByFromId.get(previous.id) ?? []) : [];
      const gated = previousKinds.some((kind) => CONDITIONAL_OPERATOR_KINDS.has(kind));
      if (gated) {
        pinned[index] =
          resolveCdWorkdirReadings(previous?.argv ?? []) !== null &&
          (previousIndex === undefined || pinned[previousIndex] === true);
      }
      if (!pinned[index] || (cd.length === 1 && cd[0]?.kind === "unknown")) {
        // Not provable: the reading stays unknown from here on.
        scope.base = withUnknownReading(scopeReadings(scope));
        scope.chain = null;
      } else {
        // The chain is resolved link by link, so the last `cd` decides it.
        scope.chain = applyWorkdirShift(scope.chain ?? scope.base, cd);
      }
    }
    byIndex[index] = scopeReadings(scope);
    previousIndex = index;
  }
  return byIndex;
}

// The cd door on the unparseable path. A `cd` mention whose chain the syntax analysis could
// not verify leaves the workdir unknown, so a relative database operand beside it is the same
// fail-closed evidence the parsed path uses for an unknown `cd` target. The scan is blunt by
// design, like the rest of that stage: it reads the normalized text, requires the `cd` command
// word at a boundary, and only counts an operand that looks like a database file (a `/` or a
// database ending), so an option value such as `.tables` is never read as a target.
const RAW_CD_MENTION_PATTERN = /(?:^|[\s;&|()'"])cd(?=[\s;&|)]|$)/u;
// The guarded command word at a command boundary: after a shell separator (or at the text
// start), never directly after the `cd` word — so a quoted report string such as
// `'cd sqlite3 x.sqlite'` is not read as a chain.
const RAW_SQLITE3_COMMAND_PATTERN =
  /(?:^|[;&|()]|\bthen\b|\bdo\b|\belse\b)\s*sqlite3(?:\.exe|\.cmd)?\b([^;&|()<>]*)/giu;
const RAW_DB_LOOKING_OPERAND_PATTERN = /^[^/]*\/|\.(?:sqlite3?|db)$/iu;

// Whether one `sqlite3` operand run names a database file a POSIX shell would resolve relative
// to the workdir. Option words (`-readonly`) and non-target words (`.tables`) are skipped.
function namesRelativeDatabaseOperand(operandText: string): boolean {
  for (const raw of operandText.trim().split(/\s+/u)) {
    const operand = raw.replace(/^["']+|["']+$/gu, "");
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

/** Whether normalized command text names a `cd` beside a relative database operand. */
export function rawNamesRelativeSqlite3Target(normalizedText: string): boolean {
  if (!RAW_CD_MENTION_PATTERN.test(normalizedText)) {
    return false;
  }
  for (const match of normalizedText.matchAll(RAW_SQLITE3_COMMAND_PATTERN)) {
    if (namesRelativeDatabaseOperand(match[1] ?? "")) {
      return true;
    }
  }
  return false;
}
