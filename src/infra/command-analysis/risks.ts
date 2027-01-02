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
import { resolveShellPositionalCarrier } from "../shell-inline-command.js";
import {
  extractShellWrapperInlineCommand,
  isShellWrapperExecutable,
  POSIX_PARSEABLE_SHELL_WRAPPERS,
} from "../shell-wrapper-resolution.js";
import {
  detectInterpreterInlineEvalArgv,
  type InterpreterInlineEvalHit,
  isInterpreterLikeAllowlistPattern,
} from "./inline-eval.js";

type CommandCarrierHit = {
  command: string;
  flag?: string;
};

type CarriedShellBuiltinHit = { kind: "eval" } | { kind: "source"; command: string };

function commandArgvKey(argv: readonly string[]): string {
  return argv.join("\0");
}

export function buildCommandPayloadArgvCandidates(
  argv: string[],
  seenArgv = new Set<string>(),
): string[][] {
  const key = commandArgvKey(argv);
  if (seenArgv.has(key)) {
    return argv.length > 0 ? [argv] : [];
  }
  seenArgv.add(key);
  const assignmentStrippedArgv = stripLeadingEnvAssignments(argv);
  const carriedArgv = resolveCarrierCommandArgv(assignmentStrippedArgv);
  const executableArgv = carriedArgv ?? assignmentStrippedArgv;
  const carriedCandidates = carriedArgv
    ? buildCommandPayloadArgvCandidates(carriedArgv, seenArgv)
    : [];
  const shellWrapperPayload = extractShellWrapperInlineCommand(executableArgv);
  const shellWrapperCandidates = shellWrapperPayload
    ? (() => {
        const innerArgv = splitShellArgs(shellWrapperPayload);
        return innerArgv
          ? buildCommandPayloadArgvCandidates(innerArgv, seenArgv)
          : [[shellWrapperPayload]];
      })()
    : [];
  const seenCandidates = new Set<string>();
  return [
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
}

function stripLeadingEnvAssignments(argv: string[]): string[] {
  let index = 0;
  while (index < argv.length && isEnvAssignmentToken(argv[index] ?? "")) {
    index += 1;
  }
  return index > 0 ? argv.slice(index) : argv;
}

function uncertainInterpreter(argv: string[], index: number): InterpreterInlineEvalHit | null {
  const executable = argv[0];
  if (
    !executable ||
    !isInterpreterLikeAllowlistPattern(executable) ||
    argv.slice(1, index).some((arg) => !arg.startsWith("-") || arg === "--")
  ) {
    return null;
  }
  return {
    executable,
    normalizedExecutable: normalizeExecutableToken(executable),
    flag: "<program>",
    argv,
  };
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

  const carrier = resolveShellPositionalCarrier(executableArgv);
  if (!carrier) {
    return null;
  }
  if (!carrier.args) {
    return {
      executable: executableArgv[0] ?? executable,
      normalizedExecutable: executable,
      flag: "<program>",
      argv: executableArgv,
    };
  }
  const child = [carrier.executable, ...carrier.args];
  const hit = detectInlineEvalArgvInternal(child, seenArgv);
  if (hit || carrier.firstExpansion === undefined) {
    return hit;
  }
  return uncertainInterpreter(child, carrier.firstExpansion);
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

export function segmentsForInspection(
  segments: readonly ExecCommandSegment[],
): readonly ExecCommandSegment[] {
  if (!segments.some((segment) => segment.inspection)) {
    return segments;
  }
  return segments.flatMap((segment) =>
    segment.inspection ? [segment, ...segment.inspection] : segment,
  );
}

export function detectInlineEvalInSegments(
  segments: readonly ExecCommandSegment[],
): InterpreterInlineEvalHit | null {
  for (const segment of segmentsForInspection(segments)) {
    const { resolution } = segment;
    const effective = resolution?.effectiveArgv ?? segment.argv;
    const receiver = resolution?.envCommand ?? resolution?.execution;
    const argv = resolution?.envCommand?.argv ?? effective;
    const selected = receiver?.resolvedRealPath;
    const hit =
      detectInlineEvalArgv(effective) ??
      detectInlineEvalArgv(segment.argv) ??
      segment.nestedInlineEval ??
      (selected && receiver.rawExecutable === argv[0] && selected !== argv[0]
        ? detectInterpreterInlineEvalArgv(argv.with(0, selected))
        : null) ??
      (segment.firstExpansion === undefined
        ? null
        : uncertainInterpreter(segment.argv, segment.firstExpansion));
    if (hit) {
      return hit;
    }
  }
  return null;
}

export type ExecProgramVisibility = { opaque: boolean };

const PYTHON_EXECUTABLE = /^(?:python|pypy)(?:\d+(?:\.\d+)*)?$/u;
const PYTHON_NON_PROGRAM_FLAGS = new Set(["-V", "--version", "-h", "--help"]);
const NODE_NON_PROGRAM_FLAGS = new Set(["-v", "--version", "-h", "--help", "-c", "--check"]);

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

export function detectOpaqueInterpreterProgram(
  command: string,
  segments: readonly ExecCommandSegment[],
): ExecProgramVisibility {
  const opaque = segmentsForInspection(segments).some((segment) => {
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
