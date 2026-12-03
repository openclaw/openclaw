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

/** Shell payloads that `eval` carries as a string, split back into argv. */
function resolveEvalPayloadArgvs(argv: string[]): string[][] {
  if (normalizeExecutableToken(argv[0] ?? "") !== "eval") {
    return [];
  }
  const payload = argv.slice(1).join(" ").trim();
  if (!payload) {
    return [];
  }
  const split = splitShellArgs(payload);
  if (split && split.length > 0) {
    return [split];
  }
  // Unbalanced quoting still names the payload's command tokens; keep the
  // fail-closed direction instead of dropping the payload.
  const fallback = payload.split(/\s+/u).filter((token) => token.length > 0);
  return fallback.length > 0 ? [fallback] : [];
}

export function buildCommandPayloadArgvCandidates(
  argv: string[],
  seenArgv = new Set<string>(),
  depth = 0,
): string[][] {
  const key = commandArgvKey(argv);
  if (seenArgv.has(key)) {
    return argv.length > 0 ? [argv] : [];
  }
  seenArgv.add(key);
  const nested = (inner: string[]): string[][] =>
    depth >= MAX_WRAPPER_PAYLOAD_DEPTH
      ? [inner]
      : buildCommandPayloadArgvCandidates(inner, seenArgv, depth + 1);
  const assignmentStrippedArgv = stripLeadingEnvAssignments(argv);
  const carriedArgv = resolveCarrierCommandArgv(assignmentStrippedArgv);
  const executableArgv = carriedArgv ?? assignmentStrippedArgv;
  const carriedCandidates = carriedArgv ? nested(carriedArgv) : [];
  const wrapperPayloadArgv = resolveWrapperPayloadCommandArgv(executableArgv);
  const wrapperPayloadCandidates = wrapperPayloadArgv ? nested(wrapperPayloadArgv) : [];
  const evalCandidates = resolveEvalPayloadArgvs(executableArgv).flatMap(nested);
  const shellWrapperPayload = extractShellWrapperInlineCommand(executableArgv);
  const shellWrapperCandidates = shellWrapperPayload
    ? (() => {
        const innerArgv = splitShellArgs(shellWrapperPayload);
        return innerArgv ? nested(innerArgv) : [[shellWrapperPayload]];
      })()
    : [];
  const seenCandidates = new Set<string>();
  return [
    ...(executableArgv.length > 0 ? [executableArgv] : []),
    ...carriedCandidates,
    ...wrapperPayloadCandidates,
    ...evalCandidates,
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
    const candidates = buildCommandPayloadArgvCandidates(segment.argv);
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
