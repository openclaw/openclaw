import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { splitShellArgs } from "../utils/shell-argv.js";
import { resolveGuardedWrapperPayloadArgv } from "./command-analysis/risks.js";
import type { CommandOperator, CommandShape, CommandStep } from "./command-explainer/types.js";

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
// - A reachable *branch* is never overwritten: an `or` successor, and every `cd` after the
//   first one in a line that contains a conditional block, add their reading instead of
//   replacing the chain. A branch the guard cannot resolve keeps the reading unknown.
// - Anything the guard cannot prove — a variable, a glob, a wrapper, a `cd` behind a fallible
//   predecessor — keeps the reading unknown, which leaves a relative database candidate
//   unsafe.
// - A `cd` only moves its own scope: a subshell, a command substitution, or a `-c` shell
//   string is a scope of its own and never shifts the surrounding line. `eval` is the
//   exception: it runs in the calling shell, so its payload shares that scope.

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

/** Every reading of every list, without duplicates; `unknown` is kept. */
function mergeWorkdirReadings(lists: readonly (readonly WorkdirReading[])[]): WorkdirReading[] {
  const merged: WorkdirReading[] = [];
  const seen = new Set<string>();
  let first: WorkdirReading[] = [];
  for (const list of lists) {
    if (list.length > 0 && first.length === 0) {
      first = [...list];
    }
    for (const reading of list) {
      const key = readingKey(reading);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push(reading);
    }
  }
  if (merged.length > MAX_WORKDIR_READINGS) {
    return [first[0] ?? { kind: "unknown" }, { kind: "unknown" }];
  }
  return merged;
}

/** The same readings with an unknown reference added (the strict direction). */
function withUnknownReading(readings: readonly WorkdirReading[]): WorkdirReading[] {
  return mergeWorkdirReadings([readings, [{ kind: "unknown" }]]);
}

// Resolve one `cd` against the readings it applies to: each known directory is moved by the
// target, an absolute target only names itself, and an unknown reference stays unknown.
function applyWorkdirShift(
  from: readonly WorkdirReading[],
  delta: readonly WorkdirReading[],
): WorkdirReading[] {
  if (from.length === 0) {
    return [...delta];
  }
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
  return mergeWorkdirReadings([shifted]);
}

// A `cd` operand the shell would expand at run time cannot pin the workdir. Anything but a
// plain literal directory name (a variable, a substitution, a glob, `-`, an option, a missing
// operand, a tilde) is treated as unknown, never guessed. The decoded argv token is what the
// builtin sees; the raw spelling decides whether the shell would have expanded anything, so a
// quoted token stays literal (`cd 'offline[1]'`, `cd $'/tmp'`, `cd "state "`).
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
// token has its quotes and escapes already removed. `$'…'` is bash's ANSI-C quoting and stays
// literal, like `'…'`.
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
    // `$'…'` quotes literally; `$"…"` expands like `"…"`.
    if (ch === "$") {
      const next = rawSpelling.charAt(index + 1);
      if (next === "'") {
        const end = rawSpelling.indexOf("'", index + 2);
        index = end < 0 ? rawSpelling.length : end + 1;
        continue;
      }
      if (next === '"') {
        index += 1;
        continue;
      }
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

// The reading change one `cd` argv makes, or null when the argv is not a `cd` at all.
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

// An `eval` payload runs in the calling shell. A payload that is a plain `cd <target>` is read
// as a `cd` step in the current scope; a payload with shell syntax is analyzed as a line of its
// own by the payload walk, whose readings do not come back to this scope — so a directory
// change at the payload's top level reads as unknown instead of being lost (fail-closed).
function resolveEvalCdWorkdirReadings(argv: string[]): WorkdirReading[] | null {
  if (normalizeCommandBaseName(argv[0]) !== "eval") {
    return null;
  }
  const payload = argv.slice(1).join(" ").trim();
  if (!payload) {
    return null;
  }
  if (!/[;&|<>()`\n]/u.test(payload)) {
    const payloadArgv = splitShellArgs(payload);
    if (payloadArgv && normalizeCommandBaseName(payloadArgv[0]) === "cd") {
      return resolveCdWorkdirReadings(payloadArgv);
    }
    return null;
  }
  // A change the payload walk cannot hand back must not read as allowed. A `cd` inside a
  // subshell of the payload stays in that child scope, so it does not count.
  return payloadChangesCallerDirectory(payload) ? [{ kind: "unknown" }] : null;
}

// Whether a shell string changes the caller's directory: a `cd` command word at the payload's
// own subshell level, outside quoting and outside a `#` comment (`eval "true; # cd state"` only
// runs `true`). A quoted run that no shell carrier holds is data — a `printf` argument or a
// report string — so a `cd` inside it is not a command (`eval "printf '%s' 'cd state'"` only
// prints); a run a carrier does hold (`eval 'cd state'`) is executed by the calling shell and
// stays. Masking the data runs first is the strict direction: it can only drop a `cd` the shell
// never runs.
function payloadChangesCallerDirectory(payload: string): boolean {
  const text = maskPayloadDataRuns(maskShellComments(payload));
  const scanner = createScopeScanner(text);
  const commandPattern = /(?:^|[\s;&|()])cd(?=[\s;&|)]|$)/gu;
  for (const match of text.matchAll(commandPattern)) {
    const at = match.index + match[0].length - 2;
    if (scanner.stackAt(at).length === 0) {
      return true;
    }
  }
  return false;
}

// Replace `#` comments with spaces, keeping the offsets: a `#` at a command start opens a
// comment until the end of its line, and a `#` inside quoting or behind a backslash does not.
function maskShellComments(text: string): string {
  let masked = "";
  let index = 0;
  let atCommandStart = true;
  while (index < text.length) {
    const ch = text.charAt(index);
    if (ch === "\\") {
      masked += text.slice(index, index + 2);
      index += 2;
      atCommandStart = false;
      continue;
    }
    if (ch === "#" && atCommandStart) {
      const newline = text.indexOf("\n", index);
      const stop = newline < 0 ? text.length : newline;
      masked += " ".repeat(stop - index);
      index = stop;
      atCommandStart = true;
      continue;
    }
    if (ch === "'" || (ch === "$" && text.charAt(index + 1) === "'")) {
      const open = ch === "$" ? index + 1 : index;
      const ansi = ch === "$";
      let scan = open + 1;
      while (scan < text.length) {
        const inner = text.charAt(scan);
        if (inner === "\\" && ansi) {
          scan += 2;
          continue;
        }
        if (inner === "'") {
          scan += 1;
          break;
        }
        scan += 1;
      }
      masked += text.slice(index, scan);
      index = scan;
      atCommandStart = false;
      continue;
    }
    if (ch === '"') {
      let scan = index + 1;
      while (scan < text.length) {
        const inner = text.charAt(scan);
        if (inner === "\\") {
          scan += 2;
          continue;
        }
        if (inner === '"') {
          scan += 1;
          break;
        }
        scan += 1;
      }
      masked += text.slice(index, scan);
      index = scan;
      atCommandStart = false;
      continue;
    }
    masked += ch;
    index += 1;
    atCommandStart =
      ch === " " ||
      ch === "\t" ||
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "(" ||
      ch === "<";
  }
  return masked;
}

// Replace every quoted run of a shell string that no shell carrier holds with spaces, keeping
// the offsets: such a run is data (a `printf` argument, a report string), so a `cd` or a
// separator inside it is not a command. A run a carrier holds (`eval`, `sh -c`, …) stays, since
// the carrier executes it. Quoting follows the shell — `'…'` and `"…"` honor backslash escapes,
// `$'…'` is ANSI-C quoting whose escaped quote does not end the run — and an unterminated run
// makes the string unreadable, so nothing is masked then (the scan stays fail-closed).
function maskPayloadDataRuns(text: string): string {
  const carrierEnds: number[] = [];
  for (const match of text.matchAll(RAW_SHELL_CARRIER_SCAN_PATTERN)) {
    carrierEnds.push((match.index ?? 0) + match[0].length);
  }
  let nextCarrier = 0;
  let commandStart = 0;
  let masked = "";
  let index = 0;
  while (index < text.length) {
    const ch = text.charAt(index);
    if (ch === "\\") {
      masked += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (ch !== "'" && ch !== '"') {
      masked += ch;
      index += 1;
      if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === "\n") {
        commandStart = index;
      }
      continue;
    }
    const ansi = ch === "'" && text.charAt(index - 1) === "$";
    const escapable = ch === '"' || ansi;
    let stop = index + 1;
    while (stop < text.length) {
      const inner = text.charAt(stop);
      if (inner === "\\" && escapable) {
        stop += 2;
        continue;
      }
      if (inner === ch) {
        break;
      }
      stop += 1;
    }
    if (stop >= text.length) {
      return text;
    }
    const runEnd = stop + 1;
    while (nextCarrier < carrierEnds.length && (carrierEnds[nextCarrier] ?? 0) < commandStart) {
      nextCarrier += 1;
    }
    const carried = nextCarrier < carrierEnds.length && (carrierEnds[nextCarrier] ?? 0) <= index;
    masked += carried ? text.slice(index, runEnd) : " ".repeat(runEnd - index);
    index = runEnd;
  }
  return masked;
}

// Operators that make a step conditional: the step runs only when the shell keeps going past
// its predecessor. `sequence` and `newline-sequence` always continue, so they are not gates.
const CONDITIONAL_OPERATOR_KINDS = new Set(["and", "or", "pipe", "stderr-pipe", "background"]);

// Operator kinds whose successor runs only if the predecessor *failed*: both links stay
// reachable, so the successor's reading is added instead of replacing the chain.
const BRANCHING_OPERATOR_KINDS = new Set(["or"]);

// Shell shapes whose body runs only when a condition holds. The explainer records the shape
// for the line, not per step, so a line that contains one keeps every `cd` after the first as
// a separate reachable branch — strict, never looser.
const CONDITIONAL_BLOCK_SHAPES = new Set(["if", "for", "while", "case"]);

/** One shell scope and the working directories its steps can run in. */
type WorkdirScope = {
  /** Where the scope entered (the declared workdir or the enclosing scope's readings). */
  base: WorkdirReading[];
  /** The deterministic `cd` chain of the first link, or null while none has run. */
  chain: WorkdirReading[] | null;
  /** Readings of the further reachable branches (an `or` link, a conditional block). */
  branches: WorkdirReading[] | null;
};

function scopeReadings(scope: WorkdirScope): WorkdirReading[] {
  return mergeWorkdirReadings([scope.base, scope.chain ?? [], scope.branches ?? []]);
}

// A forward scanner over the line that knows quoting, escapes, and comments, so a `(` or `)`
// inside a string or behind a `#` never opens or closes a scope. It walks the source once: the
// offsets asked for are non-decreasing, and a regression falls back to a fresh walk.
type ScopeScanner = { stackAt(offset: number): number[] };

function createScopeScanner(source: string): ScopeScanner {
  const memo = new Map<number, number[]>();
  let cursor = 0;
  let stack: number[] = [];
  let atCommandStart = true;
  const isBoundary = (ch: string): boolean =>
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === ";" ||
    ch === "|" ||
    ch === "&" ||
    ch === "(" ||
    ch === "<" ||
    ch === ">";
  const walk = (limit: number): void => {
    while (cursor < limit && cursor < source.length) {
      const ch = source.charAt(cursor);
      if (ch === "\\") {
        cursor += 2;
        atCommandStart = false;
        continue;
      }
      if (ch === "#" && atCommandStart) {
        const newline = source.indexOf("\n", cursor);
        cursor = newline < 0 ? source.length : newline + 1;
        atCommandStart = true;
        continue;
      }
      if (ch === "'" || (ch === "$" && source.charAt(cursor + 1) === "'")) {
        const open = ch === "$" ? cursor + 1 : cursor;
        // Inside `$'…'` a backslash escape keeps a quote from closing the run.
        const ansi = ch === "$";
        let scan = open + 1;
        while (scan < source.length) {
          const inner = source.charAt(scan);
          if (inner === "\\" && ansi) {
            scan += 2;
            continue;
          }
          if (inner === "'") {
            scan += 1;
            break;
          }
          scan += 1;
        }
        cursor = scan;
        atCommandStart = false;
        continue;
      }
      if (ch === '"') {
        cursor += 1;
        while (cursor < source.length) {
          const inner = source.charAt(cursor);
          if (inner === "\\") {
            cursor += 2;
            continue;
          }
          if (inner === '"') {
            cursor += 1;
            break;
          }
          cursor += 1;
        }
        atCommandStart = false;
        continue;
      }
      if (ch === "(") {
        stack.push(cursor);
        cursor += 1;
        atCommandStart = true;
        continue;
      }
      if (ch === ")") {
        stack.pop();
        cursor += 1;
        atCommandStart = false;
        continue;
      }
      atCommandStart = isBoundary(ch);
      cursor += 1;
    }
  };
  return {
    stackAt(offset: number): number[] {
      const cached = memo.get(offset);
      if (cached) {
        return cached;
      }
      if (offset < cursor) {
        // A regression cannot happen for source-ordered steps; fall back to a fresh walk.
        cursor = 0;
        stack = [];
        atCommandStart = true;
      }
      walk(offset);
      const snapshot = [...stack];
      memo.set(offset, snapshot);
      return snapshot;
    },
  };
}

// The scope a step runs in: its own shell string or command substitution, or the subshell it
// sits in. The enclosing scope is the parent, so a nested scope inherits the readings of the
// scope it was started from. `eval` runs in the calling shell, so its payload shares the
// carrier's scope instead of opening one.
function resolveStepScopeKey(
  step: CommandStep,
  steps: readonly CommandStep[],
  scanner: ScopeScanner,
  computed: Map<number, string>,
): { key: string; parentKey: string | undefined } {
  const stack = scanner.stackAt(step.span.startIndex);
  const own = stack.at(-1) ?? -1;
  const outerKey = `top:${own}`;
  if (step.context === "top-level") {
    return { key: outerKey, parentKey: own === -1 ? undefined : `top:${stack.at(-2) ?? -1}` };
  }
  const carrierIndex = steps.findIndex((candidate) => candidate.id === step.parentCommandId);
  const carrier = carrierIndex >= 0 ? steps[carrierIndex] : undefined;
  const carrierKey = computed.get(carrierIndex) ?? outerKey;
  if (carrier && normalizeCommandBaseName(carrier.argv[0]) === "eval") {
    return { key: carrierKey, parentKey: undefined };
  }
  return { key: `${step.context}:${step.parentCommandId ?? ""}`, parentKey: carrierKey };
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
  shapes: readonly CommandShape[] = [],
  source = "",
  definedFunctionNames: readonly string[] = [],
  dynamicExecutable = false,
): readonly WorkdirReading[][] {
  const order = steps.map((step, index) => ({ index, startIndex: step.span.startIndex }));
  order.sort((left, right) => left.startIndex - right.startIndex);
  const kindsByFromId = new Map<string, string[]>();
  for (const operator of operators) {
    const kinds = kindsByFromId.get(operator.fromCommandId) ?? [];
    kinds.push(operator.kind);
    kindsByFromId.set(operator.fromCommandId, kinds);
  }
  const scanner = createScopeScanner(source);
  const scopeKeys = new Map<number, string>();
  const scopes = new Map<string, WorkdirScope>();
  const byIndex: WorkdirReading[][] = steps.map(() => [...base]);
  const conditionalLine = shapes.some((shape) => CONDITIONAL_BLOCK_SHAPES.has(shape));
  // Whether a defined function of this line is called somewhere in it: only then can its body
  // have moved the caller's directory.
  const executableNames = new Set(
    steps.map((step) => normalizeCommandBaseName(step.argv[0])).filter((name) => name.length > 0),
  );
  const functionBodyCanRun =
    dynamicExecutable ||
    definedFunctionNames.some((name) => executableNames.has(normalizeCommandBaseName(name)));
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
    const { key, parentKey } = resolveStepScopeKey(step, steps, scanner, scopeKeys);
    scopeKeys.set(index, key);
    let scope = scopes.get(key);
    if (!scope) {
      const parent = parentKey === undefined ? undefined : scopes.get(parentKey);
      scope = {
        base: parent ? [...scopeReadings(parent)] : [...base],
        chain: null,
        branches: null,
      };
      scopes.set(key, scope);
    }
    const argv = step.argv;
    const cd =
      resolveCdWorkdirReadings(argv, rawArgvToken(step, 1, source)) ??
      resolveEvalCdWorkdirReadings(argv);
    if (cd) {
      const previous = previousIndex === undefined ? undefined : steps[previousIndex];
      const previousKinds = previous?.id ? (kindsByFromId.get(previous.id) ?? []) : [];
      const previousIsCd =
        previous !== undefined && resolveCdWorkdirReadings(previous.argv) !== null;
      const gated = previousKinds.some((kind) => CONDITIONAL_OPERATOR_KINDS.has(kind));
      if (
        gated &&
        !(previousIsCd && previousIndex !== undefined && pinned[previousIndex] === true)
      ) {
        pinned[index] = false;
      }
      const branching = conditionalLine
        ? scope.chain !== null
        : previousIsCd && previousKinds.some((kind) => BRANCHING_OPERATOR_KINDS.has(kind));
      if (!pinned[index] || (cd.length === 1 && cd[0]?.kind === "unknown")) {
        // Not provable: the reading stays unknown from here on.
        scope.base = withUnknownReading(scopeReadings(scope));
        scope.chain = null;
        scope.branches = null;
      } else {
        // The chain is resolved link by link, so the last `cd` decides it.
        const chained = applyWorkdirShift(scope.chain ?? scope.base, cd);
        if (branching) {
          // A reachable branch is never overwritten. The chain so far was its own branch, and
          // the new `cd` is reachable against the scope's entry as well; the chain keeps going
          // because a following `cd` in the same branch or body is another link of it
          // (`cd other; cd ../state`).
          scope.branches = mergeWorkdirReadings([
            scope.branches ?? [],
            scope.chain ?? [],
            applyWorkdirShift(scope.base, cd),
          ]);
        }
        scope.chain = chained;
      }
      // A function body runs in the caller's shell once the function is called, so a `cd` in it
      // can move the enclosing scope. The guard cannot see the call graph — a call through a
      // variable only shows as a dynamic executable — so when a defined function of this line
      // can be reached, the enclosing reading becomes unknown instead of staying pinned; a
      // function that is never called keeps its body out of the answer.
      if (key.startsWith("function-definition:") && functionBodyCanRun) {
        const enclosingKey = parentKey ?? "top:-1";
        let enclosing = scopes.get(enclosingKey);
        if (!enclosing) {
          // The definition may stand before any step of its enclosing scope, so seed it here.
          enclosing = { base: [...base], chain: null, branches: null };
          scopes.set(enclosingKey, enclosing);
        }
        enclosing.base = withUnknownReading(scopeReadings(enclosing));
        enclosing.chain = null;
        enclosing.branches = null;
      }
    }
    byIndex[index] = scopeReadings(scope);
    previousIndex = index;
  }
  return byIndex;
}

// The cd door on the unparseable path. A `cd` mention whose chain the syntax analysis could
// not verify leaves the workdir unknown, so a relative database operand beside it is the same
// fail-closed evidence the parsed path uses for an unknown `cd` target.
//
// The scan is blunt by design, with one exception the review made necessary: a quoted run that
// is *not* a shell carrier's payload is data (a `printf` argument, a report string), and a
// separator or a `cd` inside it is not a command. Such runs are masked before the search, so
// `printf '%s' 'cd state; sqlite3 x.sqlite'` stays text while
// `sh -c 'cd state && sqlite3 x.sqlite'` still reads as a chain.
const RAW_CD_MENTION_PATTERN = /(?:^|[\s;&|()'"])cd(?=[\s;&|)]|$)/u;
// The guarded command word at a command boundary: after a shell separator (or at the text
// start), never directly after the `cd` word.
const RAW_SQLITE3_COMMAND_PATTERN =
  /(?:^|[;&|()]|\bthen\b|\bdo\b|\belse\b)\s*sqlite3(?:\.exe|\.cmd)?\b([^;&|()<>]*)/giu;
const RAW_DB_LOOKING_OPERAND_PATTERN = /^[^/]*\/|\.(?:sqlite3?|db)$/iu;

// Words that hand a quoted run to a shell, which then executes what the quotes hold.
const RAW_SHELL_CARRIER_PATTERN =
  /(?:^|[\s;&|()])(?:sh|bash|dash|zsh|ksh|eval|flock)(?=[\s;&|)]|$)/iu;
// The same words, scanned once over the whole text by the quote masker.
const RAW_SHELL_CARRIER_SCAN_PATTERN = new RegExp(RAW_SHELL_CARRIER_PATTERN.source, "giu");

// Replace every quoted run that no shell carrier holds with spaces, keeping the offsets. One
// pass: the quote runs and the carrier words are walked once, so the cost is linear in the
// text length.
function maskDataQuotes(text: string): string {
  const carrierEnds: number[] = [];
  for (const match of text.matchAll(RAW_SHELL_CARRIER_SCAN_PATTERN)) {
    carrierEnds.push((match.index ?? 0) + match[0].length);
  }
  let nextCarrier = 0;
  let commandStart = 0;
  let masked = "";
  let index = 0;
  while (index < text.length) {
    const ch = text.charAt(index);
    if (ch === "\\") {
      masked += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (ch !== "'" && ch !== '"') {
      masked += ch;
      index += 1;
      if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === "\n") {
        commandStart = index;
      }
      continue;
    }
    let stop = index + 1;
    while (stop < text.length && text.charAt(stop) !== ch) {
      stop += 1;
    }
    const runEnd = stop < text.length ? stop + 1 : text.length;
    while (nextCarrier < carrierEnds.length && (carrierEnds[nextCarrier] ?? 0) < commandStart) {
      nextCarrier += 1;
    }
    const carried = nextCarrier < carrierEnds.length && (carrierEnds[nextCarrier] ?? 0) <= index;
    masked += carried ? text.slice(index, runEnd) : " ".repeat(runEnd - index);
    index = runEnd;
  }
  return masked;
}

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
  const text = maskDataQuotes(normalizedText);
  if (!RAW_CD_MENTION_PATTERN.test(text)) {
    return false;
  }
  for (const match of text.matchAll(RAW_SQLITE3_COMMAND_PATTERN)) {
    if (namesRelativeDatabaseOperand(match[1] ?? "")) {
      return true;
    }
  }
  return false;
}
