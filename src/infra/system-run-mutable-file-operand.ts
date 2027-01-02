import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeNullableString,
} from "@openclaw/normalization-core/string-coerce";
import { isNodeRuntime, resolveRuntimeScriptPosition } from "../daemon/runtime-binary.js";
import { hasTopLevelShellControlOperator, splitShellArgs } from "../utils/shell-argv.js";
import {
  interpreterNameVariants,
  isLuaRuntime,
  PYTHON_EXECUTABLE,
  resolveJuliaInvocation,
  resolveOptionFilteredPositionalIndex,
  resolveProgramFile,
  resolvePythonInvocation,
} from "./command-analysis/inline-eval.js";
import { detectCarriedShellBuiltinArgv, detectInlineEvalArgv } from "./command-analysis/risks.js";
import {
  inspectEnvInvocation,
  isEnvAssignmentToken,
  SOURCE_EXECUTABLES,
} from "./command-carriers.js";
import { explainShellCommand } from "./command-explainer/extract.js";
import { MAX_DISPATCH_WRAPPER_DEPTH } from "./dispatch-wrapper-resolution.js";
import { hasBlockingRisk } from "./exec-authorization-risks.js";
import {
  isPosixScriptShell,
  resolveCommandResolutionFromArgv,
  resolveExternalLauncher,
  type ExecutableResolution,
} from "./exec-command-resolution.js";
import { isInterpreterLikeSafeBin } from "./exec-safe-bin-runtime-policy.js";
import {
  POSIX_PARSEABLE_SHELL_WRAPPERS,
  POSIX_SHELL_WRAPPERS,
  normalizeExecutableToken,
  unwrapKnownDispatchWrapperInvocation,
  unwrapKnownShellMultiplexerInvocation,
} from "./exec-wrapper-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import { parseInlineOptionToken } from "./inline-option-token.js";
import {
  normalizePackageManagerExecToken,
  PNPM_CASE_SENSITIVE_OPTIONS_WITH_VALUE,
  PNPM_DLX_OPTIONS_WITH_VALUE,
  PNPM_FLAG_OPTIONS,
  PNPM_OPTIONS_WITH_VALUE,
  resolveKnownPackageManagerExecInvocation,
  unwrapKnownPackageManagerExecInvocation,
} from "./package-manager-exec-wrapper.js";
import {
  resolvePowerShellInvocation,
  trimShellBoundaryWhitespace,
} from "./shell-inline-command.js";
import {
  BUN_OPTIONS_WITH_VALUE,
  BUN_SUBCOMMANDS,
  DENO_RUN_OPTIONS_WITH_VALUE,
  NODE_OPTIONS_WITH_FILE_VALUE,
} from "./system-run-mutable-file-options.js";
import {
  isLikelyScriptLikePath,
  looksLikeExplicitPathToken,
  looksLikePathToken,
  pathLooksMutableForShellPayload,
  resolvesToExistingFile,
} from "./system-run-mutable-file-policy.js";
import {
  hasPerlUnsafeApprovalFlag,
  resolveRuntimeFileOptions,
} from "./system-run-runtime-file-options.js";
import {
  hasPosixShellCodeLoadingOption,
  hasPosixShellStartupEnvironment,
  isAmbiguousShellScriptPath,
  isLookupPreservingAssignment,
  resolvePosixShellOperand,
  resolvePosixShellScriptOperand,
} from "./system-run-shell-file-operand.js";

const PACKAGE_MANAGER_EXECUTABLES = new Set(["corepack", "npm", "npx", "pnpm", "yarn"]);

const JSHELL_EXIT_OPTIONS = new Set(["--version", "--help", "--help-extra", "-?", "-h", "-X"]);
const JSHELL_VALUE_OPTIONS = new Set([
  "--class-path",
  "--module-path",
  "--add-modules",
  "--add-exports",
  "--startup",
  "--feedback",
  "--execution",
]);
const LUA_VALUE_OPTIONS = new Set(["-e", "-l"]);

const FIRST_ARGUMENT_INTERPRETERS = new Set(["irb", "perl", "php", "ruby"]);

const GENERIC_MUTABLE_SCRIPT_RUNNERS = new Set([
  "esno",
  "jiti",
  "ts-node",
  "ts-node-esm",
  "tsx",
  "vite-node",
]);

const OPAQUE_MUTABLE_SCRIPT_RUNNERS = new Set(["busybox", "toybox"]);
export const APPROVAL_UNBOUND_LAUNCHER_MESSAGE =
  "SYSTEM_RUN_DENIED: approval cannot verify the shell launcher or its environment. Retry the executable directly by absolute path with an explicit working directory. No approval request was created.";

function readTrimmedArgToken(argv: readonly string[], index: number): string {
  return normalizeNullableString(argv[index]) ?? "";
}

export function unwrapArgvForMutableOperand(argv: string[]): {
  argv: string[];
  baseIndex: number;
  splitTail: number;
  opaqueMultiplexerSeen: boolean;
  uncertainCwd: boolean;
  unboundLauncher: boolean;
  changedLookup: boolean;
  pythonInspect?: boolean;
  powerShell: ReturnType<typeof resolvePowerShellInvocation>;
  launchers: string[];
} {
  let current = argv;
  let baseIndex = 0;
  let splitTail = 0;
  let ambiguousSplit = false;
  let opaqueMultiplexerSeen = false;
  let uncertainCwd = false;
  let unboundLauncher = false;
  let unboundPosix = false;
  let unboundPowerShell = false;
  let changedLookup = false;
  let pythonInspect: boolean | undefined;
  let ambiguousUtility = false;
  const launchers: string[] = [];
  for (let depth = 0; ; depth++) {
    let next: string[] | null;
    if (normalizeExecutableToken(current[0] ?? "") === "env") {
      const invocation = inspectEnvInvocation(current);
      uncertainCwd ||= invocation.uncertainCwd;
      pythonInspect = invocation.pythonInspect ?? pythonInspect;
      const { prelude } = invocation;
      if (!prelude) {
        break;
      }
      if (prelude.splitArgv) {
        ambiguousSplit ||= !prelude.literalSplit || splitTail !== 0;
        splitTail = baseIndex + prelude.commandIndex;
      }
      next = prelude.splitArgv ?? current.slice(prelude.commandIndex);
      if (prelude.usesModifiers) {
        unboundLauncher ||= prelude.splitArgv !== undefined;
        const modifiers = current.slice(current[1] === "--" ? 2 : 1, prelude.commandIndex);
        unboundPosix ||=
          !modifiers.every(isLookupPreservingAssignment) ||
          (!isPosixScriptShell(next[0] ?? "") && !resolveExecWrapperTrustPlan(next).dispatchChain);
        changedLookup ||= Boolean(invocation.changesLookup);
      }
    } else {
      const dispatch = unwrapKnownDispatchWrapperInvocation(current);
      if (dispatch.kind === "blocked" && dispatch.ambiguousUtility) {
        ambiguousUtility = true;
        break;
      }
      const wrapper =
        dispatch.kind === "unwrapped" ? dispatch : unwrapKnownShellMultiplexerInvocation(current);
      if (wrapper.kind === "unwrapped") {
        opaqueMultiplexerSeen ||= OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(wrapper.wrapper);
        next = wrapper.argv;
      } else {
        next = unwrapKnownPackageManagerExecInvocation(current);
        unboundPowerShell ||= next !== null;
      }
    }
    if (!next) {
      break;
    }
    launchers.push(current[0] ?? "");
    unboundLauncher ||= depth >= MAX_DISPATCH_WRAPPER_DEPTH || next[0] !== next[0]?.trim();
    unboundPowerShell ||= changedLookup && !path.isAbsolute(next[0] ?? "");
    baseIndex += current.length - next.length;
    current = next;
  }
  const powerShell = resolvePowerShellInvocation(current);
  return {
    argv: current,
    baseIndex,
    splitTail,
    opaqueMultiplexerSeen,
    uncertainCwd,
    changedLookup,
    pythonInspect,
    unboundLauncher:
      ambiguousUtility ||
      ambiguousSplit ||
      ((unboundLauncher || unboundPosix) && isPosixScriptShell(current[0] ?? "")) ||
      ((unboundLauncher || unboundPowerShell) && powerShell?.kind === "file"),
    powerShell,
    launchers,
  };
}

function isCommandLookup(argv: string[]): boolean {
  if (argv[0] !== "command") {
    return false;
  }
  let lookup = false;
  for (const option of argv.slice(1)) {
    if (option === "--" || !option.startsWith("-")) {
      break;
    }
    if (!/^-[pvV]+$/u.test(option)) {
      return false;
    }
    lookup ||= /[vV]/u.test(option);
  }
  return lookup;
}

export function resolveMutableShellStep(command: string[]) {
  const { policyArgv, blockedWrapper } = resolveExecWrapperTrustPlan(command);
  let blockedCommand: "lookup" | "unbound" | undefined;
  if (blockedWrapper === "command") {
    blockedCommand = isCommandLookup(command) ? "lookup" : "unbound";
  }
  const target = unwrapArgvForMutableOperand(policyArgv);
  const executable = normalizeExecutableToken(target.argv[0] ?? "");
  const raw = target.argv[0] ?? "";
  const carried = detectCarriedShellBuiltinArgv(target.argv);
  if (raw === "eval" || carried?.kind === "eval") {
    blockedCommand = "unbound";
  }
  const source = SOURCE_EXECUTABLES.has(raw) || carried?.kind === "source";
  return { ...target, executable, policyArgv, blockedCommand, source };
}

async function resolveOptionFilteredFileOperandIndex(params: {
  argv: string[];
  startIndex: number;
  cwd: string | undefined;
  optionsWithValue?: ReadonlySet<string>;
}): Promise<number | null> {
  const index = resolveOptionFilteredPositionalIndex(params);
  return index !== null &&
    (await resolvesToExistingFile(readTrimmedArgToken(params.argv, index), params.cwd))
    ? index
    : null;
}

async function resolveGenericInterpreterScriptOperandIndex(params: {
  argv: string[];
  cwd: string | undefined;
}): Promise<number | null> {
  let afterDoubleDash = false;
  const hits: number[] = [];
  for (let i = 1; i < params.argv.length; i += 1) {
    const token = params.argv[i] ?? "";
    if (!hits.length && (!token || token !== token.trim())) {
      if (
        !afterDoubleDash &&
        detectInlineEvalArgv(params.argv.slice(0, i)) &&
        !(await resolvesToExistingFile(token, params.cwd))
      ) {
        continue;
      }
      return i;
    }
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token === "-") {
      return null;
    }
    if (!afterDoubleDash && token.startsWith("-")) {
      continue;
    }
    if (await resolvesToExistingFile(token, params.cwd)) {
      hits.push(i);
    }
  }
  return hits.length === 1 ? expectDefined(hits[0], "hits entry at 0") : null;
}

async function resolveBunScriptOperandIndex(params: {
  argv: string[];
  cwd: string | undefined;
}): Promise<number | null> {
  const directIndex = resolveOptionFilteredPositionalIndex({
    argv: params.argv,
    startIndex: 1,
    optionsWithValue: BUN_OPTIONS_WITH_VALUE,
  });
  if (directIndex === null) {
    return null;
  }
  const directToken = readTrimmedArgToken(params.argv, directIndex);
  if (directToken === "run") {
    return await resolveOptionFilteredFileOperandIndex({
      argv: params.argv,
      startIndex: directIndex + 1,
      cwd: params.cwd,
      optionsWithValue: BUN_OPTIONS_WITH_VALUE,
    });
  }
  if (BUN_SUBCOMMANDS.has(directToken)) {
    return null;
  }
  if (!looksLikePathToken(directToken)) {
    return null;
  }
  return directIndex;
}

async function resolveDenoRunScriptOperandIndex(params: {
  argv: string[];
  cwd: string | undefined;
}): Promise<number | null> {
  if (readTrimmedArgToken(params.argv, 1) !== "run") {
    return null;
  }
  return await resolveOptionFilteredFileOperandIndex({
    argv: params.argv,
    startIndex: 2,
    cwd: params.cwd,
    optionsWithValue: DENO_RUN_OPTIONS_WITH_VALUE,
  });
}

function hasRubyUnsafeApprovalFlag(argv: string[]): boolean {
  for (let i = 1; i < argv.length; i += 1) {
    const token = readTrimmedArgToken(argv, i);
    if (!token) {
      continue;
    }
    if (token === "--") {
      return false;
    }
    if (
      token === "-S" ||
      token === "--chdir" ||
      token.startsWith("-C") ||
      token.startsWith("-I") ||
      token.startsWith("-r") ||
      token.startsWith("--chdir=") ||
      token.startsWith("--require=") ||
      ["-r", "--require"].includes(normalizeLowercaseStringOrEmpty(token))
    ) {
      return true;
    }
  }
  return false;
}

function hasNodeFileLoadingOption(argv: string[]): boolean {
  return argv.slice(1).some((token) => {
    const normalized = token.trim().toLowerCase();
    if (normalized.startsWith("-r")) {
      return true;
    }
    return [...NODE_OPTIONS_WITH_FILE_VALUE].some(
      (flag) => normalized === flag || normalized.startsWith(`${flag}=`),
    );
  });
}

function isInformationalInvocation(argv: string[]): boolean {
  return (
    argv.length === 2 &&
    ["--help", "--version", "-h", "-v"].includes(argv[1]?.trim().toLowerCase() ?? "")
  );
}

function resolveCommandBinding(
  argv: string[],
  executable: string,
  invocation: ReturnType<typeof resolveScriptInvocation>,
): SystemRunBindingFailure["commandBinding"] {
  if (
    POSIX_SHELL_WRAPPERS.has(executable) ||
    (isNodeRuntime(executable) && hasNodeFileLoadingOption(argv)) ||
    (executable === "ruby" && hasRubyUnsafeApprovalFlag(argv)) ||
    (executable === "perl" && hasPerlUnsafeApprovalFlag(argv))
  ) {
    return undefined;
  }
  if (isInformationalInvocation(argv) || detectInlineEvalArgv(argv.with(0, executable))) {
    return "text";
  }
  if (isNodeRuntime(executable)) {
    const { position } = resolveRuntimeScriptPosition(argv, executable);
    const stdin = typeof position === "number" ? argv[position] === "-" : position.kind === "other";
    return stdin ? "login" : undefined;
  }
  if (
    (executable === "deno" && (argv[1] === "eval" || argv[1] === "repl")) ||
    invocation?.script === null ||
    (argv.length === 1 && isInterpreterLikeSafeBin(executable))
  ) {
    return "login";
  }
  return undefined;
}

function isDebugger(executable: string) {
  return executable === "gdb" || executable === "gdb-multiarch" || executable === "lldb";
}

function resolveDebuggerInvocation(argv: string[], executable: string) {
  const lldb = executable === "lldb";
  let batch = false;
  let hasCommand = !lldb;
  let firstCommandPhase = Infinity;
  let relativeFilePhase = -1;
  let informational = false;
  let program: { index: number; file: string } | "ambiguous" | null = null;
  let uncertain = false;
  for (let index = 1; index < argv.length; index++) {
    const token = argv[index] ?? "";
    if (token === "--" || (!lldb && /^--?args$/u.test(token))) {
      break;
    }
    if (!token.startsWith("-")) {
      continue;
    }
    if (lldb ? token === "-b" || token === "--batch" : /^--?batch(?:-silent)?$/u.test(token)) {
      batch = true;
      continue;
    }
    if (
      /^-(?:[vh]|-(?:version|help))$/u.test(token) ||
      (!lldb && /^-(-?configuration|version|help)$/u.test(token))
    ) {
      informational = true;
      continue;
    }
    const option = parseInlineOptionToken(token);
    const { name } = option;
    const fileOption = lldb
      ? /^-(?:[sSK]|-source(?:-before-file|-on-crash)?)$/u.test(name)
      : /^--?(?:x|ix|eix|command|init-command|early-init-command)$/u.test(name);
    const command = lldb
      ? /^-(?:[oOk]|-one-line(?:-before-file|-on-crash)?)$/u.test(name)
      : /^--?(?:ex|eval-command|iex|init-eval-command|eiex|early-init-eval-command)$/u.test(name);
    if (fileOption || command) {
      const value = option.hasInlineValue ? option.inlineValue : argv[++index];
      const phase = /^--?e(?:i|arly-init-)/u.test(name)
        ? 0
        : /^-(?:[OS]|-.*-before-file|-?i)/u.test(name)
          ? 1
          : /^-(?:[kK]|-.*-on-crash)$/u.test(name)
            ? 3
            : 2;
      hasCommand ||= Boolean(value && phase !== 3);
      if (fileOption) {
        if (value && !path.isAbsolute(value)) {
          relativeFilePhase = phase;
        }
        program =
          program || !value || value === "-" || firstCommandPhase <= relativeFilePhase
            ? "ambiguous"
            : { index, file: value };
      } else {
        firstCommandPhase = Math.min(firstCommandPhase, phase);
        if (phase < relativeFilePhase) {
          program = "ambiguous";
        }
      }
      continue;
    }
    if (
      lldb
        ? /^-(?:[xQ]|-(?:no-lldbinit|source-quietly))$/u.test(token)
        : /^--?(?:q|quiet|silent|nx|nh|nowindows|nw)$/u.test(token)
    ) {
      continue;
    }
    uncertain = true;
    if (
      lldb
        ? /^-[sSK]/u.test(name)
        : ["command", "init-command", "early-init-command"].some((flag) =>
            flag.startsWith(name.replace(/^--?/u, "")),
          )
    ) {
      program = "ambiguous";
    }
  }
  return {
    terminal: uncertain || !(informational || (batch && hasCommand)),
    program: uncertain && program ? ("ambiguous" as const) : program,
  };
}

export function selectedInterpreter(realPath?: string): string | undefined {
  if (!realPath) {
    return undefined;
  }
  const name = normalizeExecutableToken(realPath);
  const family = interpreterNameVariants(name).find(
    (variant) =>
      FIRST_ARGUMENT_INTERPRETERS.has(variant) ||
      variant === "julia" ||
      variant === "deno" ||
      isDebugger(variant),
  );
  if (family) {
    return family;
  }
  return isLuaRuntime(name) ||
    PYTHON_EXECUTABLE.test(name) ||
    name === "jshell" ||
    (!OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(name) && isMutableScriptRunner(name)) ||
    POSIX_SHELL_WRAPPERS.has(name)
    ? name
    : undefined;
}

function resolveScriptInvocation(argv: string[], executable: string, pythonInspect = false) {
  if (PYTHON_EXECUTABLE.test(executable)) {
    return resolvePythonInvocation(argv, pythonInspect);
  }
  if (isLuaRuntime(executable)) {
    return resolveLuaInvocation(argv, executable);
  }
  if (interpreterNameVariants(executable).includes("irb")) {
    const options: string[] = [];
    const index = resolveOptionFilteredPositionalIndex({ argv, startIndex: 1, options });
    if (index === null && isInformationalInvocation(argv)) {
      return { script: null, terminal: false };
    }
    const script = options.every((option) => option === "-f") ? index : ("unbound" as const);
    return { script, terminal: typeof script !== "number" };
  }
  return null;
}

function resolveLuaInvocation(argv: string[], executable: string) {
  const options: string[] = [];
  const index = resolveOptionFilteredPositionalIndex({
    argv,
    startIndex: 1,
    options,
    optionsWithValue: LUA_VALUE_OPTIONS,
    takesValue: (option) =>
      option === "-j" && interpreterNameVariants(executable).includes("luajit"),
  });
  const stdin = index !== null && argv[index] === "-" && argv[index - 1] !== "--";
  return {
    script: stdin ? null : index,
    terminal:
      options.includes("-i") ||
      stdin ||
      (index === null &&
        !options.includes("-v") &&
        !options.some((option) => option.startsWith("-e"))),
  };
}

function resolveJShellInvocation(argv: string[]) {
  const options: string[] = [];
  const index = resolveOptionFilteredPositionalIndex({
    argv,
    startIndex: 1,
    options,
    optionsWithValue: JSHELL_VALUE_OPTIONS,
  });
  const terminal = !options.some((option) => JSHELL_EXIT_OPTIONS.has(option));
  const extra = options.some((option) => option.split("=")[0] === "--startup");
  const script = index !== null && argv[index] !== "-" ? index : null;
  return { terminal, script, extra: extra || (index !== null && index + 1 < argv.length) };
}

export function interpreterReadsTerminalInput(
  argv: string[],
  executable: string,
  pythonInspect = false,
): boolean {
  if (isNodeRuntime(executable)) {
    const { position, sourceIndices, interactive } = resolveRuntimeScriptPosition(argv, executable);
    return (
      interactive ||
      (typeof position === "number"
        ? argv[position] === "-"
        : sourceIndices.length === 0 && !isInformationalInvocation(argv))
    );
  }
  const invocation = resolveScriptInvocation(argv, executable, pythonInspect);
  if (invocation) {
    return invocation.terminal;
  }
  if (executable === "jshell") {
    return resolveJShellInvocation(argv).terminal;
  }
  if (executable === "julia") {
    const { interactive, inline, script } = resolveJuliaInvocation(argv);
    return interactive || (!inline && script === null && !isInformationalInvocation(argv));
  }
  if (isDebugger(executable)) {
    return resolveDebuggerInvocation(argv, executable).terminal;
  }
  if (executable === "deno" && argv[1] === "repl") {
    return true;
  }
  if (!isInterpreterLikeSafeBin(executable)) {
    return false;
  }
  const options: string[] = [];
  const index = resolveOptionFilteredPositionalIndex({ argv, startIndex: 1, options });
  if (options.includes("--interactive")) {
    return true;
  }
  return (
    (index === null || argv[index] === "-") &&
    !options.includes("-v") &&
    !options.includes("--version") &&
    !options.includes("--help") &&
    !options.includes("-h") &&
    !detectInlineEvalArgv([executable, ...options])
  );
}

function isMutableScriptRunner(executable: string): boolean {
  return (
    isNodeRuntime(executable) ||
    GENERIC_MUTABLE_SCRIPT_RUNNERS.has(executable) ||
    OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(executable) ||
    isInterpreterLikeSafeBin(executable)
  );
}

async function resolveDirectScriptExecutableIndex(
  unwrapped: { argv: string[]; baseIndex: number },
  cwd: string | undefined,
): Promise<number | null> {
  const executable = readTrimmedArgToken(unwrapped.argv, 0);
  if (
    PACKAGE_MANAGER_EXECUTABLES.has(normalizeExecutableToken(executable)) ||
    !looksLikeExplicitPathToken(executable) ||
    !(await resolvesToExistingFile(executable, cwd))
  ) {
    return null;
  }
  const resolvedPath = path.resolve(cwd ?? process.cwd(), executable);
  return (await pathLooksMutableForShellPayload(resolvedPath)) ? unwrapped.baseIndex : null;
}

async function resolveMutableFileOperandIndex(
  argv: string[],
  cwd: string | undefined,
  unwrapped = unwrapArgvForMutableOperand(argv),
  executable = normalizeExecutableToken(unwrapped.argv[0] ?? ""),
  invocation = resolveScriptInvocation(unwrapped.argv, executable),
): Promise<number | null | "unbound"> {
  if (!executable) {
    return null;
  }
  if (unwrapped.opaqueMultiplexerSeen || OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(executable)) {
    return null;
  }
  if (POSIX_SHELL_WRAPPERS.has(executable)) {
    if (!POSIX_PARSEABLE_SHELL_WRAPPERS.has(executable)) {
      return null;
    }
    const operand = resolvePosixShellScriptOperand(unwrapped.argv, executable);
    return operand === null ? null : unwrapped.baseIndex + operand.index;
  }
  if (isNodeRuntime(executable)) {
    const { position, operands } = resolveRuntimeScriptPosition(unwrapped.argv, executable);
    const options =
      typeof position === "number" ? unwrapped.argv.slice(0, position) : unwrapped.argv;
    if (operands.length || hasNodeFileLoadingOption(options)) {
      return "unbound";
    }
    return typeof position === "number" && unwrapped.argv[position] !== "-"
      ? unwrapped.baseIndex + position
      : null;
  }
  if (invocation) {
    const { script } = invocation;
    return typeof script === "number" ? unwrapped.baseIndex + script : script;
  }
  if (executable === "jshell") {
    const { script, extra } = resolveJShellInvocation(unwrapped.argv);
    return extra ? "unbound" : script === null ? null : unwrapped.baseIndex + script;
  }
  if (executable === "julia") {
    const { script, unbound } = resolveJuliaInvocation(unwrapped.argv);
    return unbound ? "unbound" : script === null ? null : unwrapped.baseIndex + script;
  }
  if (FIRST_ARGUMENT_INTERPRETERS.has(executable)) {
    const operand = unwrapped.argv[1];
    if (operand !== undefined && !operand.startsWith("-")) {
      return unwrapped.baseIndex + 1;
    }
  }
  if (executable === "bun") {
    const bunIndex = await resolveBunScriptOperandIndex({
      argv: unwrapped.argv,
      cwd,
    });
    if (bunIndex !== null) {
      return unwrapped.baseIndex + bunIndex;
    }
  }
  if (executable === "deno") {
    const denoIndex = await resolveDenoRunScriptOperandIndex({
      argv: unwrapped.argv,
      cwd,
    });
    if (denoIndex !== null) {
      return unwrapped.baseIndex + denoIndex;
    }
  }
  if (executable === "ruby" && hasRubyUnsafeApprovalFlag(unwrapped.argv)) {
    return null;
  }
  if (executable === "perl") {
    if (hasPerlUnsafeApprovalFlag(unwrapped.argv)) {
      return null;
    }
    const options: string[] = [];
    const index = resolveOptionFilteredPositionalIndex({
      argv: unwrapped.argv,
      startIndex: 1,
      options,
    });
    if (
      index !== null &&
      unwrapped.argv[index] !== "-" &&
      options.every((arg) => /^-[cwWtT]+$/u.test(arg))
    ) {
      return unwrapped.baseIndex + index;
    }
  }
  if (!isMutableScriptRunner(executable)) {
    return await resolveDirectScriptExecutableIndex(unwrapped, cwd);
  }
  const genericIndex = await resolveGenericInterpreterScriptOperandIndex({
    argv: unwrapped.argv,
    cwd,
  });
  return genericIndex === null ? null : unwrapped.baseIndex + genericIndex;
}

async function hasUnboundShellScript(command: string, cwd: string | undefined): Promise<boolean> {
  const parsed = await explainShellCommand(command).catch(() => null);
  if (!parsed?.ok || parsed.risks.some((risk) => risk.kind === "dynamic-executable")) {
    return true;
  }
  const parsedWrappers = new Set(
    parsed.nestedCommands
      .filter((step) => step.context === "wrapper-payload")
      .map((step) => step.parentCommandId),
  );
  const blocked = hasBlockingRisk(parsed);
  for (const step of [...parsed.topLevelCommands, ...parsed.nestedCommands]) {
    const target = resolveMutableShellStep(step.argv);
    if (target.blockedCommand === "unbound" || target.source || target.unboundLauncher) {
      return true;
    }
    if (!isPosixScriptShell(target.executable)) {
      if (await shellStepNeedsStableBinding(target.policyArgv, cwd, target)) {
        return true;
      }
      continue;
    }
    const operand = resolvePosixShellOperand(target.argv, target.executable);
    if (operand && (!operand.inline || blocked || !parsedWrappers.has(step.id))) {
      return true;
    }
  }
  return false;
}

async function shellPayloadNeedsStableBinding(
  shellCommand: string,
  cwd: string | undefined,
  shellExecutable: string,
): Promise<boolean> {
  const needsLiteralCheck =
    /[;&|<>]/u.test(shellCommand) ||
    (/[\r\n]/u.test(shellCommand) &&
      hasTopLevelShellControlOperator(trimShellBoundaryWhitespace(shellCommand)));
  if (needsLiteralCheck && shellExecutable !== "sh") {
    return true;
  }
  if (isPosixScriptShell(shellExecutable) && (await hasUnboundShellScript(shellCommand, cwd))) {
    return true;
  }
  const globIndexes: number[] = [];
  let argv = splitShellArgs(shellCommand, {
    rejectShellSyntax: needsLiteralCheck,
    onUnquotedGlob: (index) => globIndexes.push(index),
  });
  if (!argv) {
    return needsLiteralCheck;
  }
  if (argv.length === 0) {
    return false;
  }
  if (needsLiteralCheck) {
    const plan = resolveExecWrapperTrustPlan(argv);
    const executableIndex = argv.length - plan.argv.length;
    const firstToken = readTrimmedArgToken(plan.argv, 0);
    if (
      plan.policyBlocked ||
      plan.shellWrapperExecutable ||
      PACKAGE_MANAGER_EXECUTABLES.has(normalizePackageManagerExecToken(firstToken)) ||
      resolveKnownPackageManagerExecInvocation(plan.argv).kind !== "not-package-manager" ||
      globIndexes.some((index) => index <= executableIndex) ||
      isEnvAssignmentToken(firstToken) ||
      (firstToken === "printf" &&
        (plan.argv[1]?.startsWith("-v") || globIndexes.includes(executableIndex + 1))) ||
      (["test", "["].includes(firstToken) &&
        (plan.argv.includes("-v") || globIndexes.length > 0)) ||
      [
        "eval",
        "trap",
        "enable",
        "let",
        "declare",
        "typeset",
        "export",
        "readonly",
        "local",
        "!",
        "coproc",
      ].includes(firstToken)
    ) {
      return true;
    }
    argv = plan.argv;
  }
  return await shellStepNeedsStableBinding(argv, cwd);
}

async function shellStepNeedsStableBinding(
  argv: string[],
  cwd: string | undefined,
  unwrapped = unwrapArgvForMutableOperand(argv),
): Promise<boolean> {
  const firstToken = readTrimmedArgToken(argv, 0);
  const raw = unwrapped.argv[0] ?? "";
  if (
    firstToken === "." ||
    firstToken === "source" ||
    (looksLikeExplicitPathToken(raw) && (await isAmbiguousShellScriptPath(raw, cwd))) ||
    (await requiresStableInterpreterBinding(argv, cwd, unwrapped)) ||
    (await resolveMutableFileOperandIndex(argv, cwd, unwrapped)) !== null
  ) {
    return true;
  }
  if (!(await resolvesToExistingFile(firstToken, cwd))) {
    return false;
  }
  if (!path.isAbsolute(firstToken)) {
    return true;
  }
  const resolvedPath = path.resolve(cwd ?? process.cwd(), firstToken);
  if (await pathLooksMutableForShellPayload(resolvedPath)) {
    return true;
  }
  return await isLikelyScriptLikePath(resolvedPath);
}

async function requiresStableInterpreterBinding(
  argv: string[],
  cwd: string | undefined,
  unwrapped: ReturnType<typeof unwrapArgvForMutableOperand>,
  executable = normalizeExecutableToken(unwrapped.argv[0] ?? ""),
): Promise<boolean> {
  if (
    unwrapped.opaqueMultiplexerSeen ||
    (await pnpmDlxInvocationNeedsFailClosedBinding(argv, cwd))
  ) {
    return true;
  }
  const directExecutable = readTrimmedArgToken(unwrapped.argv, 0);
  if (
    looksLikeExplicitPathToken(directExecutable) &&
    !(await resolvesToExistingFile(directExecutable, cwd))
  ) {
    return true;
  }
  return (
    Boolean(executable) &&
    !POSIX_SHELL_WRAPPERS.has(executable) &&
    isMutableScriptRunner(executable)
  );
}

async function pnpmDlxInvocationNeedsFailClosedBinding(
  argv: string[],
  cwd: string | undefined,
): Promise<boolean> {
  if (normalizePackageManagerExecToken(argv[0] ?? "") !== "pnpm") {
    return false;
  }

  let idx = 1;
  let afterDlx = false;
  while (idx < argv.length) {
    const token = readTrimmedArgToken(argv, idx);
    if (!token) {
      idx += 1;
      continue;
    }
    if (token === "--") {
      if (afterDlx) {
        return (await resolveMutableFileOperandIndex(argv.slice(idx + 1), cwd)) !== null;
      }
      idx += 1;
      continue;
    }
    if (!token.startsWith("-")) {
      if (afterDlx) {
        return (await resolveMutableFileOperandIndex(argv.slice(idx), cwd)) !== null;
      }
      if (token !== "dlx") {
        return false;
      }
      afterDlx = true;
      idx += 1;
      continue;
    }
    const parsedOption = parseInlineOptionToken(token);
    const flag = normalizeLowercaseStringOrEmpty(parsedOption.name);
    if (afterDlx && (flag === "-c" || flag === "--shell-mode")) {
      return false;
    }
    if (
      PNPM_OPTIONS_WITH_VALUE.has(flag) ||
      PNPM_DLX_OPTIONS_WITH_VALUE.has(flag) ||
      PNPM_CASE_SENSITIVE_OPTIONS_WITH_VALUE.has(parsedOption.name)
    ) {
      idx += token.includes("=") ? 1 : 2;
      continue;
    }
    if (PNPM_FLAG_OPTIONS.has(flag)) {
      idx += 1;
      continue;
    }
    return true;
  }

  return afterDlx;
}

export type SystemRunBindingFailure = {
  ok: false;
  message: string;
  reason?: "unsupported-command-shape";
  unboundScript?: true;
  commandBinding?: "text" | "login";
};

export const UNBOUND_INTERPRETER = {
  ok: false,
  reason: "unsupported-command-shape",
  message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
} as const;

export const PROGRAM_SEARCH_DENIED = {
  ok: false,
  message:
    "SYSTEM_RUN_DENIED: approval cannot verify AWKPATH. Use an explicit path such as -f ./rules.awk.",
} as const;

export async function resolveSystemRunMutableFileOperandTarget(params: {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  cwd: string | undefined;
  shellCommand: string | null;
  parsedPayload?: boolean;
  execution?: ExecutableResolution;
  expansions?: ReadonlySet<number>;
}): Promise<
  | {
      ok: true;
      argvIndex: number | null;
      scriptInterpreter?: string;
      shellArgv?: string[];
      programFile?: string;
      powerShellFile?: string;
      powerShellReceiver?: string;
      consoleFile?: { argvIndex: number; token: string };
    }
  | SystemRunBindingFailure
> {
  const unwrapped = unwrapArgvForMutableOperand(params.argv);
  if (unwrapped.uncertainCwd) {
    return {
      ok: false,
      message:
        "SYSTEM_RUN_DENIED: approval cannot safely bind dispatch cwd options. Retry the executable directly by absolute path with an explicit working directory.",
    };
  }
  const invoked = unwrapped.argv[0] ?? "";
  let executable = normalizeExecutableToken(invoked);
  if (
    (params.shellCommand === null || params.execution?.rawExecutable === invoked) &&
    unwrapped.argv.length > 1
  ) {
    const execution =
      params.execution?.rawExecutable === invoked
        ? params.execution
        : await resolveExternalLauncher(unwrapped.argv, {
            cwd: params.cwd,
            env: params.env,
            shellCommand: false,
          });
    const selected =
      selectedInterpreter(execution.resolvedRealPath) ?? selectedInterpreter(invoked) ?? executable;
    if (!POSIX_SHELL_WRAPPERS.has(executable) || !POSIX_SHELL_WRAPPERS.has(selected)) {
      executable = selected;
    }
  }
  if (hasPosixShellCodeLoadingOption(unwrapped.argv, executable)) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind shell startup files",
    };
  }
  if (
    hasPosixShellStartupEnvironment({
      argv: params.argv,
      executable,
      env: process.env,
      parsedPayload: params.parsedPayload,
    })
  ) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind shell startup environment",
    };
  }
  const runtimeFile = resolveRuntimeFileOptions(unwrapped.argv, executable);
  if (runtimeFile === "unsafe") {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind runtime code-loading or cwd options",
    };
  }
  if (unwrapped.unboundLauncher) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  const { powerShell } = unwrapped;
  if (
    powerShell?.kind === "ambiguous" &&
    !(executable === "pwsh" && isInformationalInvocation(unwrapped.argv))
  ) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind PowerShell startup",
    };
  }
  if (powerShell?.kind === "file") {
    const { startupFile } = powerShell;
    if (typeof startupFile === "string" || (startupFile && unwrapped.opaqueMultiplexerSeen)) {
      return {
        ok: false,
        message:
          "SYSTEM_RUN_DENIED: approval cannot bind PowerShell startup files. If the script can run without them, omit the startup file option and retry with -NoProfile -File.",
      };
    }
    if (!unwrapped.opaqueMultiplexerSeen) {
      return {
        ok: true,
        argvIndex: unwrapped.baseIndex + powerShell.index,
        powerShellFile: powerShell.token,
        powerShellReceiver: unwrapped.argv[0],
        consoleFile: startupFile && {
          argvIndex: unwrapped.baseIndex + startupFile.index,
          token: startupFile.token,
        },
      };
    }
  }
  const mawk =
    executable === "mawk"
      ? await resolveCommandResolutionFromArgv(
          params.argv,
          params.cwd,
          params.env,
          process.platform,
          {
            useCache: false,
            literalArgv: true,
          },
        )
      : null;
  const program =
    executable === "php"
      ? runtimeFile
      : isDebugger(executable)
        ? resolveDebuggerInvocation(unwrapped.argv, executable).program
        : resolveProgramFile(unwrapped.argv, executable, {
            resolvedExecutable:
              mawk && !mawk.policyBlocked
                ? path.basename(mawk.execution.resolvedRealPath ?? "")
                : undefined,
            expands: (index) => params.expansions?.has(unwrapped.baseIndex + index) ?? false,
            sourceArgv: params.argv,
            env: params.env,
          });
  if (program !== null) {
    if (program === "search") {
      return PROGRAM_SEARCH_DENIED;
    }
    if (
      typeof program === "string" ||
      unwrapped.opaqueMultiplexerSeen ||
      unwrapped.baseIndex + program.index < unwrapped.splitTail
    ) {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval requires a single verifiable program file",
      };
    }
    return {
      ok: true,
      argvIndex: unwrapped.baseIndex + program.index,
      programFile: program.file,
      scriptInterpreter: executable === "php" || isDebugger(executable) ? executable : undefined,
    };
  }
  const invocation = resolveScriptInvocation(unwrapped.argv, executable);
  const argvIndex = await resolveMutableFileOperandIndex(
    params.argv,
    params.cwd,
    unwrapped,
    executable,
    invocation,
  );
  if (argvIndex === "unbound" || (argvIndex !== null && argvIndex < unwrapped.splitTail)) {
    return { ...UNBOUND_INTERPRETER, unboundScript: true };
  }
  if (argvIndex === null) {
    const unbound =
      params.shellCommand === null
        ? await requiresStableInterpreterBinding(params.argv, params.cwd, unwrapped, executable)
        : unwrapped.opaqueMultiplexerSeen ||
          (await shellPayloadNeedsStableBinding(params.shellCommand, params.cwd, executable));
    if (unbound) {
      return {
        ok: false,
        reason: "unsupported-command-shape",
        commandBinding: resolveCommandBinding(unwrapped.argv, executable, invocation),
        message:
          "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command. Retry the executable directly by absolute path with an explicit working directory.",
      };
    }
    if (isPosixScriptShell(executable) && !isPosixScriptShell(invoked)) {
      return { ok: true, argvIndex: null, shellArgv: unwrapped.argv.with(0, executable) };
    }
    return { ok: true, argvIndex: null };
  }
  const rawOperand = readTrimmedArgToken(params.argv, argvIndex);
  if (
    !rawOperand ||
    (POSIX_SHELL_WRAPPERS.has(executable) &&
      (await isAmbiguousShellScriptPath(params.argv[argvIndex] ?? "", params.cwd)))
  ) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a stable script operand",
    };
  }
  return {
    ok: true,
    argvIndex,
    scriptInterpreter: argvIndex > unwrapped.baseIndex ? executable : undefined,
  };
}
