import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { splitShellArgs } from "../utils/shell-argv.js";
import { isEnvAssignmentToken, SOURCE_EXECUTABLES } from "./command-carriers.js";
import { extractEnvAssignmentKeysFromDispatchWrappers } from "./dispatch-wrapper-resolution.js";
import type { ExecCommandSegment } from "./exec-command-analysis-types.js";
import { resolveExecutableRealPath } from "./exec-command-resolution.js";
import { resolveExecutablePathAsync, resolveExecFilePath } from "./executable-path.js";
import { parseInlineOptionToken } from "./inline-option-token.js";
import {
  advancePosixInlineOptionScan,
  createShellOptionScanner,
  shortOptionFlags,
  hasPosixLoginStartupBeforeInlineCommand,
  POSIX_INLINE_COMMAND_FLAGS,
  parseShellPositionalCarrier,
  resolveInlineCommandMatch,
  resolveShellPositionalTarget,
  resolvePosixInlineCommand,
} from "./shell-inline-command.js";
import {
  POSIX_SHELL_WRAPPERS,
  POSIX_SHELLS_WITH_PLUS_OPTIONS,
} from "./shell-wrapper-resolution.js";

export const SHELL_CODE_BUILTINS = new Set(["eval", "trap", "enable"]);
const POSIX_SHELL_CODE_LOADING_OPTIONS = new Set([
  "--init-file",
  "--rcfile",
  "--startup-file",
  "--startup-script",
]);

function normalizeOptionFlag(token: string): string {
  return normalizeLowercaseStringOrEmpty(parseInlineOptionToken(token).name);
}

function isPosixShellOptionToken(token: string, supportsPlusOptions: boolean): boolean {
  return token.startsWith("-") || (supportsPlusOptions && token.startsWith("+"));
}

function isPosixShellStdinOption(
  token: string,
  executable: string,
  enabledOption?: string,
): boolean {
  if (token === "--stdin" || enabledOption === "stdin" || enabledOption === "shinstdin") {
    return true;
  }
  return token.startsWith("-") && shortOptionFlags(token, executable).includes("s");
}

export type ShellFileOperand =
  | { argvIndex: number; filePath?: string; programFile?: string }
  | "unstable"
  | null;

export function isLookupPreservingAssignment(word: string): boolean {
  return isEnvAssignmentToken(word) && !word.startsWith("PATH=");
}

export function hasLiteralShellWords(
  segment: Pick<
    ExecCommandSegment,
    "raw" | "argv" | "sourceArgv" | "shellWrapper" | "firstExpansion"
  >,
  shell?: { argv: string[]; executable: string },
): boolean {
  if (segment.shellWrapper && !hasLiteralShellWords(segment.shellWrapper)) {
    return false;
  }
  const source = segment.sourceArgv;
  const homeIndex =
    source?.findIndex(
      (word, i) => i > 0 && word.startsWith("~/") && path.isAbsolute(segment.argv[i] ?? ""),
    ) ?? -1;
  let firstGlob = Number.POSITIVE_INFINITY;
  let unverifiedHome = false;
  const words = splitShellArgs(segment.raw, {
    rejectShellSyntax: true,
    allowLiteralTilde: true,
    allowLiteralDollar: true,
    onUnquotedTilde: (index) => {
      const literalTail =
        homeIndex >= 0 &&
        index > homeIndex &&
        segment.firstExpansion === undefined &&
        source?.[index] === segment.argv[index] &&
        !source?.[index]?.startsWith("~");
      unverifiedHome ||= index !== homeIndex && !literalTail;
    },
    onUnquotedGlob: (index) => {
      firstGlob = Math.min(firstGlob, index);
    },
  });
  if (!words || unverifiedHome || words.length < segment.argv.length) {
    return false;
  }
  const offset = words.length - segment.argv.length;
  if (offset) {
    const prefix = words.slice(0, offset);
    if (
      !shell ||
      !prefix.every(isLookupPreservingAssignment) ||
      hasPosixShellStartupEnvironment({ argv: prefix, executable: shell.executable })
    ) {
      return false;
    }
  }
  const operand = shell && resolvePosixShellOperand(shell.argv, shell.executable);
  if (
    shell &&
    operand &&
    !operand.inline &&
    !shell.argv[operand.index]?.includes("/") &&
    shell.argv[operand.index] !== shell.argv[operand.index]?.trim()
  ) {
    return false;
  }
  const count =
    shell && operand
      ? segment.argv.length - shell.argv.length + operand.index + 1
      : segment.argv.length;
  return (
    firstGlob >= offset + count &&
    segment.argv.every(
      (word, index) =>
        index >= count || (index === homeIndex ? source?.[index] : word) === words[offset + index],
    )
  );
}

export async function isAmbiguousShellScriptPath(token: string, cwd?: string): Promise<boolean> {
  if (token !== token.trim()) {
    return true;
  }
  const parts = token.split("/");
  const parent = parts.lastIndexOf("..");
  if (
    parent <= 0 ||
    !parts.slice(0, parent).some((part) => part && part !== "." && part !== "..")
  ) {
    return false;
  }
  const raw = path.isAbsolute(token) ? token : `${cwd ?? process.cwd()}/${token}`;
  const physical = await resolveExecutableRealPath(raw);
  return !physical || physical !== (await resolveExecutableRealPath(path.resolve(raw)));
}

export function resolvePosixShellScriptPath(file: string, cwd?: string): string | undefined {
  if (process.platform === "win32" && file.startsWith("/")) {
    return undefined;
  }
  return resolveExecFilePath(file, cwd);
}

export function resolvePositionalShellProgram(
  argv: string[],
  executable: string,
  inline = resolvePosixInlineCommand(argv),
  carrier = inline.command ? parseShellPositionalCarrier(inline.command, executable) : null,
) {
  const selection = resolveShellPositionalTarget(argv, inline, carrier);
  if (!selection || selection === "unstable") {
    return selection;
  }
  const program = argv[selection.argvIndex] ?? "";
  const zsh = executable === "zsh";
  const forcedExternal =
    (carrier?.execOptions || carrier?.execTerminator) &&
    (!zsh || carrier.commandPrefix !== Boolean(inline.posixBuiltins));
  if (
    !forcedExternal &&
    ((zsh && program === "emulate") ||
      SOURCE_EXECUTABLES.has(program) ||
      SHELL_CODE_BUILTINS.has(program))
  ) {
    return "unstable";
  }
  return selection;
}

export async function resolvePosixShellFileBinding(
  argv: string[],
  executable: string,
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): Promise<ShellFileOperand | { argvIndex: number; filePath: string; exactTail: boolean }> {
  const operand = resolvePosixShellOperand(argv, executable);
  if (!operand) {
    return null;
  }
  if (!operand.inline) {
    const file = argv[operand.index] ?? "";
    const filePath = resolvePosixShellScriptPath(file, cwd);
    if (!filePath) {
      return "unstable";
    }
    return !path.basename(file).startsWith("-")
      ? { argvIndex: operand.index, filePath }
      : { argvIndex: operand.index };
  }
  const selection = resolvePositionalShellProgram(argv, executable);
  if (!selection || selection === "unstable") {
    return selection;
  }
  const target = argv[selection.argvIndex] ?? "";
  const explicit =
    target.includes("/") || (process.platform === "win32" && /^[a-z]:\\/iu.test(target));
  if (process.platform === "win32" && !explicit) {
    return "unstable";
  }
  const filePath = explicit
    ? resolvePosixShellScriptPath(target, cwd)
    : await resolveExecutablePathAsync(target, { cwd, env, literalArgv: true, useCache: false });
  return filePath ? { ...selection, filePath } : "unstable";
}

export function resolvePosixShellScriptOperand(
  argv: string[],
  executable: string,
  rejectOption?: (token: string) => boolean,
): { index: number; terminator?: string } | null {
  const operand = resolvePosixShellOperand(argv, executable, rejectOption);
  return operand?.inline ? null : operand;
}

export function resolvePosixShellOperand(
  argv: string[],
  executable: string,
  rejectOption?: (token: string) => boolean,
): { index: number; inline?: boolean; terminator?: string } | null {
  const supportsPlusOptions = POSIX_SHELLS_WITH_PLUS_OPTIONS.has(executable);
  const { valueTokenIndex } = resolveInlineCommandMatch(argv, POSIX_INLINE_COMMAND_FLAGS, {
    allowCombinedC: true,
    isOptionToken: (token) => isPosixShellOptionToken(token, supportsPlusOptions),
    stopAtFirstNonOption: true,
  });
  if (valueTokenIndex !== null) {
    return { index: valueTokenIndex, inline: true };
  }
  const scan = createShellOptionScanner(argv, supportsPlusOptions);
  for (let i = 1; i < argv.length;) {
    const { token, terminator, enabledOption } = scan(i);
    if (!isPosixShellOptionToken(token, supportsPlusOptions)) {
      return { index: i };
    }
    if (isPosixShellStdinOption(token, executable, enabledOption) || rejectOption?.(token)) {
      return null;
    }
    const next = i + advancePosixInlineOptionScan(token, executable);
    if (terminator) {
      return next < argv.length ? { index: next, terminator: token } : null;
    }
    if (token === "-") {
      return null;
    }
    i = next;
  }
  return null;
}

export function hasPosixShellCodeLoadingOption(argv: string[], executable: string): boolean {
  if (!POSIX_SHELL_WRAPPERS.has(executable)) {
    return false;
  }
  const supportsPlusOptions = POSIX_SHELLS_WITH_PLUS_OPTIONS.has(executable);
  const scan = createShellOptionScanner(argv, supportsPlusOptions);
  for (let i = 1; i < argv.length; i += 1) {
    const { token, terminator, enabledOption } = scan(i);
    if (!isPosixShellOptionToken(token, supportsPlusOptions)) {
      return false;
    }
    if (POSIX_SHELL_CODE_LOADING_OPTIONS.has(normalizeOptionFlag(token))) {
      return true;
    }
    if (isPosixShellStdinOption(token, executable, enabledOption)) {
      return true;
    }
    if (
      enabledOption === "interactive" ||
      token === "--interactive" ||
      token === "-i" ||
      (token.startsWith("-") && shortOptionFlags(token, executable).includes("i"))
    ) {
      return true;
    }
    if (terminator) {
      if (
        executable === "zsh" &&
        hasPosixLoginStartupBeforeInlineCommand(argv, POSIX_INLINE_COMMAND_FLAGS)
      ) {
        const script = resolvePosixShellScriptOperand(argv, executable);
        return script !== null && !path.isAbsolute(argv[script.index] ?? "");
      }
      return false;
    }
    i += advancePosixInlineOptionScan(token, executable) - 1;
  }
  return false;
}

export function hasPosixShellStartupEnvironment(params: {
  argv: string[];
  executable: string;
  env?: NodeJS.ProcessEnv;
  parsedPayload?: boolean;
}): boolean {
  if (!POSIX_SHELL_WRAPPERS.has(params.executable)) {
    return false;
  }
  if (params.env?.BASH_ENV?.trim() || params.env?.ENV?.trim()) {
    return true;
  }
  return (
    (!params.parsedPayload &&
      params.argv.some((token) => /^(?:BASH_ENV|ENV)=/u.test(token.trim()))) ||
    extractEnvAssignmentKeysFromDispatchWrappers(params.argv).some(
      (key) => key === "BASH_ENV" || key === "ENV",
    )
  );
}
