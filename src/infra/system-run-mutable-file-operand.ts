import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeNullableString,
} from "@openclaw/normalization-core/string-coerce";
import { splitShellArgs } from "../utils/shell-argv.js";
import { resolveProgramFile } from "./command-analysis/inline-eval.js";
import { detectInlineEvalArgv } from "./command-analysis/risks.js";
import { isEnvAssignmentToken } from "./command-carriers.js";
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
  resolvePosixShellScriptOperandIndex,
} from "./system-run-shell-file-operand.js";

const PACKAGE_MANAGER_EXECUTABLES = new Set(["corepack", "npm", "npx", "pnpm", "yarn"]);

const PYTHON_EXECUTABLE = /^python(?:\d+(?:\.\d+)*)?$/;
const PYTHON_VALUE_OPTIONS = new Set(["-W", "-X", "--check-hash-based-pycs"]);

const MUTABLE_ARGV1_INTERPRETER_PATTERNS = [
  /^(?:node|nodejs)$/,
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

function readTrimmedArgToken(argv: readonly string[], index: number): string {
  return normalizeNullableString(argv[index]) ?? "";
}

function unwrapArgvForMutableOperand(argv: string[]): {
  argv: string[];
  baseIndex: number;
  opaqueMultiplexerSeen: boolean;
} {
  let current = argv;
  let baseIndex = 0;
  let opaqueMultiplexerSeen = false;
  while (true) {
    let next: string[] | null;
    const dispatchUnwrap = unwrapKnownDispatchWrapperInvocation(current);
    if (dispatchUnwrap.kind === "unwrapped") {
      next = dispatchUnwrap.argv;
    } else {
      const shellMultiplexerUnwrap = unwrapKnownShellMultiplexerInvocation(current);
      if (shellMultiplexerUnwrap.kind === "unwrapped") {
        if (OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(shellMultiplexerUnwrap.wrapper)) {
          opaqueMultiplexerSeen = true;
        }
        next = shellMultiplexerUnwrap.argv;
      } else {
        next = unwrapKnownPackageManagerExecInvocation(current);
      }
    }
    if (!next) {
      return { argv: current, baseIndex, opaqueMultiplexerSeen };
    }
    baseIndex += current.length - next.length;
    current = next;
  }
}

function hasDispatchCwdOption(argv: string[]): boolean {
  if (normalizeExecutableToken(argv[0] ?? "") !== "env") {
    return false;
  }
  for (const token of argv.slice(1)) {
    const normalized = token.trim().toLowerCase();
    if (
      normalized === "-c" ||
      normalized.startsWith("-c=") ||
      normalized === "--chdir" ||
      normalized.startsWith("--chdir=")
    ) {
      return true;
    }
    if (!normalized.startsWith("-") && !normalized.includes("=")) {
      return false;
    }
  }
  return false;
}

export function unwrapSystemRunMutableFileOperandArgv(argv: string[]): string[] {
  return unwrapArgvForMutableOperand(argv).argv;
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
  return (
    unwrapped.argv.length === 2 &&
    ["--help", "--version", "-h", "-v"].includes(unwrapped.argv[1]?.trim().toLowerCase() ?? "")
  );
}

function isMutableScriptRunner(executable: string): boolean {
  return (
    GENERIC_MUTABLE_SCRIPT_RUNNERS.has(executable) ||
    OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(executable) ||
    isInterpreterLikeSafeBin(executable)
  );
}

async function resolveDirectScriptExecutableIndex(params: {
  argv: string[];
  cwd: string | undefined;
}): Promise<number | null> {
  const unwrapped = unwrapArgvForMutableOperand(params.argv);
  const executable = readTrimmedArgToken(unwrapped.argv, 0);
  if (
    PACKAGE_MANAGER_EXECUTABLES.has(normalizeExecutableToken(executable)) ||
    !looksLikeExplicitPathToken(executable) ||
    !(await resolvesToExistingFile(executable, params.cwd))
  ) {
    return null;
  }
  const resolvedPath = path.resolve(params.cwd ?? process.cwd(), executable);
  return (await pathLooksMutableForShellPayload(resolvedPath)) ? unwrapped.baseIndex : null;
}

async function resolveMutableFileOperandIndex(
  argv: string[],
  cwd: string | undefined,
): Promise<number | null> {
  const unwrapped = unwrapArgvForMutableOperand(argv);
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
    const shellIndex = resolvePosixShellScriptOperandIndex(unwrapped.argv, executable);
    return shellIndex === null ? null : unwrapped.baseIndex + shellIndex;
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
    return await resolveDirectScriptExecutableIndex({ argv, cwd });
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

async function shellPayloadNeedsStableBinding(
  shellCommand: string,
  cwd: string | undefined,
  shellExecutable: string,
): Promise<boolean> {
  const needsLiteralCheck = /[;&|<>]/u.test(shellCommand);
  if (needsLiteralCheck && shellExecutable !== "sh") {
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
  if (
    (await resolveMutableFileOperandIndex(argv, cwd)) !== null ||
    (await requiresStableInterpreterApprovalBindingWithShellCommand({
      argv,
      cwd,
      shellCommand: null,
    }))
  ) {
    return true;
  }
  const firstToken = readTrimmedArgToken(argv, 0);
  if (firstToken === "." || firstToken === "source") {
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

async function requiresStableInterpreterApprovalBindingWithShellCommand(params: {
  argv: string[];
  shellCommand: string | null;
  cwd: string | undefined;
}): Promise<boolean> {
  const unwrapped = unwrapArgvForMutableOperand(params.argv);
  if (unwrapped.opaqueMultiplexerSeen) {
    return true;
  }
  if (params.shellCommand !== null) {
    return await shellPayloadNeedsStableBinding(
      params.shellCommand,
      params.cwd,
      normalizeExecutableToken(unwrapped.argv[0] ?? ""),
    );
  }
  if (await pnpmDlxInvocationNeedsFailClosedBinding(params.argv, params.cwd)) {
    return true;
  }
  const directExecutable = readTrimmedArgToken(unwrapped.argv, 0);
  if (
    looksLikeExplicitPathToken(directExecutable) &&
    !(await resolvesToExistingFile(directExecutable, params.cwd))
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

export async function resolveSystemRunMutableFileOperandTarget(params: {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  cwd: string | undefined;
  shellCommand: string | null;
  parsedPayload?: boolean;
  expansions?: ReadonlySet<number>;
}): Promise<
  { ok: true; argvIndex: number | null; programFile?: string } | SystemRunBindingFailure
> {
  if (hasDispatchCwdOption(params.argv)) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind dispatch cwd options",
    };
  }
  const unwrapped = unwrapArgvForMutableOperand(params.argv);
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
  const program = resolveProgramFile(unwrapped.argv, executable, {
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
  const argvIndex = await resolveMutableFileOperandIndex(params.argv, params.cwd);
  if (argvIndex === null) {
    if (
      await requiresStableInterpreterApprovalBindingWithShellCommand({
        argv: params.argv,
        shellCommand: params.shellCommand,
        cwd: params.cwd,
      })
    ) {
      return UNBOUND_INTERPRETER;
    }
    return { ok: true, argvIndex: null };
  }
  const rawOperand = readTrimmedArgToken(params.argv, argvIndex);
  if (!rawOperand) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a stable script operand",
    };
  }
  return { ok: true, argvIndex };
}
