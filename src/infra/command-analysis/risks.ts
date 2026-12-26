import { splitShellArgs } from "../../utils/shell-argv.js";
import {
  inspectEnvInvocation,
  isEnvAssignmentToken,
  parseEnvInvocationPrelude,
  resolveCarrierCommandArgv,
  SOURCE_EXECUTABLES,
} from "../command-carriers.js";
import {
  MAX_COMMAND_EXPLANATION_NODES,
  MAX_COMMAND_EXPLANATION_SOURCE_CHARS,
} from "../command-explainer/tree-sitter-runtime.js";
import {
  isDispatchWrapperExecutable,
  MAX_DISPATCH_WRAPPER_DEPTH,
  unwrapKnownDispatchWrapperInvocation,
} from "../dispatch-wrapper-resolution.js";
import type { ExecCommandSegment } from "../exec-approvals-analysis.js";
import { normalizeExecutableToken } from "../exec-wrapper-resolution.js";
import {
  hasPositionalGlob,
  parseShellPositionalCarrier,
  resolvePosixInlineCommand,
} from "../shell-inline-command.js";
import {
  extractShellWrapperInlineCommand,
  isShellWrapperExecutable,
  POSIX_PARSEABLE_SHELL_WRAPPERS,
  unwrapShellCarrierForInspection,
} from "../shell-wrapper-resolution.js";
import { isNodeInterpreter, resolveNodeEntry } from "../system-run-mutable-file-options.js";
import { detectInterpreterInlineEvalArgv, type InterpreterInlineEvalHit } from "./inline-eval.js";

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

export function detectInlineEvalArgv(
  argv: string[] | undefined | null,
  inspectPayload = false,
): InterpreterInlineEvalHit | null {
  const result = inspectInlineEvalArgv(argv, inspectPayload).next();
  return result.done ? result.value : null;
}

function physicalShellAlias(argv: string[], real?: string) {
  return real &&
    POSIX_PARSEABLE_SHELL_WRAPPERS.has(normalizeExecutableToken(real)) &&
    !POSIX_PARSEABLE_SHELL_WRAPPERS.has(normalizeExecutableToken(argv[0] ?? ""))
    ? argv.with(0, real)
    : null;
}

const GNU_DISPATCHERS = new Set(["gchroot", "genv", "gnice", "gnohup", "gstdbuf", "gtimeout"]);

function gnuDispatcher(token: string) {
  const name = normalizeExecutableToken(token);
  return GNU_DISPATCHERS.has(name) ? name.slice(1) : undefined;
}

export function dispatchLauncherName(token: string) {
  return (
    gnuDispatcher(token) ??
    (isDispatchWrapperExecutable(token) ? normalizeExecutableToken(token) : undefined)
  );
}

export function isDispatchLauncher(token: string) {
  return dispatchLauncherName(token) !== undefined;
}

export function dispatchArgvForInspection(argv: string[]) {
  const launcher = gnuDispatcher(argv[0] ?? "");
  return launcher ? argv.with(0, launcher) : argv;
}

export function* inspectInlineEvalArgv(
  argv: string[] | undefined | null,
  inspectPayload = false,
  lookup?: { realPath?: string },
): Generator<string[], InterpreterInlineEvalHit | null, string | undefined> {
  if (!Array.isArray(argv)) {
    return null;
  }
  const realPath = lookup?.realPath;
  let words =
    realPath && (isDispatchLauncher(realPath) || isDispatchLauncher(argv[0] ?? ""))
      ? argv.with(0, realPath)
      : (physicalShellAlias(argv, realPath) ?? argv);
  let remainingChars = MAX_COMMAND_EXPLANATION_SOURCE_CHARS;
  let remainingWords = MAX_COMMAND_EXPLANATION_NODES;
  let shellDepth = 0;
  let launcher: "shell" | "external" | undefined =
    lookup && !realPath && isDispatchLauncher(argv[0] ?? "") ? "external" : undefined;
  let changedCwd = false;
  let changedPath = false;
  const uncertain = (flag: string): InterpreterInlineEvalHit => {
    const executable = words[0] ?? "";
    return {
      executable,
      normalizedExecutable: normalizeExecutableToken(executable),
      flag,
      argv: words,
    };
  };
  while (words.length > 0) {
    const token = words[0] ?? "";
    const builtin: boolean = launcher === "shell" && ["exec", "command", "builtin"].includes(token);
    if (lookup && launcher && !builtin && words.length > 1) {
      if ((changedCwd && !token.startsWith("/")) || (changedPath && !token.includes("/"))) {
        return uncertain("<command>");
      }
      const real = yield words;
      if (!real) {
        return uncertain("<command>");
      }
      words = words.with(0, real);
    }
    words = dispatchArgvForInspection(words);
    const hit = detectInterpreterInlineEvalArgv(words);
    if (hit) {
      return hit;
    }
    const normalizedExecutable = normalizeExecutableToken(words[0] ?? "");
    if (!POSIX_PARSEABLE_SHELL_WRAPPERS.has(normalizedExecutable)) {
      let carried: string[] | null;
      const env = lookup && normalizedExecutable === "env" && inspectEnvInvocation(words);
      if (env) {
        const { prelude, uncertainCwd } = env;
        if (!prelude) {
          return uncertainCwd ? uncertain("<command>") : null;
        }
        if (prelude.uncertainSplit) {
          return uncertain("-S");
        }
        launcher = "external";
        changedCwd ||= uncertainCwd;
        changedPath ||= prelude.uncertainPath || prelude.assignmentKeys.includes("PATH");
        carried = prelude.splitArgv ?? words.slice(prelude.commandIndex);
      } else {
        const wrapper = unwrapShellCarrierForInspection(words);
        if (
          lookup &&
          wrapper.kind === "blocked" &&
          isDispatchWrapperExecutable(normalizedExecutable)
        ) {
          return uncertain("<command>");
        }
        if (wrapper.kind === "unwrapped" && isDispatchWrapperExecutable(normalizedExecutable)) {
          launcher = "external";
        }
        carried = wrapper.kind === "unwrapped" ? wrapper.argv : resolveCarrierCommandArgv(words);
      }
      if (!carried) {
        return null;
      }
      remainingWords -= carried.length;
      if (remainingWords < 0) {
        return uncertain("<command>");
      }
      words = carried;
      if (launcher) {
        launcher = builtin && token !== "exec" ? "shell" : "external";
      }
      continue;
    }
    const inline = resolvePosixInlineCommand(words);
    if (inline.valueTokenIndex === null || !inline.command) {
      return null;
    }
    if (
      shellDepth >= MAX_DISPATCH_WRAPPER_DEPTH ||
      inline.command.length > MAX_COMMAND_EXPLANATION_SOURCE_CHARS
    ) {
      return uncertain("-c");
    }
    const carrier = parseShellPositionalCarrier(inline.command, normalizedExecutable);
    if (!carrier) {
      if (!inspectPayload && shellDepth === 0 && words === argv) {
        return null;
      }
      if (inline.changesQuoting && inline.command.includes("''")) {
        return uncertain("-c");
      }
      const assignments = new Set<number>();
      let expansion = false;
      const payload = splitShellArgs(inline.command, {
        rejectShellSyntax: true,
        onAssignment: (index) => {
          if (inline.keywordMode || index === assignments.size) {
            assignments.add(index);
          }
        },
        onUnquotedZshExpansion: (_, char, atWordStart) => {
          if (char === "=") {
            expansion ||=
              (atWordStart ? inline.zshEquals : inline.zshExpansion?.magicEqualSubst) === true;
          } else {
            expansion ||= inline.zshExpansion?.extendedGlob === true;
          }
        },
      });
      if (!payload || expansion || payload.length > remainingWords) {
        return uncertain("-c");
      }
      remainingWords -= payload.length;
      words = assignments.size ? payload.filter((_, index) => !assignments.has(index)) : payload;
      if (launcher) {
        launcher = "shell";
      }
      if (words.length !== payload.length) {
        changedPath ||= payload.some((word, i) => assignments.has(i) && /^PATH\+?=/u.test(word));
        const literal = detectInterpreterInlineEvalArgv(payload);
        if (literal) {
          return literal;
        }
      }
      shellDepth++;
      continue;
    }
    const { slots, execOptions } = carrier;
    launcher = carrier.execTerminator || carrier.commandPrefix ? "external" : "shell";
    if (slots.length > remainingWords) {
      return uncertain("-c");
    }
    const start = inline.valueTokenIndex + 1;
    const zsh = normalizedExecutable === "zsh";
    const uncertainSplit =
      zsh && words.slice(1, inline.valueTokenIndex).some((option) => !/^-[fc]+$/u.test(option));
    const current: string[] = execOptions && !carrier.commandPrefix ? ["exec"] : [];
    shellDepth++;
    for (const slot of slots) {
      const all = slot.position === "*" || slot.position === "@";
      const first = start + (all ? 1 : Number(slot.position));
      const end = all ? words.length : first + 1;
      const offset = current.length;
      for (let i = first; i < end; i++) {
        const word = words[i] ?? "";
        remainingChars -= word.length + 1;
        remainingWords -= 1;
        if (remainingChars < 0 || remainingWords < 0) {
          return uncertain("$" + slot.position);
        }
        if (
          !slot.quoted &&
          (hasPositionalGlob(word, inline) || (uncertainSplit && /[ \t\n]/u.test(word)))
        ) {
          return uncertain("$" + slot.position);
        }
        if (slot.quoted || (zsh && word)) {
          current.push(word);
          continue;
        }
        for (const [part] of word.matchAll(/[^ \t\n]+/gu)) {
          remainingWords -= 1;
          if (remainingWords < 0) {
            return uncertain("$" + slot.position);
          }
          current.push(part);
        }
      }
      if (slot.quoted && slot.position === "*") {
        current.push(current.splice(offset).join(" "));
      }
    }
    words = current;
  }
  return null;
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
    const effective = segment.resolution?.effectiveArgv ?? segment.argv;
    const alias = physicalShellAlias(effective, segment.resolution?.execution.resolvedRealPath);
    const hit =
      segment.nestedInlineEval ??
      detectInlineEvalArgv(effective, effective.length < segment.argv.length) ??
      (alias ? detectInlineEvalArgv(alias, true) : null) ??
      (effective === segment.argv ? null : detectInlineEvalArgv(segment.argv));
    if (hit) {
      return hit;
    }
  }
  return null;
}

export type ExecProgramVisibility = { opaque: boolean };

export const PYTHON_EXECUTABLE = /^(?:python|pypy)(?:\d+(?:\.\d+)*)?$/u;
const PYTHON_NON_PROGRAM_FLAGS = new Set(["-V", "--version", "-h", "--help"]);

function runsProgramOutsideArgv(argv: string[]): boolean {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  const args = argv.slice(1);
  if (PYTHON_EXECUTABLE.test(executable)) {
    if (args.some((arg) => PYTHON_NON_PROGRAM_FLAGS.has(arg) || arg.startsWith("-m"))) {
      return false;
    }
  } else if (isNodeInterpreter(executable)) {
    const entry = resolveNodeEntry(argv);
    return typeof entry === "string" ? entry !== "command-text" : !entry?.check;
  } else {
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
