import path from "node:path";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeNullableString,
} from "@openclaw/normalization-core/string-coerce";
import { hasTopLevelShellControlOperator, splitShellArgs } from "../utils/shell-argv.js";
import {
  detectInterpreterInlineEvalArgv,
  resolveProgramFile,
} from "./command-analysis/inline-eval.js";
import {
  detectInlineEvalArgv,
  dispatchArgvForInspection,
  dispatchLauncherName,
  isDispatchLauncher,
  PYTHON_EXECUTABLE,
} from "./command-analysis/risks.js";
import { inspectEnvInvocation, isEnvAssignmentToken } from "./command-carriers.js";
import { explainShellCommand } from "./command-explainer/extract.js";
import { MAX_DISPATCH_WRAPPER_DEPTH } from "./dispatch-wrapper-resolution.js";
import { hasBlockingRisk } from "./exec-authorization-risks.js";
import {
  isPosixScriptShell,
  resolveCommandResolutionFromArgv,
  resolveExecutableRealPath,
  resolveLiteralExecutable,
} from "./exec-command-resolution.js";
import { isInterpreterLikeSafeBin } from "./exec-safe-bin-runtime-policy.js";
import {
  POSIX_PARSEABLE_SHELL_WRAPPERS,
  POSIX_SHELL_WRAPPERS,
  POWERSHELL_WRAPPERS,
  normalizeExecutableToken,
  unwrapKnownDispatchWrapperInvocation,
  unwrapKnownShellMultiplexerInvocation,
} from "./exec-wrapper-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import { resolveExecFilePath } from "./executable-path.js";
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
  parseShellPositionalCarrier,
  resolvePowerShellFileInvocation,
} from "./shell-inline-command.js";
import {
  extractBindableShellWrapperInlineCommand,
  extractShellWrapperInlineCommand,
  hasPosixShellStartupBeforeInlineCommand,
  isLiteralShellWrapperExecutable,
  isShellWrapperInvocation,
} from "./shell-wrapper-resolution.js";
import {
  BUN_OPTIONS_WITH_VALUE,
  BUN_SUBCOMMANDS,
  DENO_RUN_OPTIONS_WITH_VALUE,
  isNodeInterpreter,
  resolveNodeEntry,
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
  hasUnbindableRuntimeApprovalOption,
} from "./system-run-runtime-file-options.js";
import {
  hasLiteralShellWords,
  hasPosixShellCodeLoadingOption,
  hasPosixShellStartupEnvironment,
  isAmbiguousShellScriptPath,
  isLookupPreservingAssignment,
  SHELL_CODE_BUILTINS,
  resolvePosixShellOperand,
  resolvePosixShellFileBinding,
  type ShellFileOperand,
} from "./system-run-shell-file-operand.js";

const PACKAGE_MANAGER_EXECUTABLES = new Set(["corepack", "npm", "npx", "pnpm", "yarn"]);

const MUTABLE_ARGV1_INTERPRETER_PATTERNS = [
  /^perl$/,
  /^php$/,
  PYTHON_EXECUTABLE,
  /^ruby$/,
] as const;

const GENERIC_MUTABLE_SCRIPT_RUNNERS = new Set([
  "esno",
  "jiti",
  "ts-node",
  "ts-node-esm",
  "tsx",
  "vite-node",
]);

const OPAQUE_MUTABLE_SCRIPT_RUNNERS = new Set(["busybox", "toybox"]);
export const APPROVAL_DISPATCH_CWD_MESSAGE =
  "SYSTEM_RUN_DENIED: approval cannot safely bind dispatch cwd options. Retry the executable directly by absolute path with an explicit working directory.";
export const APPROVAL_UNBOUND_LAUNCHER_MESSAGE =
  "SYSTEM_RUN_DENIED: approval cannot verify the shell launcher or its environment. Retry the executable directly by absolute path with an explicit working directory. No approval request was created.";

function readTrimmedArgToken(argv: readonly string[], index: number): string {
  return normalizeNullableString(argv[index]) ?? "";
}

type RetainedLauncher = { name: string; argvIndex: number };

export function unwrapArgvForMutableOperand(argv: string[]): {
  argv: string[];
  baseIndex: number;
  opaqueMultiplexerSeen: boolean;
  uncertainCwd: boolean;
  unboundLauncher: boolean;
  launchers: RetainedLauncher[];
} {
  let current = argv;
  let baseIndex = 0;
  let opaqueMultiplexerSeen = false;
  let uncertainCwd = false;
  let unboundLauncher = false;
  let ambiguousUtility = false;
  let changedPath = false;
  const launchers: RetainedLauncher[] = [];
  for (let depth = 0; ; depth++) {
    let next: string[] | null;
    const name = current[0] ?? "";
    if (
      process.platform !== "win32" &&
      changedPath &&
      !name.includes("/") &&
      isDispatchLauncher(name)
    ) {
      ambiguousUtility = true;
      break;
    }
    const inspection = dispatchArgvForInspection(current);
    if (normalizeExecutableToken(inspection[0] ?? "") === "env") {
      const invocation = inspectEnvInvocation(inspection);
      uncertainCwd ||= invocation.uncertainCwd;
      const { prelude } = invocation;
      if (!prelude) {
        break;
      }
      ambiguousUtility ||= prelude.uncertainSplit === true;
      changedPath ||= prelude.uncertainPath || prelude.assignmentKeys.includes("PATH");
      next = prelude.splitArgv ?? current.slice(prelude.commandIndex);
      if (prelude.usesModifiers) {
        unboundLauncher ||=
          prelude.splitArgv !== undefined ||
          !current
            .slice(current[1] === "--" ? 2 : 1, prelude.commandIndex)
            .every(isLookupPreservingAssignment);
        unboundLauncher ||=
          !isPosixScriptShell(next[0] ?? "") && !resolveExecWrapperTrustPlan(next).dispatchChain;
      }
    } else {
      const dispatch = unwrapKnownDispatchWrapperInvocation(inspection);
      if (
        dispatch.kind === "blocked" &&
        (dispatch.ambiguousUtility ||
          (process.platform !== "win32" && dispatch.wrapper === "timeout"))
      ) {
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
      }
    }
    if (!next) {
      break;
    }
    launchers.push({ name, argvIndex: baseIndex });
    unboundLauncher ||= depth >= MAX_DISPATCH_WRAPPER_DEPTH || next[0] !== next[0]?.trim();
    baseIndex += current.length - next.length;
    current = next;
  }
  const terminal = current[0] ?? "";
  if (process.platform !== "win32" && isDispatchLauncher(terminal)) {
    launchers.push({ name: terminal, argvIndex: baseIndex });
  }
  const shell = isPosixScriptShell(terminal);
  return {
    argv: current,
    baseIndex,
    opaqueMultiplexerSeen,
    uncertainCwd,
    unboundLauncher: ambiguousUtility || (unboundLauncher && shell),
    launchers: shell ? launchers : launchers.filter(({ name }) => isDispatchLauncher(name)),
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
  return { ...target, executable, policyArgv, blockedCommand };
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

function resolveOptionFilteredPositionalIndex(params: {
  argv: string[];
  startIndex: number;
  optionsWithValue?: ReadonlySet<string>;
}): number | null {
  let afterDoubleDash = false;
  for (let i = params.startIndex; i < params.argv.length; i += 1) {
    const token = params.argv[i] ?? "";
    if (afterDoubleDash || !token || token !== token.trim()) {
      return i;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-") {
      return null;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && params.optionsWithValue?.has(token)) {
        i += 1;
      }
      continue;
    }
    return i;
  }
  return null;
}

async function resolveGenericInterpreterScriptOperand(params: {
  argv: string[];
  cwd: string | undefined;
}): Promise<{ argvIndex: number; filePath: string } | "command-text" | null> {
  const pythonEntry = resolvePythonEntry(params.argv);
  if (pythonEntry === null || pythonEntry === "command-text") {
    return pythonEntry;
  }
  let afterDoubleDash = pythonEntry !== undefined;
  let script: { argvIndex: number; filePath: string } | null = null;
  for (let i = pythonEntry ?? 1; i < params.argv.length; i += 1) {
    const token = params.argv[i] ?? "";
    if (
      !script &&
      (!token || token !== token.trim()) &&
      !(await resolvesToExistingFile(token, params.cwd))
    ) {
      if (!afterDoubleDash && detectInlineEvalArgv(params.argv.slice(0, i))) {
        continue;
      }
      return null;
    }
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token === "-") {
      return null;
    }
    if ((!afterDoubleDash || (pythonEntry !== undefined && script)) && token.startsWith("-")) {
      continue;
    }
    const filePath = resolveExecFilePath(token, params.cwd);
    if (await resolvesToExistingFile(filePath, params.cwd)) {
      if (script) {
        return null;
      }
      script = { argvIndex: i, filePath };
    } else if (i === pythonEntry) {
      return null;
    }
  }
  return script;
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

function isCommandTextBoundInterpreterInvocation(argv: string[], executable: string): boolean {
  if (POSIX_SHELL_WRAPPERS.has(executable)) {
    return false;
  }
  if (
    argv.length === 2 &&
    ["--help", "--version", "-h", "-v"].includes(argv[1]?.trim().toLowerCase() ?? "")
  ) {
    return true;
  }
  if (
    isNodeInterpreter(executable) ||
    PYTHON_EXECUTABLE.test(executable) ||
    (executable === "ruby" && hasRubyUnsafeApprovalFlag(argv)) ||
    (executable === "perl" && hasPerlUnsafeApprovalFlag(argv))
  ) {
    return false;
  }
  return Boolean(detectInlineEvalArgv(argv));
}

function resolvePythonEntry(
  argv: string[],
  login = false,
): number | "command-text" | null | undefined {
  if (!PYTHON_EXECUTABLE.test(normalizeExecutableToken(argv[0] ?? ""))) {
    return undefined;
  }
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    if (["--version", "--help", "--help-env", "--help-xoptions", "--help-all"].includes(arg)) {
      return login ? "command-text" : null;
    }
    if (arg === "--check-hash-based-pycs") {
      index++;
      continue;
    }
    if (arg === "--") {
      return index + 1;
    }
    if (!arg.startsWith("-")) {
      return index;
    }
    if (arg === "-") {
      return null;
    }
    const mode = arg.slice(1).replace(/^[bBdEiIOPqRsSuvx]+/u, "");
    if (mode.startsWith("X") || mode.startsWith("W")) {
      if (mode.length === 1) {
        index++;
      }
    } else if (mode.startsWith("c") || (login && mode.startsWith("m"))) {
      const hasValue = mode === "c" ? index + 1 < argv.length : Boolean(argv[index + 1]);
      return mode.length > 1 || hasValue ? "command-text" : null;
    } else if (mode) {
      return login && /^[hV?]/u.test(mode) ? "command-text" : null;
    }
  }
  return null;
}

function scriptRunnerFamily(executable: string): string | undefined {
  if (isNodeInterpreter(executable)) {
    return "node";
  }
  if (PYTHON_EXECUTABLE.test(executable)) {
    return "python";
  }
  if (
    GENERIC_MUTABLE_SCRIPT_RUNNERS.has(executable) ||
    OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(executable)
  ) {
    return executable;
  }
  return isInterpreterLikeSafeBin(executable)
    ? executable.replace(/\d+(?:\.\d+)?$/u, "")
    : undefined;
}

async function resolveDirectScriptExecutableIndex(
  unwrapped: { argv: string[]; baseIndex: number },
  cwd: string | undefined,
): Promise<number | null> {
  const executable = unwrapped.argv[0] ?? "";
  if (
    PACKAGE_MANAGER_EXECUTABLES.has(normalizeExecutableToken(executable)) ||
    !looksLikeExplicitPathToken(executable) ||
    !(await resolvesToExistingFile(executable, cwd))
  ) {
    return null;
  }
  const resolvedPath = resolveExecFilePath(executable, cwd);
  return (await pathLooksMutableForShellPayload(resolvedPath)) ? unwrapped.baseIndex : null;
}

async function resolveMutableFileOperand(
  argv: string[],
  cwd: string | undefined,
  env?: NodeJS.ProcessEnv,
  unwrapped = unwrapArgvForMutableOperand(argv),
): Promise<
  | ShellFileOperand
  | "unsupported-forwarding"
  | "command-text"
  | "startup"
  | "unknown-option"
  | "additional-load"
> {
  const executable = normalizeExecutableToken(unwrapped.argv[0] ?? "");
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
    const operand = await resolvePosixShellFileBinding(unwrapped.argv, executable, cwd, env);
    if (!operand || operand === "unstable") {
      return operand;
    }
    const argvIndex = unwrapped.baseIndex + operand.argvIndex;
    if (!("exactTail" in operand)) {
      return { argvIndex, filePath: operand.filePath };
    }
    const startup = hasPosixShellStartupBeforeInlineCommand(unwrapped.argv);
    if (startup && !path.isAbsolute(argv[argvIndex] ?? "")) {
      return "unsupported-forwarding";
    }
    const mutable = await pathLooksMutableForShellPayload(operand.filePath);
    const executableOperand = mutable ? { argvIndex, filePath: operand.filePath } : null;
    const forwarded = argv.slice(argvIndex);
    const plan = resolveExecWrapperTrustPlan(forwarded);
    const target = normalizeExecutableToken(plan.argv[0] ?? "");
    if (
      !plan.dispatchChain ||
      isDispatchLauncher(target) ||
      POSIX_SHELL_WRAPPERS.has(target) ||
      unwrapKnownPackageManagerExecInvocation(plan.argv)
    ) {
      return "unsupported-forwarding";
    }
    if (forwarded.length === 1) {
      return executableOperand;
    }
    let physical: string | undefined;
    for (const [index, [token]] of plan.dispatchChain.entries()) {
      const file = index === 0 ? operand.filePath : token;
      if (
        !file ||
        (index > 0 && (!path.isAbsolute(file) || (await pathLooksMutableForShellPayload(file))))
      ) {
        return "unsupported-forwarding";
      }
      physical = await resolveExecutableRealPath(file);
      const wrapper = plan.wrapperChain[index];
      if (
        wrapper &&
        (!physical ||
          path.basename(physical) !== wrapper ||
          (index === 0 && mutable && (await pathLooksMutableForShellPayload(physical))))
      ) {
        return "unsupported-forwarding";
      }
    }
    const receiver = normalizeExecutableToken(physical ?? "");
    const family = scriptRunnerFamily(target);
    if (
      !physical ||
      POSIX_SHELL_WRAPPERS.has(receiver) ||
      isDispatchLauncher(physical) ||
      family !== scriptRunnerFamily(receiver)
    ) {
      return "unsupported-forwarding";
    }
    if (!family && plan.wrapperChain.length === 0) {
      return executableOperand;
    }
    if (!operand.exactTail) {
      return "unstable";
    }
    const flag = plan.argv[1];
    const inline =
      flag?.startsWith("-") &&
      detectInterpreterInlineEvalArgv(plan.argv.slice(0, 2))?.flag === flag;
    const script = await resolveSystemRunMutableFileOperandTarget({
      argv: forwarded,
      cwd,
      env,
      shellCommand: null,
      allowCommandTextBinding: inline || plan.argv.length === 2,
    });
    if (!script.ok) {
      return "unsupported-forwarding";
    }
    const { argvIndex: index, programFile, filePath } = script;
    if (index === null) {
      return executableOperand;
    }
    return mutable || (startup && !path.isAbsolute(programFile ?? forwarded[index] ?? ""))
      ? "unsupported-forwarding"
      : { argvIndex: argvIndex + index, filePath, programFile };
  }
  const powerShell = process.platform !== "win32" && POWERSHELL_WRAPPERS.has(executable);
  if (isNodeInterpreter(executable) || powerShell) {
    const file = powerShell ? resolvePowerShellFileInvocation(unwrapped.argv) : null;
    if (file?.hasStartup) {
      return "startup";
    }
    const entry = powerShell ? file : resolveNodeEntry(unwrapped.argv);
    if (!entry || typeof entry === "string") {
      return entry;
    }
    return {
      argvIndex: unwrapped.baseIndex + entry.argvIndex,
      filePath: resolveExecFilePath(
        unwrapped.argv[entry.argvIndex] ?? "",
        cwd,
        powerShell ? "powershell" : "lexical",
      ),
    };
  }
  if (MUTABLE_ARGV1_INTERPRETER_PATTERNS.some((pattern) => pattern.test(executable))) {
    const operand = unwrapped.argv[1];
    if (operand !== undefined && !operand.startsWith("-")) {
      return { argvIndex: unwrapped.baseIndex + 1 };
    }
  }
  if (executable === "bun") {
    const bunIndex = await resolveBunScriptOperandIndex({
      argv: unwrapped.argv,
      cwd,
    });
    if (bunIndex !== null) {
      return { argvIndex: unwrapped.baseIndex + bunIndex };
    }
  }
  if (executable === "deno") {
    const denoIndex = await resolveDenoRunScriptOperandIndex({
      argv: unwrapped.argv,
      cwd,
    });
    if (denoIndex !== null) {
      return { argvIndex: unwrapped.baseIndex + denoIndex };
    }
  }
  if (executable === "ruby" && hasRubyUnsafeApprovalFlag(unwrapped.argv)) {
    return null;
  }
  if (executable === "perl" && hasPerlUnsafeApprovalFlag(unwrapped.argv)) {
    return null;
  }
  if (!scriptRunnerFamily(executable)) {
    const argvIndex = await resolveDirectScriptExecutableIndex(unwrapped, cwd);
    return argvIndex === null ? null : { argvIndex };
  }
  const script = await resolveGenericInterpreterScriptOperand({
    argv: unwrapped.argv,
    cwd,
  });
  if (script === "command-text") {
    return script;
  }
  if (script && POWERSHELL_WRAPPERS.has(executable)) {
    const file = resolvePowerShellFileInvocation(unwrapped.argv);
    const matchesInvocation = file
      ? file.argvIndex === script.argvIndex
      : extractShellWrapperInlineCommand(unwrapped.argv) !== null;
    if (!matchesInvocation) {
      return null;
    }
  }
  return script && { ...script, argvIndex: unwrapped.baseIndex + script.argvIndex };
}

async function hasUnboundShellScript(command: string, cwd: string | undefined): Promise<boolean> {
  const parsed = await explainShellCommand(command).catch(() => null);
  if (!parsed?.ok) {
    return true;
  }
  const [wrapper] = parsed.topLevelCommands;
  if (
    wrapper &&
    parsed.topLevelCommands.length === 1 &&
    isPosixScriptShell(wrapper.argv[0] ?? "") &&
    parseShellPositionalCarrier(extractBindableShellWrapperInlineCommand(wrapper.argv) ?? "") &&
    hasLiteralShellWords({ raw: command, argv: wrapper.argv })
  ) {
    return false;
  }
  if (parsed.risks.some((risk) => risk.kind === "dynamic-executable")) {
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
    if (
      hasUnstableShellTarget(step.argv, step.expansionIndices?.[0]) ||
      target.blockedCommand === "unbound" ||
      target.unboundLauncher
    ) {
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
export const UNSTABLE_SHELL_TARGET =
  "SYSTEM_RUN_DENIED: shell expansion can change which command or script runs";
export const UNSTABLE_SCRIPT_OPERAND =
  "SYSTEM_RUN_DENIED: approval requires a stable script operand";

function hasUnstableShellTarget(argv: string[], firstExpansion?: number): boolean {
  return (
    firstExpansion !== undefined &&
    isShellWrapperInvocation(argv) &&
    !extractShellWrapperInlineCommand(argv.slice(0, firstExpansion))
  );
}

async function shellPayloadNeedsStableBinding(
  shellCommand: string,
  cwd: string | undefined,
  shellExecutable: string,
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  const needsLiteralCheck =
    /[;&|<>]/u.test(shellCommand) ||
    (/[\r\n]/u.test(shellCommand) && hasTopLevelShellControlOperator(shellCommand));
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
      SHELL_CODE_BUILTINS.has(firstToken) ||
      ["let", "declare", "typeset", "export", "readonly", "local", "!", "coproc"].includes(
        firstToken,
      )
    ) {
      return true;
    }
    argv = plan.argv;
  }
  return await shellStepNeedsStableBinding(argv, cwd, undefined, env);
}

async function shellStepNeedsStableBinding(
  argv: string[],
  cwd: string | undefined,
  unwrapped = unwrapArgvForMutableOperand(argv),
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  const firstToken = readTrimmedArgToken(argv, 0);
  const raw = unwrapped.argv[0] ?? "";
  if (
    firstToken === "." ||
    firstToken === "source" ||
    (looksLikeExplicitPathToken(raw) && (await isAmbiguousShellScriptPath(raw, cwd))) ||
    (await requiresStableInterpreterBinding(argv, cwd, unwrapped)) ||
    (await resolveMutableFileOperand(argv, cwd, env, unwrapped)) !== null
  ) {
    return true;
  }
  if (!(await resolvesToExistingFile(firstToken, cwd))) {
    return false;
  }
  if (!path.isAbsolute(firstToken)) {
    return true;
  }
  const resolvedPath = resolveExecFilePath(firstToken, cwd);
  if (await pathLooksMutableForShellPayload(resolvedPath)) {
    return true;
  }
  return await isLikelyScriptLikePath(resolvedPath);
}

async function requiresStableInterpreterBinding(
  argv: string[],
  cwd: string | undefined,
  unwrapped: ReturnType<typeof unwrapArgvForMutableOperand>,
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
  const executable = normalizeExecutableToken(unwrapped.argv[0] ?? "");
  return (
    Boolean(executable) &&
    !POSIX_SHELL_WRAPPERS.has(executable) &&
    scriptRunnerFamily(executable) !== undefined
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
        return (await resolveMutableFileOperand(argv.slice(idx + 1), cwd)) !== null;
      }
      idx += 1;
      continue;
    }
    if (!token.startsWith("-")) {
      if (afterDlx) {
        return (await resolveMutableFileOperand(argv.slice(idx), cwd)) !== null;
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
  requiresReview?: true;
};

export const UNBOUND_INTERPRETER = {
  ok: false,
  reason: "unsupported-command-shape",
  message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
} as const;

export const MISSING_LAUNCHER = {
  ok: false,
  message:
    "SYSTEM_RUN_DENIED: OpenClaw couldn't find the launcher. Retry with the correct launcher path. Run the program directly only if it has the same effect.",
} as const;

export const PROGRAM_SEARCH_DENIED = {
  ok: false,
  message:
    "SYSTEM_RUN_DENIED: approval cannot verify AWKPATH. Use an explicit path such as -f ./rules.awk.",
} as const;

export async function resolveSystemRunMutableFileOperandTarget(params: {
  firstExpansion?: number;
  allowCommandTextBinding?: boolean | "login";
  argv: string[];
  env?: NodeJS.ProcessEnv;
  cwd: string | undefined;
  shellCommand: string | null;
  parsedPayload?: boolean;
  expansions?: ReadonlySet<number>;
}): Promise<
  | { ok: true; argvIndex: number | null; programFile?: string; filePath?: string }
  | SystemRunBindingFailure
> {
  const unwrapped = unwrapArgvForMutableOperand(params.argv);
  if (unwrapped.uncertainCwd) {
    return { ok: false, message: APPROVAL_DISPATCH_CWD_MESSAGE };
  }
  let mutableLauncher: { argvIndex: number; filePath: string } | undefined;
  if (process.platform !== "win32") {
    for (const { name, argvIndex } of unwrapped.launchers) {
      const launcher = dispatchLauncherName(name);
      if (!launcher) {
        continue;
      }
      const { resolvedPath, resolvedRealPath } = await resolveLiteralExecutable(name, {
        cwd: params.cwd,
        env: params.env,
        useCache: false,
      });
      if (!resolvedPath || !resolvedRealPath) {
        return MISSING_LAUNCHER;
      }
      if (dispatchLauncherName(resolvedRealPath) !== launcher) {
        return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
      }
      if (!mutableLauncher && (await pathLooksMutableForShellPayload(resolvedPath))) {
        if (params.argv[argvIndex] !== name) {
          return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
        }
        mutableLauncher = { argvIndex, filePath: resolvedPath };
      }
    }
  }
  const executable = normalizeExecutableToken(unwrapped.argv[0] ?? "");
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
  if (
    hasUnbindableRuntimeApprovalOption({
      argv: unwrapped.argv,
      executable,
    })
  ) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind runtime code-loading or cwd options",
    };
  }
  if (unwrapped.unboundLauncher) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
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
  const program = resolveProgramFile(unwrapped.argv, executable, {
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
    if (typeof program === "string" || unwrapped.opaqueMultiplexerSeen) {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval requires a single verifiable program file",
      };
    }
    return { ok: true, argvIndex: unwrapped.baseIndex + program.index, programFile: program.file };
  }
  if (params.allowCommandTextBinding === "login") {
    const plan = resolveExecWrapperTrustPlan(params.argv);
    if (plan.dispatchChain && resolvePythonEntry(plan.argv, true) === "command-text") {
      return { ok: true, argvIndex: null };
    }
  }
  const operand = await resolveMutableFileOperand(params.argv, params.cwd, params.env, unwrapped);
  if (operand === "additional-load" || operand === "unknown-option") {
    return {
      ok: false,
      requiresReview: true,
      reason: "unsupported-command-shape",
      message:
        operand === "additional-load"
          ? "SYSTEM_RUN_DENIED: approval cannot safely bind additional Node code. Retry with the script alone."
          : "SYSTEM_RUN_DENIED: approval cannot safely identify the Node script. Retry with node and the script path without unknown options.",
    };
  }
  if (operand === "startup") {
    return {
      ok: false,
      message:
        "SYSTEM_RUN_DENIED: approval cannot safely bind shell startup files for PowerShell. Profiles or additional startup files may run. If only the script is needed, retry with pwsh -NoProfile -File ./job.ps1 without configuration or settings switches.",
    };
  }
  if (operand === "unsupported-forwarding") {
    return {
      ok: false,
      reason: "unsupported-command-shape",
      message:
        "SYSTEM_RUN_DENIED: approval cannot bind this forwarded command. Pass the interpreter and script directly as separate arguments without the forwarding shell.",
    };
  }
  if (
    operand === "unstable" ||
    (operand === null && hasUnstableShellTarget(params.argv, params.firstExpansion))
  ) {
    return { ok: false, message: UNSTABLE_SHELL_TARGET };
  }
  if (operand === null || operand === "command-text") {
    const shellCommand =
      params.shellCommand ??
      (!params.parsedPayload &&
      (!isLiteralShellWrapperExecutable(unwrapped.argv[0] ?? "") ||
        (POSIX_PARSEABLE_SHELL_WRAPPERS.has(executable) &&
          !hasPosixShellStartupBeforeInlineCommand(unwrapped.argv)))
        ? extractShellWrapperInlineCommand(unwrapped.argv)
        : null);
    const unbound =
      shellCommand === null
        ? await requiresStableInterpreterBinding(params.argv, params.cwd, unwrapped)
        : unwrapped.opaqueMultiplexerSeen ||
          (await shellPayloadNeedsStableBinding(shellCommand, params.cwd, executable, params.env));
    if (unbound) {
      if (
        params.allowCommandTextBinding &&
        (operand === "command-text" ||
          isCommandTextBoundInterpreterInvocation(unwrapped.argv, executable))
      ) {
        return { ok: true, argvIndex: null };
      }
      return {
        ok: false,
        reason: "unsupported-command-shape",
        message:
          "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command. Retry the executable directly by absolute path with an explicit working directory.",
      };
    }
    return { ok: true, ...(mutableLauncher ?? { argvIndex: null }) };
  }
  const { argvIndex } = operand;
  const rawOperand = operand.programFile ?? params.argv[argvIndex];
  if (
    !rawOperand?.trim() ||
    (params.firstExpansion !== undefined && params.firstExpansion <= argvIndex) ||
    (!operand.filePath &&
      POSIX_SHELL_WRAPPERS.has(executable) &&
      (await isAmbiguousShellScriptPath(rawOperand, params.cwd)))
  ) {
    return {
      ok: false,
      ...(isNodeInterpreter(executable) ? { requiresReview: true } : {}),
      message: UNSTABLE_SCRIPT_OPERAND,
    };
  }
  return { ok: true, ...operand };
}
