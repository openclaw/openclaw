import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeNullableString,
} from "@openclaw/normalization-core/string-coerce";
import { hasTopLevelShellControlOperator, splitShellArgs } from "../utils/shell-argv.js";
import { resolveProgramFile } from "./command-analysis/inline-eval.js";
import { detectInlineEvalArgv } from "./command-analysis/risks.js";
import { isEnvAssignmentToken } from "./command-carriers.js";
import { explainShellCommand } from "./command-explainer/extract.js";
import {
  MAX_DISPATCH_INSPECTION_DEPTH,
  MAX_DISPATCH_WRAPPER_DEPTH,
  inspectDispatchInvocation,
} from "./dispatch-wrapper-resolution.js";
import { hasBlockingRisk } from "./exec-authorization-risks.js";
import { isPosixScriptShell, resolveCommandResolutionFromArgv } from "./exec-command-resolution.js";
import { isInterpreterLikeSafeBin } from "./exec-safe-bin-runtime-policy.js";
import {
  POSIX_PARSEABLE_SHELL_WRAPPERS,
  POSIX_SHELL_WRAPPERS,
  normalizeExecutableToken,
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
import { extractShellWrapperInlineCommand } from "./shell-wrapper-resolution.js";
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
  hasUnbindableRuntimeApprovalOption,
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

const PYTHON_EXECUTABLE = /^python(?:\d+(?:\.\d+)*)?$/;
const PHP_EXECUTABLE = /^php(?:\d+(?:\.\d+)?)?$/;
const PYTHON_VALUE_OPTIONS = new Set(["-W", "-X", "--check-hash-based-pycs"]);

const MUTABLE_ARGV1_INTERPRETER_PATTERNS = [
  /^(?:node|nodejs)$/,
  /^perl$/,
  PHP_EXECUTABLE,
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
export const APPROVAL_UNBOUND_LAUNCHER_MESSAGE =
  "SYSTEM_RUN_DENIED: approval cannot verify the shell launcher or its environment. Retry the executable directly by absolute path with an explicit working directory. No approval request was created.";

function readTrimmedArgToken(argv: readonly string[], index: number): string {
  return normalizeNullableString(argv[index]) ?? "";
}

export function unwrapArgvForMutableOperand(argv: string[]) {
  let current = argv;
  let baseIndex = 0;
  let opaqueMultiplexerSeen = false;
  let uncertainCwd = false;
  let unboundLauncher = false;
  let unboundPosix = false;
  let packageManagerExec = false;
  let unboundLookup = false;
  let changedLookup = false;
  let ambiguousUtility = false;
  const launchers: string[] = [];
  const dispatches: { wrapper: string; index: number; childIndex?: number; file?: string }[] = [];
  for (let depth = 0; ; depth++) {
    let next: string[] | null;
    const dispatch = inspectDispatchInvocation(current, depth);
    let childIndex: number | undefined;
    if (dispatch) {
      if (dispatch.command) {
        const offset = dispatch.env
          ? dispatch.env.prelude?.literalCommandIndex
          : current.length - dispatch.command.length;
        if (offset === undefined) {
          ambiguousUtility = true;
          break;
        }
        childIndex = baseIndex + offset;
      }
      dispatches.push({
        wrapper: dispatch.wrapper,
        index: baseIndex,
        childIndex,
        file: dispatch.file,
      });
      if (dispatch.ambiguousUtility && !dispatch.env) {
        ambiguousUtility = true;
        break;
      }
    }
    if (dispatch?.env) {
      const invocation = dispatch.env;
      uncertainCwd ||= invocation.uncertainCwd;
      const { prelude } = invocation;
      if (!prelude || !dispatch.command) {
        break;
      }
      next = dispatch.command;
      if (prelude.usesModifiers) {
        unboundLauncher ||= prelude.splitArgv !== undefined;
        const modifiers = current.slice(current[1] === "--" ? 2 : 1, prelude.commandIndex);
        unboundPosix ||=
          !modifiers.every(isLookupPreservingAssignment) ||
          (!isPosixScriptShell(next[0] ?? "") && !resolveExecWrapperTrustPlan(next).dispatchChain);
        changedLookup ||= Boolean(invocation.changesLookup);
      }
    } else if (dispatch?.command) {
      next = dispatch.command;
    } else {
      const wrapper = unwrapKnownShellMultiplexerInvocation(current);
      if (wrapper.kind === "unwrapped") {
        opaqueMultiplexerSeen ||= OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(wrapper.wrapper);
        next = wrapper.argv;
      } else {
        next = unwrapKnownPackageManagerExecInvocation(current);
        packageManagerExec ||= next !== null;
      }
    }
    if (!next) {
      break;
    }
    if (depth >= MAX_DISPATCH_INSPECTION_DEPTH) {
      ambiguousUtility = true;
      break;
    }
    launchers.push(current[0] ?? "");
    unboundLauncher ||= depth >= MAX_DISPATCH_WRAPPER_DEPTH || next[0] !== next[0]?.trim();
    unboundLookup ||= changedLookup && !(next[0] ?? "").includes(path.sep);
    baseIndex = childIndex ?? baseIndex + current.length - next.length;
    current = next;
  }
  const powerShell = resolvePowerShellInvocation(current);
  const fileWrapper = dispatches.some(
    ({ wrapper }) => wrapper === "flock" || wrapper === "time" || wrapper === "timeout",
  );
  const inspectedPayload =
    fileWrapper &&
    isPosixScriptShell(current[0] ?? "") &&
    current.every((arg, offset) => argv[baseIndex + offset] === arg)
      ? extractShellWrapperInlineCommand(current)
      : null;
  return {
    argv: current,
    baseIndex,
    packageManagerExec,
    opaqueMultiplexerSeen,
    uncertainCwd,
    unboundLookup,
    unboundLauncher:
      ambiguousUtility ||
      (fileWrapper && unboundLookup) ||
      ((unboundLauncher || unboundPosix) && isPosixScriptShell(current[0] ?? "")) ||
      ((unboundLauncher || packageManagerExec || unboundLookup) && powerShell?.kind === "file"),
    powerShell,
    launchers,
    dispatches,
    fileWrapper,
    inspectedPayload,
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

async function resolveGenericInterpreterScriptOperandIndex(params: {
  argv: string[];
  cwd: string | undefined;
  optionsWithValue?: ReadonlySet<string>;
  optionsWithFileValue?: ReadonlySet<string>;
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
      if (params.optionsWithValue?.has(token)) {
        i += 1;
        continue;
      }
      const option = parseInlineOptionToken(token);
      const flag = option.name;
      const inlineValue = option.hasInlineValue ? option.inlineValue : undefined;
      if (params.optionsWithFileValue?.has(normalizeLowercaseStringOrEmpty(flag))) {
        if (inlineValue && (await resolvesToExistingFile(inlineValue, params.cwd))) {
          return null;
        }
        const nextToken = readTrimmedArgToken(params.argv, i + 1);
        if (!inlineValue && nextToken && (await resolvesToExistingFile(nextToken, params.cwd))) {
          return null;
        }
      }
      continue;
    }
    if (await resolvesToExistingFile(token, params.cwd)) {
      hits.push(i);
    }
  }
  return hits.length === 1 ? expectDefined(hits[0], "hits entry at 0") : null;
}

function resolvePhpFileOption(argv: string[]): ReturnType<typeof resolveProgramFile> {
  let selected: { index: number; file: string } | null = null;
  let ambiguous = false;
  for (let index = 1; index < argv.length; index++) {
    const token = argv[index] ?? "";
    if (!token.startsWith("-") || token === "--" || token === "-") {
      break;
    }
    const flag = /^(?:--file(?==|$)|-[nqCHlsw]*f)/u.exec(token)?.[0];
    if (!flag) {
      ambiguous ||= !/^(?:-[nqCHlsw]+|--no-php-ini|--hide-args|--syntax-check|--strip)$/u.test(
        token,
      );
      continue;
    }
    if (selected || ambiguous) {
      return "ambiguous";
    }
    if (token === flag) {
      index++;
    }
    const file = token === flag ? argv[index] : token.slice(flag.length).replace(/^=/u, "");
    if (!file || file === "-") {
      return "ambiguous";
    }
    selected = { index, file };
  }
  return selected;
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

export function isSystemRunCommandTextBoundInterpreterInvocation(argv: string[]): boolean {
  const unwrapped = unwrapArgvForMutableOperand(argv);
  const executable = normalizeExecutableToken(unwrapped.argv[0] ?? "");
  if (POSIX_SHELL_WRAPPERS.has(executable)) {
    return false;
  }
  if (
    (executable === "node" || executable === "nodejs") &&
    hasNodeFileLoadingOption(unwrapped.argv)
  ) {
    return false;
  }
  if (
    (executable === "ruby" && hasRubyUnsafeApprovalFlag(unwrapped.argv)) ||
    (executable === "perl" && hasPerlUnsafeApprovalFlag(unwrapped.argv))
  ) {
    return false;
  }
  if (detectInlineEvalArgv(unwrapped.argv)) {
    return true;
  }
  return isInformationalInvocation(unwrapped.argv);
}

function isMutableScriptRunner(executable: string): boolean {
  return (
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
): Promise<number | null> {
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
    const operand = resolvePosixShellScriptOperand(unwrapped.argv, executable);
    return operand === null ? null : unwrapped.baseIndex + operand.index;
  }
  if (MUTABLE_ARGV1_INTERPRETER_PATTERNS.some((pattern) => pattern.test(executable))) {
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
  if (executable === "perl" && hasPerlUnsafeApprovalFlag(unwrapped.argv)) {
    return null;
  }
  if (!isMutableScriptRunner(executable)) {
    return await resolveDirectScriptExecutableIndex(unwrapped, cwd);
  }
  const genericIndex = await resolveGenericInterpreterScriptOperandIndex({
    argv: unwrapped.argv,
    cwd,
    optionsWithValue: PYTHON_EXECUTABLE.test(executable) ? PYTHON_VALUE_OPTIONS : undefined,
    optionsWithFileValue:
      executable === "node" || executable === "nodejs" ? NODE_OPTIONS_WITH_FILE_VALUE : undefined,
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
    if (target.blockedCommand === "unbound" || target.unboundLauncher) {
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

export async function resolveSystemRunMutableFileOperandTarget(
  params: {
    argv: string[];
    env?: NodeJS.ProcessEnv;
    cwd: string | undefined;
    shellCommand: string | null;
    parsedPayload?: boolean;
    expansions?: ReadonlySet<number>;
  },
  unwrapped = unwrapArgvForMutableOperand(params.argv),
): Promise<
  | {
      ok: true;
      argvIndex: number | null;
      programFile?: string;
      powerShellFile?: string;
      powerShellReceiver?: string;
      consoleFile?: { argvIndex: number; token: string };
    }
  | SystemRunBindingFailure
> {
  if (unwrapped.uncertainCwd) {
    return {
      ok: false,
      message:
        "SYSTEM_RUN_DENIED: approval cannot safely bind dispatch cwd options. Retry the executable directly by absolute path with an explicit working directory.",
    };
  }
  const name = normalizeExecutableToken(unwrapped.argv[0] ?? "");
  const executable = PHP_EXECUTABLE.test(name) ? "php" : name;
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
      ? resolvePhpFileOption(unwrapped.argv)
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
    if (typeof program === "string" || unwrapped.opaqueMultiplexerSeen) {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval requires a single verifiable program file",
      };
    }
    return { ok: true, argvIndex: unwrapped.baseIndex + program.index, programFile: program.file };
  }
  const argvIndex = await resolveMutableFileOperandIndex(params.argv, params.cwd, unwrapped);
  if (argvIndex === null) {
    const unbound =
      params.shellCommand === null
        ? await requiresStableInterpreterBinding(params.argv, params.cwd, unwrapped)
        : unwrapped.opaqueMultiplexerSeen ||
          (await shellPayloadNeedsStableBinding(params.shellCommand, params.cwd, executable));
    if (unbound) {
      return {
        ok: false,
        reason: "unsupported-command-shape",
        message:
          "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command. Retry the executable directly by absolute path with an explicit working directory.",
      };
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
  return { ok: true, argvIndex };
}
