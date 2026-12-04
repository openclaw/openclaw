import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
// Command risk detection follows nested carriers, shell wrappers, and inline
// interpreter eval paths used by approval policy and command explanations.
import { splitShellArgs } from "../../utils/shell-argv.js";
import {
  isEnvAssignmentToken,
  parseEnvInvocationPrelude,
  resolveCarrierCommandArgv,
  SOURCE_EXECUTABLES,
} from "../command-carriers.js";
import { unwrapKnownDispatchWrapperInvocation } from "../dispatch-wrapper-resolution.js";
import type { ExecCommandSegment } from "../exec-approvals-analysis.js";
import { normalizeExecutableToken } from "../exec-wrapper-resolution.js";
import { parseInlineOptionToken } from "../inline-option-token.js";
import {
  isDirectShellPositionalCarrierCommand,
  POSIX_INLINE_COMMAND_FLAGS,
  resolveInlineCommandMatch,
} from "../shell-inline-command.js";
import {
  extractShellWrapperInlineCommand,
  isShellWrapperExecutable,
  POSIX_PARSEABLE_SHELL_WRAPPERS,
} from "../shell-wrapper-resolution.js";
import { detectInterpreterInlineEvalArgv, type InterpreterInlineEvalHit } from "./inline-eval.js";

type CommandCarrierHit = {
  command: string;
  flag?: string;
};

type CarriedShellBuiltinHit = { kind: "eval" } | { kind: "source"; command: string };

// Recurse through env, carriers, and shell wrappers while guarding argv cycles.
function commandArgvKey(argv: readonly string[]): string {
  return argv.join("\0");
}

// Wrappers whose payload the guard's command candidates must see through. The
// dispatch-wrapper owner (dispatch-wrapper-resolution.ts) tables the wrappers exec
// approval resolves; it marks `ionice`, `setsid`, and combined `stdbuf -oL` blocked and
// does not model the command behind `xargs`, `eval`, or the host `heavy-*` runners.
// Widening that owner would change approval policy, so the guard-scoped grammar lives
// here. A wrapper option the grammar does not model stays unresolved, never guessed.
const MAX_WRAPPER_PAYLOAD_DEPTH = 32;

type WrapperPayloadGrammar = {
  flagOptions?: ReadonlySet<string>;
  optionsWithValue?: ReadonlySet<string>;
  optionalInlineValueOptions?: ReadonlySet<string>;
  nonExecutingOptions?: ReadonlySet<string>;
};

const IONICE_TARGET_OPTIONS = new Set(["-P", "-p", "-u", "--pgid", "--pid", "--uid"]);

const WRAPPER_PAYLOAD_GRAMMARS = new Map<string, WrapperPayloadGrammar>([
  [
    "ionice",
    {
      flagOptions: new Set(["-V", "-h", "-t", "--help", "--ignore", "--version"]),
      optionsWithValue: new Set(["-c", "-n", "--class", "--classdata", ...IONICE_TARGET_OPTIONS]),
      // -p/-P/-u act on a running process instead of starting a command.
      nonExecutingOptions: IONICE_TARGET_OPTIONS,
    },
  ],
  [
    "setsid",
    {
      flagOptions: new Set(["-c", "-f", "-w", "--ctty", "--fork", "--wait"]),
      nonExecutingOptions: new Set(["-V", "-h", "--help", "--version"]),
    },
  ],
  [
    // The dispatch owner resolves the separated `stdbuf -o L` form but not `-oL`.
    "stdbuf",
    {
      optionsWithValue: new Set(["-e", "-i", "-o", "--error", "--input", "--output"]),
    },
  ],
  [
    "xargs",
    {
      flagOptions: new Set([
        "-0",
        "-l",
        "-o",
        "-p",
        "-r",
        "-t",
        "-x",
        "--exit",
        "--interactive",
        "--no-run-if-empty",
        "--null",
        "--open-tty",
        "--verbose",
      ]),
      optionsWithValue: new Set([
        "-E",
        "-I",
        "-L",
        "-P",
        "-a",
        "-d",
        "-n",
        "-s",
        "--arg-file",
        "--delimiter",
        "--eof",
        "--max-args",
        "--max-chars",
        "--max-lines",
        "--max-procs",
        "--process-slot-var",
        "--replace",
      ]),
      // Legacy -i/-e bind an optional value attached to the same token (`-i{}`).
      optionalInlineValueOptions: new Set(["-e", "-i"]),
    },
  ],
  // The host heavy-* runners publish no option grammar; only the plain
  // `heavy-run <command>` form resolves, and an option-bearing form stays unresolved.
  ["heavy-nice", {}],
  ["heavy-run", {}],
]);

function scanWrapperPayloadCommandArgv(
  argv: string[],
  grammar: WrapperPayloadGrammar,
): string[] | null {
  let index = 1;
  while (index < argv.length) {
    const token = argv[index]?.trim() ?? "";
    if (!token) {
      return null;
    }
    if (token === "--") {
      index += 1;
      break;
    }
    if (token === "-" || !token.startsWith("-")) {
      break;
    }
    if (token.startsWith("--")) {
      const { name } = parseInlineOptionToken(token);
      if (grammar.nonExecutingOptions?.has(name)) {
        return null;
      }
      if (grammar.flagOptions?.has(name)) {
        index += 1;
        continue;
      }
      if (grammar.optionsWithValue?.has(name)) {
        index += token.includes("=") ? 1 : 2;
        continue;
      }
      return null;
    }
    let cursor = 1;
    let step = 1;
    while (cursor < token.length) {
      const name = `-${token[cursor] ?? ""}`;
      if (grammar.nonExecutingOptions?.has(name)) {
        return null;
      }
      if (grammar.flagOptions?.has(name)) {
        cursor += 1;
        continue;
      }
      if (grammar.optionalInlineValueOptions?.has(name)) {
        cursor = token.length;
        continue;
      }
      if (grammar.optionsWithValue?.has(name)) {
        if (cursor < token.length - 1) {
          cursor = token.length;
          continue;
        }
        step = 2;
        cursor += 1;
        continue;
      }
      return null;
    }
    index += step;
  }
  return index < argv.length ? argv.slice(index) : null;
}

/** The command argv behind one transparent wrapper level, or null while it stays hidden. */
function resolveWrapperPayloadCommandArgv(argv: string[]): string[] | null {
  const unwrapped = unwrapKnownDispatchWrapperInvocation(argv);
  if (unwrapped.kind === "unwrapped") {
    return unwrapped.argv.length > 0 ? unwrapped.argv : null;
  }
  const grammar = WRAPPER_PAYLOAD_GRAMMARS.get(normalizeExecutableToken(argv[0] ?? ""));
  return grammar ? scanWrapperPayloadCommandArgv(argv, grammar) : null;
}

/**
 * The command argv one transparent guard wrapper hides (`time cd …`, `nice -n 5 cd …`,
 * `ionice -c2 -n7 cd …`). The guard reads a `cd` behind such a wrapper as an opaque change
 * of the working directory instead of an inferred one, so it needs the same unwrapping the
 * candidate walk uses.
 */
export function resolveGuardedWrapperPayloadArgv(argv: string[]): string[] | null {
  return resolveWrapperPayloadCommandArgv(argv);
}

const FLOCK_SHORT_VALUE_OPTIONS = new Set(["E", "w"]);
const FLOCK_LONG_VALUE_OPTIONS = new Set(["--conflict-exit-code", "--timeout", "--wait"]);

// Shell syntax that makes a carried string a whole command line instead of an argv the
// guard can split. `$` alone is not syntax: `$VAR` is a plain token for the wrapper.
const SHELL_SYNTAX_PAYLOAD_PATTERN = /[;&|<>()`\n]/u;

/**
 * The shell string a carrier holds instead of an argv. `eval` runs its whole argument
 * string; `flock -c/--command` runs the string it is given. Both need line analysis
 * (the payload may be a chain), never a flat argv split.
 */
function resolveShellStringCarrierPayload(argv: string[]): string | null {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  if (executable === "eval") {
    const payload = argv.slice(1).join(" ").trim();
    return payload.length > 0 ? payload : null;
  }
  if (executable !== "flock") {
    return null;
  }
  // `flock` takes its options before, between, and after the lock target, so the whole
  // argv is scanned for the `-c`/`--command` string instead of stopping at the target.
  let sawLockTarget = false;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]?.trim() ?? "";
    if (!token || token === "-") {
      continue;
    }
    if (token === "--") {
      return null;
    }
    if (token === "-c" || token === "--command") {
      return argv[index + 1]?.trim() || null;
    }
    if (token.startsWith("--command=")) {
      return token.slice("--command=".length).trim() || null;
    }
    if (token.startsWith("-c") && !token.startsWith("--") && token.length > 2) {
      return token.slice(2).trim() || null;
    }
    if (token.startsWith("--")) {
      const name = token.split("=", 1)[0] ?? token;
      if (FLOCK_LONG_VALUE_OPTIONS.has(name) && !token.includes("=")) {
        index += 1;
      }
      continue;
    }
    if (token.startsWith("-")) {
      const cluster = token.slice(1);
      for (let cursor = 0; cursor < cluster.length; cursor += 1) {
        if (!FLOCK_SHORT_VALUE_OPTIONS.has(cluster[cursor] ?? "")) {
          continue;
        }
        if (cursor === cluster.length - 1) {
          index += 1;
        }
        break;
      }
      continue;
    }
    // The first bare token is the lock target. A second bare token is the command-run
    // form (`flock <file> <command> …`), never a `-c` string carrier, so stop there.
    if (sawLockTarget) {
      return null;
    }
    sawLockTarget = true;
  }
  return null;
}

/**
 * Payload argvs behind carriers and shell wrappers. This is the shape approval policy
 * binds its opaque-interpreter fact to, so it keeps the wrapper-free semantics the
 * policy has always seen. The guard-scoped wrappers (`nice`, `eval`, `flock -c`, ...)
 * live in `buildGuardedPayloadCandidates` instead, so this set never drifts with them.
 *
 * The walk carries its own depth like the guard walk: a chain deeper than
 * `MAX_PAYLOAD_ARGV_DEPTH` reports `incomplete` instead of recursing until the JS stack
 * overflows, so the same command is judged the same on every host. `incomplete` is never
 * read as a complete candidate set.
 */
export type CommandPayloadArgvCandidates = {
  candidates: string[][];
  incomplete: boolean;
};

const MAX_PAYLOAD_ARGV_DEPTH = 512;

export function buildCommandPayloadArgvCandidates(
  argv: string[],
  seenArgv = new Set<string>(),
  depth = 0,
  maxDepth = MAX_PAYLOAD_ARGV_DEPTH,
): CommandPayloadArgvCandidates {
  const key = commandArgvKey(argv);
  if (seenArgv.has(key)) {
    return { candidates: argv.length > 0 ? [argv] : [], incomplete: false };
  }
  seenArgv.add(key);
  let incomplete = false;
  const descend = (inner: string[]): string[][] => {
    if (depth >= maxDepth) {
      incomplete = true;
      return [];
    }
    const nested = buildCommandPayloadArgvCandidates(inner, seenArgv, depth + 1, maxDepth);
    incomplete = incomplete || nested.incomplete;
    return nested.candidates;
  };
  const assignmentStrippedArgv = stripLeadingEnvAssignments(argv);
  const carriedArgv = resolveCarrierCommandArgv(assignmentStrippedArgv);
  const executableArgv = carriedArgv ?? assignmentStrippedArgv;
  const carriedCandidates = carriedArgv ? descend(carriedArgv) : [];
  const shellWrapperPayload = extractShellWrapperInlineCommand(executableArgv);
  let shellWrapperCandidates: string[][] = [];
  if (shellWrapperPayload) {
    const innerArgv = splitShellArgs(shellWrapperPayload);
    shellWrapperCandidates = innerArgv ? descend(innerArgv) : [[shellWrapperPayload]];
  }
  const seenCandidates = new Set<string>();
  const candidates = [
    ...(executableArgv.length > 0 ? [executableArgv] : []),
    ...carriedCandidates,
    ...shellWrapperCandidates,
  ].filter((candidate) => {
    if (candidate.length === 0) {
      return false;
    }
    const candidateKey = commandArgvKey(candidate);
    if (seenCandidates.has(candidateKey)) {
      return false;
    }
    seenCandidates.add(candidateKey);
    return true;
  });
  return { candidates, incomplete };
}

/** Guard-scoped payload walk: candidates plus the shell lines it must analyze recursively. */
export type GuardedPayloadCandidates = {
  candidates: string[][];
  shellLines: string[];
  incomplete: boolean;
};

/**
 * The guard's own payload walk. Beyond the carrier/shell-wrapper set it sees through the
 * transparent wrappers the guard-scoped grammar tables, and it treats an `eval`/`flock -c`
 * shell string as a line (returned in `shellLines` for `explainShellCommand`) rather than
 * flattening it with `splitShellArgs`. Reaching `MAX_WRAPPER_PAYLOAD_DEPTH` is reported as
 * `incomplete`, never as a complete candidate set.
 */
export function buildGuardedPayloadCandidates(
  argv: string[],
  seenArgv = new Set<string>(),
  depth = 0,
  maxDepth = MAX_WRAPPER_PAYLOAD_DEPTH,
): GuardedPayloadCandidates {
  const key = commandArgvKey(argv);
  if (seenArgv.has(key)) {
    return { candidates: argv.length > 0 ? [argv] : [], shellLines: [], incomplete: false };
  }
  seenArgv.add(key);
  const candidates: string[][] = [];
  const shellLines: string[] = [];
  const seenCandidates = new Set<string>();
  let incomplete = false;
  const addCandidate = (candidate: string[]): void => {
    if (candidate.length === 0) {
      return;
    }
    const candidateKey = commandArgvKey(candidate);
    if (seenCandidates.has(candidateKey)) {
      return;
    }
    seenCandidates.add(candidateKey);
    candidates.push(candidate);
  };
  const merge = (nested: GuardedPayloadCandidates): void => {
    for (const candidate of nested.candidates) {
      addCandidate(candidate);
    }
    for (const line of nested.shellLines) {
      shellLines.push(line);
    }
    incomplete = incomplete || nested.incomplete;
  };
  const descend = (inner: string[]): void => {
    if (depth >= maxDepth) {
      incomplete = true;
      return;
    }
    merge(buildGuardedPayloadCandidates(inner, seenArgv, depth + 1, maxDepth));
  };

  const assignmentStrippedArgv = stripLeadingEnvAssignments(argv);
  const carriedArgv = resolveCarrierCommandArgv(assignmentStrippedArgv);
  const executableArgv = carriedArgv ?? assignmentStrippedArgv;
  addCandidate(executableArgv);
  if (carriedArgv) {
    descend(carriedArgv);
  }
  const wrapperPayloadArgv = resolveWrapperPayloadCommandArgv(executableArgv);
  if (wrapperPayloadArgv) {
    descend(wrapperPayloadArgv);
  }
  const shellStringPayload = resolveShellStringCarrierPayload(executableArgv);
  if (shellStringPayload !== null) {
    if (SHELL_SYNTAX_PAYLOAD_PATTERN.test(shellStringPayload)) {
      shellLines.push(shellStringPayload);
    } else {
      const innerArgv = splitShellArgs(shellStringPayload);
      if (innerArgv === null) {
        // Broken quoting hides the payload; nothing can be ruled out.
        incomplete = true;
      } else if (innerArgv.length > 0) {
        descend(innerArgv);
      }
      // A blank or comment-only payload splits to no words: it runs nothing, so the walk
      // is complete. Such a payload must not feed the raw fail-closed rule.
    }
  }
  const shellWrapperPayload = extractShellWrapperInlineCommand(executableArgv);
  if (shellWrapperPayload) {
    const innerArgv = splitShellArgs(shellWrapperPayload);
    if (innerArgv) {
      descend(innerArgv);
    } else {
      addCandidate([shellWrapperPayload]);
    }
  }
  return { candidates, shellLines, incomplete };
}

function stripLeadingEnvAssignments(argv: string[]): string[] {
  let index = 0;
  while (index < argv.length && isEnvAssignmentToken(argv[index] ?? "")) {
    index += 1;
  }
  return index > 0 ? argv.slice(index) : argv;
}

type ShellPositionalCarrierPlan = { kind: "all" } | { kind: "indexes"; indexes: number[] };

function normalizeShellPositionalToken(
  token: string,
): { kind: "all" | "star" | "zero" } | { kind: "index"; index: number } | null {
  const unquoted =
    token.length >= 2 && token.startsWith('"') && token.endsWith('"') ? token.slice(1, -1) : token;
  const match = unquoted.match(/^\$(?:([0-9@*])|\{([0-9@*])\})$/u);
  const value = match?.[1] ?? match?.[2];
  if (value === undefined) {
    return null;
  }
  if (value === "@") {
    return { kind: "all" };
  }
  if (value === "*") {
    return { kind: "star" };
  }
  if (value === "0") {
    return { kind: "zero" };
  }
  const index = parseStrictPositiveInteger(value);
  return index === undefined ? null : { kind: "index", index };
}

function resolveShellPositionalCarrierPlan(command: string): ShellPositionalCarrierPlan | null {
  const trimmed = command.trim();
  if (!isDirectShellPositionalCarrierCommand(trimmed)) {
    return null;
  }

  const tokens = trimmed.match(/"[^"]*"|\S+/gu) ?? [];
  let index = 0;
  if (tokens[index] === "exec") {
    index += 1;
    if (tokens[index] === "--") {
      index += 1;
    }
  }
  const zero = normalizeShellPositionalToken(tokens[index] ?? "");
  if (zero?.kind !== "zero") {
    return null;
  }
  index += 1;

  const indexes = [0];
  for (; index < tokens.length; index += 1) {
    const positional = normalizeShellPositionalToken(tokens[index] ?? "");
    if (positional === null || positional.kind === "zero" || positional.kind === "star") {
      return null;
    }
    if (positional.kind === "all") {
      return { kind: "all" };
    }
    if (positional.kind === "index") {
      indexes.push(positional.index);
    }
  }
  return { kind: "indexes", indexes };
}

function detectShellPositionalCarrierInlineEvalArgvInternal(
  argv: string[],
  seenArgv: Set<string>,
): InterpreterInlineEvalHit | null {
  const executableArgv = stripLeadingEnvAssignments(argv);
  const executable = normalizeExecutableToken(executableArgv[0] ?? "");
  if (!isShellWrapperExecutable(executable)) {
    return null;
  }
  if (!POSIX_PARSEABLE_SHELL_WRAPPERS.has(executable)) {
    return null;
  }
  const key = commandArgvKey(executableArgv);
  if (seenArgv.has(key)) {
    return null;
  }
  seenArgv.add(key);

  const inlineMatch = resolveInlineCommandMatch(executableArgv, POSIX_INLINE_COMMAND_FLAGS, {
    allowCombinedC: true,
  });
  if (inlineMatch.valueTokenIndex === null || !inlineMatch.command) {
    return null;
  }
  const carrierPlan = resolveShellPositionalCarrierPlan(inlineMatch.command);
  if (!carrierPlan) {
    return null;
  }

  const positionalArgv = executableArgv.slice(inlineMatch.valueTokenIndex + 1);
  const carriedArgv = (
    carrierPlan.kind === "all"
      ? positionalArgv
      : carrierPlan.indexes.map((index) => positionalArgv[index] ?? "")
  )
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (carriedArgv.length === 0) {
    return null;
  }

  return detectInlineEvalArgvInternal(carriedArgv, seenArgv);
}

function detectCarrierInlineEvalArgvInternal(
  argv: string[],
  seenArgv: Set<string>,
): InterpreterInlineEvalHit | null {
  const executableArgv = stripLeadingEnvAssignments(argv);
  const key = commandArgvKey(executableArgv);
  if (seenArgv.has(key)) {
    return null;
  }
  seenArgv.add(key);

  const dispatchUnwrap = unwrapKnownDispatchWrapperInvocation(executableArgv);
  if (dispatchUnwrap.kind === "unwrapped") {
    return detectInlineEvalArgvInternal(dispatchUnwrap.argv, seenArgv);
  }

  const carriedArgv = resolveCarrierCommandArgv(executableArgv);
  if (!carriedArgv) {
    return null;
  }
  return detectInlineEvalArgvInternal(carriedArgv, seenArgv);
}

export function detectCarrierInlineEvalArgv(argv: string[]): InterpreterInlineEvalHit | null {
  return detectCarrierInlineEvalArgvInternal(argv, new Set());
}

function detectInlineEvalArgvInternal(
  argv: string[] | undefined | null,
  seenArgv: Set<string>,
): InterpreterInlineEvalHit | null {
  if (!Array.isArray(argv)) {
    return null;
  }
  // Try direct interpreters first, then shell positional trampoline patterns,
  // then transparent carriers such as sudo/env/exec.
  return (
    detectInterpreterInlineEvalArgv(argv) ??
    detectShellPositionalCarrierInlineEvalArgvInternal(argv, seenArgv) ??
    detectCarrierInlineEvalArgvInternal(argv, seenArgv)
  );
}

export function detectInlineEvalArgv(
  argv: string[] | undefined | null,
): InterpreterInlineEvalHit | null {
  return detectInlineEvalArgvInternal(argv, new Set());
}

export function detectInlineEvalInSegments(
  segments: readonly ExecCommandSegment[],
): InterpreterInlineEvalHit | null {
  for (const segment of segments) {
    const effective = segment.resolution?.effectiveArgv ?? segment.argv;
    const hit = detectInlineEvalArgv(effective) ?? detectInlineEvalArgv(segment.argv);
    if (hit) {
      return hit;
    }
  }
  return null;
}

/** What the command text shows about the programs that a script interpreter runs. */
export type ExecProgramVisibility = { opaque: boolean };

const PYTHON_EXECUTABLE = /^(?:python|pypy)(?:\d+(?:\.\d+)*)?$/u;
const PYTHON_NON_PROGRAM_FLAGS = new Set(["-V", "--version", "-h", "--help"]);
const NODE_NON_PROGRAM_FLAGS = new Set(["-v", "--version", "-h", "--help", "-c", "--check"]);

// The program comes from a file or stdin, not from the argv (inline eval) or an installed module.
function runsProgramOutsideArgv(argv: string[]): boolean {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  const args = argv.slice(1);
  if (PYTHON_EXECUTABLE.test(executable)) {
    if (args.some((arg) => PYTHON_NON_PROGRAM_FLAGS.has(arg) || arg.startsWith("-m"))) {
      return false;
    }
  } else if (executable !== "node" || args.some((arg) => NODE_NON_PROGRAM_FLAGS.has(arg))) {
    return false;
  }
  return detectInterpreterInlineEvalArgv(argv) === null;
}

/**
 * A Python or Node program from a file or stdin is opaque when a shell chain, pipeline or
 * wrapper starts it: the command text does not identify the program that runs. Approval
 * policy treats an opaque command as an allowlist miss. This is a fact, never a refusal.
 */
export function detectOpaqueInterpreterProgram(
  command: string,
  segments: readonly ExecCommandSegment[],
): ExecProgramVisibility {
  const opaque = segments.some((segment) => {
    const walk = buildCommandPayloadArgvCandidates(segment.argv);
    if (walk.incomplete) {
      // The walk reached its depth limit, so a hidden payload cannot be ruled out: the
      // program is not identified. Same fail-closed direction as the walk that overflowed.
      return true;
    }
    const { candidates } = walk;
    if (!candidates.some(runsProgramOutsideArgv)) {
      return false;
    }
    return (
      segments.length > 1 ||
      segment.raw.trim() !== command.trim() ||
      candidates.some((argv) => isShellWrapperExecutable(normalizeExecutableToken(argv[0] ?? "")))
    );
  });
  return { opaque };
}

export function detectCommandCarrierArgv(argv: string[]): CommandCarrierHit[] {
  const executable = argv[0];
  if (!executable) {
    return [];
  }
  const normalizedExecutable = normalizeExecutableToken(executable);
  const hits: CommandCarrierHit[] = [];
  if (normalizedExecutable === "find") {
    const flag = argv.find((arg) => ["-exec", "-execdir", "-ok", "-okdir"].includes(arg));
    if (flag) {
      hits.push({ command: executable, flag });
    }
  }
  if (normalizedExecutable === "xargs") {
    hits.push({ command: normalizedExecutable });
  }
  const dispatchWrapper = unwrapKnownDispatchWrapperInvocation(argv);
  if (dispatchWrapper.kind === "blocked") {
    hits.push({ command: normalizedExecutable });
  }
  const splitStringFlag = detectEnvSplitStringFlag(argv);
  if (splitStringFlag) {
    hits.push({ command: normalizedExecutable, flag: splitStringFlag });
  }
  return hits;
}

function detectEnvSplitStringFlag(argv: string[]): string | null {
  if (normalizeExecutableToken(argv[0] ?? "") !== "env") {
    return null;
  }
  const parsed = parseEnvInvocationPrelude(argv);
  if (!parsed?.splitArgv) {
    return null;
  }
  for (const arg of argv.slice(1, parsed.commandIndex)) {
    const token = arg.trim();
    if (token === "-S" || token === "-s") {
      return token;
    }
    if (token === "--split-string") {
      return "--split-string";
    }
    if (token.startsWith("--split-string=") || (token.startsWith("-S") && token.length > 2)) {
      return token.startsWith("--") ? "--split-string" : "-S";
    }
    if (token.startsWith("-") && !token.startsWith("--")) {
      for (const option of token.slice(1)) {
        if (option === "S") {
          return "-S";
        }
        if (option === "s") {
          return "-s";
        }
      }
    }
  }
  return null;
}

export function detectShellWrapperThroughCarrierArgv(
  argv: string[],
  shellCommandFlag: (argv: string[], startIndex: number) => unknown,
): string | null {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  const carriedArgv = resolveCarrierCommandArgv(argv);
  if (!carriedArgv) {
    return null;
  }
  if (isShellWrapperExecutable(carriedArgv[0] ?? "") && shellCommandFlag(carriedArgv, 1)) {
    return executable;
  }
  return detectShellWrapperThroughCarrierArgv(carriedArgv, shellCommandFlag) ? executable : null;
}

export function detectCarriedShellBuiltinArgv(argv: string[]): CarriedShellBuiltinHit | null {
  const carriedArgv = resolveCarrierCommandArgv(argv);
  if (!carriedArgv) {
    return null;
  }
  const nestedCarrierHit = detectCarriedShellBuiltinArgv(carriedArgv);
  if (nestedCarrierHit) {
    return nestedCarrierHit;
  }
  const carriedCommand = carriedArgv[0];
  const normalizedCarriedCommand = carriedCommand
    ? normalizeExecutableToken(carriedCommand)
    : undefined;
  if (normalizedCarriedCommand === "eval") {
    return { kind: "eval" };
  }
  if (normalizedCarriedCommand && SOURCE_EXECUTABLES.has(normalizedCarriedCommand)) {
    return { kind: "source", command: normalizedCarriedCommand };
  }
  return null;
}
