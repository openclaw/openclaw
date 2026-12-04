import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveGuardedWrapperPayloadArgv } from "./command-analysis/risks.js";
import type { CommandOperator, CommandShape, CommandStep } from "./command-explainer/types.js";

// Working-directory readings for the exec control guard.
//
// A relative database target is resolved against the directory the shell is in. That directory
// is the declared workdir until a `cd` moves it, and the guard may only rely on a move it can
// prove: a literal target on a guaranteed step. Everything else — a variable, a glob, a
// wrapper, a conditional block, a `cd` behind a fallible predecessor — keeps the reading
// unknown, which leaves a relative database candidate unsafe. The declared workdir is always
// retained, so a verdict can only become stricter, never looser.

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

// Operators that make a step conditional: the step runs only when the shell keeps going past
// its predecessor. `sequence` and `newline-sequence` always continue, so they are not gates.
const CONDITIONAL_OPERATOR_KINDS = new Set(["and", "or", "pipe", "stderr-pipe", "background"]);

// Shell shapes whose body runs only when a condition holds. A `cd` inside one of them is not a
// guaranteed step, so its change stays opaque: the workdir becomes unknown (rule 1) instead of
// being inferred. The explainer records the shape for the line, not per step, so the line is
// read as conditional as a whole — strict, never looser.
const CONDITIONAL_BLOCK_SHAPES = new Set(["if", "for", "while", "case"]);

export function lineHasConditionalBlock(shapes: readonly CommandShape[]): boolean {
  return shapes.some((shape) => CONDITIONAL_BLOCK_SHAPES.has(shape));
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

// The reading a step runs under, keyed by its index in the step list. `cd` steps are applied
// in source order, so every later step sees the shifts (or the unknown marker) written before
// it.
//
// A `cd` may only pin the workdir when it is guaranteed to run: the step is read as pinned
// when every operator that gates it is a plain sequence or a preceding `cd` (a `cd` that
// gates the step must have succeeded for the step to run at all, so its shift holds). A `cd`
// behind any other gated predecessor (`foo && cd state && …`, `foo || cd state && …`) or
// inside a conditional block is not inferred: the workdir becomes unknown, which keeps a
// relative database candidate unsafe.
export function guardStepWorkdirReadings(
  steps: readonly CommandStep[],
  base: readonly WorkdirReading[],
  operators: readonly CommandOperator[] = [],
  conditionalBlocks = false,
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
    const cd = resolveCdWorkdirReadings(step?.argv ?? [], rawArgvToken(step, 1, source));
    if (cd) {
      readings = applyCdWorkdirReadings(
        readings,
        pinned[index] === true && !conditionalBlocks ? cd : [{ kind: "unknown" }],
      );
    }
    byIndex[index] = readings;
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
