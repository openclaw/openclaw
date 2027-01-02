import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  normalizeNullableString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import { isSystemRunShellBuiltin, resolveOptionCarrier } from "../infra/command-carriers.js";
import {
  type DispatchInspection,
  inspectDispatchEnvironment,
  inspectDispatchInvocation,
} from "../infra/dispatch-wrapper-resolution.js";
import { maskExecApprovalCommand } from "../infra/exec-approval-command-display.js";
import { findExactCommandDurableExecApproval } from "../infra/exec-approvals-allow-always.js";
import {
  hasStableExecutableLookup,
  matchInvocation,
  resolveLiteralWindowsFileDispatch,
  changesShellDirectory,
} from "../infra/exec-approvals-allowlist.js";
import type {
  ExecAsk,
  ExecCommandSegment,
  SystemRunApprovalFileOperand,
  SystemRunApprovalPlan,
} from "../infra/exec-approvals.js";
import type { ExecAllowlistEntry } from "../infra/exec-approvals.types.js";
import {
  planShellAuthorization,
  type ExecAuthorizationCandidate,
  type ExecAuthorizationPlan,
} from "../infra/exec-authorization-plan.js";
import { renderBoundShellLaunchers } from "../infra/exec-authorization-render.js";
import { hasUnquotedShellExpansionSource } from "../infra/exec-authorization-risks.js";
import {
  type ShellLauncher,
  buildCwdBoundHashedArgPattern,
  hasPathSelector,
  isCwdBoundHashedArgPattern,
  isInstalledGitExecutable,
  isInstalledPowerShell,
  isPosixScriptShell,
  isShellApplet,
  isTrustedNodeLauncher,
  isTrustedSystemExecutable,
  isSystemLauncherTarget,
  isVerifiedShellApplet,
  matchAllowlist,
  matchesCwdBoundArgPattern,
  parseExecArgvToken,
  protectedEnvChildIdentity,
  realpathForExec,
  resolveCommandResolutionFromArgv,
  resolveExternalLauncher,
} from "../infra/exec-command-resolution.js";
import {
  DEFAULT_SAFE_BINS,
  SAFE_BIN_PROFILES,
  validateSafeBinArgv,
} from "../infra/exec-safe-bin-policy.js";
import {
  isBlockedShellWrapperCommand,
  isShellWrapperInvocation,
  normalizeExecutableToken,
  POWERSHELL_WRAPPERS,
  resolveShellWrapperTransportArgv,
  unwrapKnownShellMultiplexerInvocation,
} from "../infra/exec-wrapper-resolution.js";
import { resolveExecWrapperTrustPlan } from "../infra/exec-wrapper-trust-plan.js";
import {
  inspectHostExecEnvOverrides,
  sanitizeHostExecEnv,
  sanitizeSystemRunEnvOverrides,
} from "../infra/host-env-security.js";
import { resolveShellCommandLaunch } from "../infra/node-shell.js";
import {
  hasPosixLoginStartupBeforeScript,
  resolvePowerShellFileOperand,
} from "../infra/shell-inline-command.js";
import {
  resolvePreparedFileOperandSnapshot,
  revalidateSystemRunMutableFileBinding,
  type SystemRunMutableFileBinding,
} from "../infra/system-run-approval-binding.js";
import { formatExecCommand, resolveSystemRunCommandRequest } from "../infra/system-run-command.js";
import {
  type ApprovedCwdSnapshot,
  captureApprovedCwdSnapshot,
  APPROVAL_CWD_DRIFT_DENIED_MESSAGE,
  revalidateApprovedCwdSnapshot,
} from "../infra/system-run-cwd-binding.js";
import { snapshotFileOperandAtPath } from "../infra/system-run-file-snapshot.js";
import {
  APPROVAL_UNBOUND_LAUNCHER_MESSAGE,
  type SystemRunBindingFailure,
  unwrapArgvForMutableOperand,
} from "../infra/system-run-mutable-file-operand.js";
import {
  looksLikePathToken,
  pathLooksMutableForShellPayload,
  resolvesToExistingFile,
} from "../infra/system-run-mutable-file-policy.js";
import {
  hasLiteralShellWords,
  hasPosixShellCodeLoadingOption,
  isAmbiguousShellScriptPath,
  resolvePosixShellScriptOperand,
} from "../infra/system-run-shell-file-operand.js";
import { getWindowsCmdExePath } from "../infra/windows-install-roots.js";
import { resolveCommandEnv } from "../process/exec.js";
import { resolveWindowsCommandFromCwdOrPath } from "../process/windows-command.js";
import { carriesLoginPath } from "./invoke-run-command.js";
import {
  replacePosixShellInlineCommand,
  selectSystemRunShell,
} from "./invoke-system-run-allowlist.js";
import { preferMacAppExecHost } from "./runtime-manifest.js";

type SystemRunPrepareEnv =
  | {
      ok: true;
      env: Record<string, string>;
    }
  | {
      ok: false;
      message: string;
    };
export function buildEnvOverrideRejectionMessage(params: {
  rejectedOverrideBlockedKeys: string[];
  rejectedOverrideInvalidKeys: string[];
}): string {
  const details: string[] = [];
  if (params.rejectedOverrideBlockedKeys.length > 0) {
    details.push(`blocked override keys: ${params.rejectedOverrideBlockedKeys.join(", ")}`);
  }
  if (params.rejectedOverrideInvalidKeys.length > 0) {
    details.push(
      `invalid non-portable override keys: ${params.rejectedOverrideInvalidKeys.join(", ")}`,
    );
  }
  return `SYSTEM_RUN_DENIED: environment override rejected (${details.join("; ")})`;
}

export function getEnvAssignmentError(argv: string[]): string | undefined {
  const { assignmentKeys, incomplete } = inspectDispatchEnvironment(argv);
  return incomplete ? APPROVAL_UNBOUND_LAUNCHER_MESSAGE : checkAssignmentKeys(assignmentKeys);
}

function checkAssignmentKeys(assignments: string[]): string | undefined {
  if (!assignments.length) {
    return undefined;
  }
  const envAssignmentDiagnostics = inspectHostExecEnvOverrides({
    overrides: Object.fromEntries(assignments.map((key) => [key, "1"])),
    blockPathOverrides: true,
  });
  if (envAssignmentDiagnostics.rejectedOverrideBlockedKeys.length > 0) {
    const keys = envAssignmentDiagnostics.rejectedOverrideBlockedKeys;
    const guidance = keys.some((key) => key.toUpperCase() === "PYTHONPLATLIBDIR")
      ? " Remove the assignment and retry with a Python interpreter packaged for your library layout."
      : " Remove the listed assignments and retry.";
    return `SYSTEM_RUN_DENIED: command env assignment rejected (blocked env assignment keys: ${keys.join(", ")})${guidance}`;
  }
  return undefined;
}

function buildSystemRunPrepareCoverageEnv(params: {
  argv: string[];
  env?: Record<string, string> | null;
}): SystemRunPrepareEnv {
  const diagnostics = inspectHostExecEnvOverrides({
    overrides: params.env ?? undefined,
    blockPathOverrides: true,
  });
  if (
    diagnostics.rejectedOverrideBlockedKeys.length > 0 ||
    diagnostics.rejectedOverrideInvalidKeys.length > 0
  ) {
    return {
      ok: false,
      message: buildEnvOverrideRejectionMessage(diagnostics),
    };
  }
  const envOverrides = sanitizeSystemRunEnvOverrides({
    overrides: params.env ?? undefined,
    shellWrapper: isShellWrapperInvocation(params.argv),
  });
  return {
    ok: true,
    env: sanitizeHostExecEnv({
      overrides: envOverrides,
      blockPathOverrides: true,
    }),
  };
}

export async function hardenApprovedExecutionPaths(params: {
  approvedByAsk: boolean;
  argv: string[];
  shellCommand: string | null;
  cwd: string | undefined;
}): Promise<
  | {
      ok: true;
      argv: string[];
      cwd: string | undefined;
      approvedCwdSnapshot: ApprovedCwdSnapshot | undefined;
    }
  | { ok: false; message: string }
> {
  if (!params.approvedByAsk) {
    return {
      ok: true,
      argv: params.argv,
      cwd: params.cwd,
      approvedCwdSnapshot: undefined,
    };
  }

  const canonicalCwd = await captureApprovedCwdSnapshot(params.cwd ?? process.cwd());
  if (!canonicalCwd.ok) {
    return canonicalCwd;
  }
  const hardened = {
    ok: true as const,
    argv: params.argv,
    cwd: canonicalCwd.snapshot.cwd,
    approvedCwdSnapshot: canonicalCwd.snapshot,
  };

  if (await isAmbiguousShellScriptPath(params.argv[0] ?? "", hardened.cwd)) {
    return {
      ok: false,
      message:
        "SYSTEM_RUN_DENIED: the executable path is ambiguous. Retry with the intended absolute executable path and an explicit working directory.",
    };
  }
  const resolution = await resolveCommandResolutionFromArgv(
    params.argv,
    hardened.cwd,
    undefined,
    process.platform,
    {
      literalArgv: true,
    },
  );
  if (
    params.argv.length === 0 ||
    params.shellCommand !== null ||
    resolution?.dispatch ||
    (resolution?.effectiveArgv && resolution.effectiveArgv.length !== params.argv.length)
  ) {
    return hardened;
  }

  const execution = resolution?.execution;
  const applet = execution && isShellApplet(execution);
  if (applet && !(await isVerifiedShellApplet(execution))) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  const pinnedExecutable =
    applet || resolvePowerShellFileOperand(params.argv)
      ? execution?.resolvedPath
      : (execution?.resolvedRealPath ?? execution?.resolvedPath);
  if (!pinnedExecutable) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a stable executable path",
    };
  }
  if (pinnedExecutable === params.argv[0]) {
    return hardened;
  }
  const argv = [...params.argv];
  argv[0] = pinnedExecutable;
  return { ...hardened, argv };
}

const LOGIN_CWD_DENIED =
  "SYSTEM_RUN_DENIED: interactive startup or login can change the approved directory. Run the script directly without startup options.";

const inputFlags = {
  sort: /^-(?:[bcCdfghiMmnsRruVz]+|-(?:check(?:=diagnose-first|=quiet|=silent)?|debug|dictionary-order|general-numeric-sort|human-numeric-sort|ignore-case|ignore-leading-blanks|ignore-nonprinting|merge|month-sort|numeric-sort|random-sort|reverse|stable|unique|version-sort|zero-terminated|help|version))$/u,
  install:
    process.platform === "darwin"
      ? /^-[bCcdpSsUv]+$/u
      : /^-(?:[bCcDdpPsTv]+|-(?:backup(?:=.+)?|compare|directory|no-target-directory|preserve-timestamps|strip|verbose))$/u,
  cp: /^-(?:[afHilLnPpRrTuvx]+|-(?:archive|force|interactive|no-clobber|recursive|update|verbose|no-target-directory))$/u,
  mv: /^-(?:[finTuv]+|-(?:force|interactive|no-clobber|no-target-directory|update|verbose))$/u,
  mkdir: /^-(?:[pv]+|-(?:parents|verbose))$/u,
  rmdir: /^-(?:[pv]+|-(?:parents|verbose|ignore-fail-on-non-empty))$/u,
  rm: /^-(?:[dfiIrRv]+|-(?:dir|force|interactive|recursive|verbose))$/u,
  cat: /^-(?:[AbeElnstTuv]+|-(?:number(?:-nonblank)?|show-(?:all|ends|tabs|nonprinting)|squeeze-blank))$/u,
  ls: /^-(?:[1AaBbCcdFfgHhikLlmnopqRrSstUuvx]+|-(?:all|almost-all|directory|human-readable|reverse|size|color(?:=always|=auto|=never)?))$/u,
  tee: /^-(?:[aip]+|-(?:append|ignore-interrupts|output-error(?:=[^=]+)?))$/u,
  touch: /^-(?:[acfmh]+|-(?:no-create|no-dereference))$/u,
  truncate: /^-(?:[co]+|-(?:no-create|io-blocks))$/u,
  grep: /^-(?:[abcEFGHiIhLlnosqrRsvwx]+|-(?:quiet|silent|ignore-case|fixed-strings|extended-regexp|line-number|invert-match|word-regexp|line-regexp|(?:dereference-)?recursive|colou?r(?:=always|=auto|=never)?))$/u,
  ln: /^-(?:[FfhinrsvLPT]+|-(?:relative|symbolic|force|no-dereference|logical|physical|verbose|no-target-directory))$/u,
};

function hasInputFlags(name: string): name is keyof typeof inputFlags {
  return Object.hasOwn(inputFlags, name);
}

function inputOption(
  name: keyof typeof inputFlags,
  token: Extract<ReturnType<typeof parseExecArgvToken>, { kind: "option" }>,
) {
  const flags = token.style === "long" ? [token.raw] : token.flags;
  let recursive = false;
  for (const [index, flag] of flags.entries()) {
    if (inputFlags[name].test(flag)) {
      recursive ||=
        name === "grep" && (flag === "-r" || flag === "-R" || flag.endsWith("recursive"));
      continue;
    }
    const key = token.style === "long" ? token.flag : flag;
    const patternFile = name === "grep" && (key === "-f" || key === "--file");
    const file =
      patternFile ||
      (name === "sort" && SAFE_BIN_PROFILES.sort?.deniedFlags?.has(key)) ||
      (name === "install" &&
        (process.platform === "darwin"
          ? ["-M", "-D", "-N"].includes(key)
          : ["-t", "--target-directory", "--strip-program"].includes(key))) ||
      (name === "grep" && key === "--exclude-from") ||
      ((name === "touch" || name === "truncate") && (key === "-r" || key === "--reference"));
    const takesValue =
      file ||
      (name === "sort" &&
        (key === "--sort" || SAFE_BIN_PROFILES.sort?.allowedValueFlags?.has(key))) ||
      (name === "install" &&
        (process.platform === "darwin"
          ? ["-B", "-f", "-g", "-h", "-l", "-m", "-o", "-T"]
          : ["-g", "-m", "-o", "-S", "--group", "--mode", "--owner", "--suffix"]
        ).includes(key)) ||
      (name === "mkdir" && (key === "-m" || key === "--mode")) ||
      (name === "truncate" && (key === "-s" || key === "--size")) ||
      (name === "grep" && SAFE_BIN_PROFILES.grep?.allowedValueFlags?.has(key)) ||
      (name === "touch" && ["-t", "-d", "-A", "--date", "--time"].includes(key));
    if (!takesValue) {
      return null;
    }
    return {
      recursive,
      file,
      pattern: patternFile || key === "-e" || key === "--regexp",
      value:
        token.style === "long" ? token.inlineValue : token.cluster.slice(index + 1) || undefined,
    };
  }
  return { recursive };
}

function hasOnlyAbsoluteInputs(name: keyof typeof inputFlags, args: string[]) {
  let options = true;
  let needsPattern = name === "grep";
  let implicitDirectory = false;
  let inputs = 0;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    const token = parseExecArgvToken(arg);
    if (options && token.kind === "terminator") {
      options = false;
    } else if (options && token.kind === "option") {
      const option = inputOption(name, token);
      if (!option) {
        return false;
      }
      implicitDirectory ||= option.recursive;
      if (!("value" in option)) {
        continue;
      }
      const value = option.value ?? args[++index];
      if (value === undefined || (option.file && !path.isAbsolute(value))) {
        return false;
      }
      needsPattern &&= !option.pattern;
    } else {
      if (name !== "sort") {
        options = false;
      }
      if (needsPattern) {
        needsPattern = false;
        continue;
      }
      inputs++;
      if (
        !((name === "cat" || name === "grep" || name === "sort") && token.kind === "stdin") &&
        !path.isAbsolute(arg)
      ) {
        return false;
      }
    }
  }
  if (name === "cp" || name === "mv") {
    return inputs >= 2;
  }
  return name === "ln"
    ? inputs === 2
    : name === "cat" ||
        name === "tee" ||
        name === "sort" ||
        (name === "grep" && !implicitDirectory) ||
        inputs > 0;
}

function isDirectoryIndependentTest(args: string[]) {
  const words = args[0] === "!" ? args.slice(1) : args;
  const [left = "", op = "", right = ""] = words;
  if (words.length === 2) {
    return (
      left === "-n" ||
      left === "-z" ||
      (left === "-t" && /^\d+$/u.test(op)) ||
      (/^-[abcdefghkprsuwxGLNOS]$/u.test(left) && path.isAbsolute(op))
    );
  }
  if (words.length === 3) {
    if (["-ef", "-nt", "-ot"].includes(op)) {
      return path.isAbsolute(left) && path.isAbsolute(right);
    }
    if (["=", "==", "!="].includes(op)) {
      return true;
    }
  }
  return (
    words.length <= 1 ||
    /^(?:[+-] ?)?[0-9]+ -(?:eq|ne|lt|le|gt|ge) (?:[+-] ?)?[0-9]+$/u.test(words.join(" "))
  );
}

function isDirectoryIndependentShellTest(argv: string[], step: Launch["step"]) {
  const [name, ...args] = argv;
  if (!step || (name !== "test" && name !== "[" && name !== "[[")) {
    return false;
  }
  if (name === "[" && args.pop() !== "]") {
    return false;
  }
  const source = step.text.startsWith(name) ? step.text.slice(name.length) : step.text;
  return (
    isDirectoryIndependentTest(args) && !hasUnquotedShellExpansionSource(source, step.zshEquals)
  );
}

function hasDirectoryIndependentInput(name: string, args: string[]) {
  if (name === "install" && process.platform === "linux") {
    return args.length === 1 && (args[0] === "--help" || args[0] === "--version");
  }
  if (name === "sleep") {
    return true;
  }
  if (name === "test") {
    return isDirectoryIndependentTest(args);
  }
  if (["echo", "printf", "uname", "id", "basename", "dirname"].includes(name)) {
    return true;
  }
  if (name === "date") {
    return args.every(
      (arg) => arg === "-u" || arg === "--utc" || arg === "--universal" || arg.startsWith("+"),
    );
  }
  return false;
}

function posixScriptPath(argv: string[]) {
  const script = resolvePosixShellScriptOperand(argv, normalizeExecutableToken(argv[0] ?? ""));
  return script ? argv[script.index] : undefined;
}

function matchesLauncher(selected: ShellLauncher, execution: SystemRunReceiver["execution"]) {
  return (
    selected.argv.length === execution.argv.length &&
    selected.resolvedPath === execution.resolvedPath &&
    selected.resolvedRealPath === execution.resolvedRealPath
  );
}

function hasRelativeSelector(program: SystemRunReceiver["execution"]) {
  return hasPathSelector(program.rawExecutable) && !path.isAbsolute(program.rawExecutable);
}

async function canKeepScriptDirectory(execution: SystemRunReceiver["execution"]) {
  const name = normalizeExecutableToken(execution.rawExecutable);
  return (
    name !== "zsh" &&
    name !== "fish" &&
    (await isTrustedSystemExecutable(execution.rawExecutable, execution, true))
  );
}

const SCRIPT_DIRECTORY_DENIED =
  "SYSTEM_RUN_DENIED: shell startup can change the approved directory before opening the script. Prepare the command again with verified Bash, or use an absolute script path if the script does not depend on the directory.";

async function isDirectoryIndependentProgram(program: SystemRunReceiver["execution"]) {
  const { argv, rawExecutable, resolvedPath, resolvedRealPath } = program;
  return Boolean(
    resolvedPath &&
    resolvedRealPath &&
    hasDirectoryIndependentInput(normalizeExecutableToken(rawExecutable), argv.slice(1)) &&
    (await isSystemLauncherTarget(resolvedPath, resolvedRealPath)),
  );
}

async function hasRelativeInput(
  program: SystemRunReceiver["execution"],
  cwd: string | undefined,
  dynamic = false,
  absoluteInputIndex?: number,
) {
  const { argv, rawExecutable } = program;
  const name = normalizeExecutableToken(rawExecutable);
  if (await isDirectoryIndependentProgram(program)) {
    return false;
  }
  if (dynamic) {
    return true;
  }
  if (hasInputFlags(name)) {
    return !hasOnlyAbsoluteInputs(name, argv.slice(1));
  }
  const profile = SAFE_BIN_PROFILES[name];
  if (profile?.maxPositional === 0 && DEFAULT_SAFE_BINS.some((bin) => bin === name)) {
    let end = argv.length;
    while (end > 1 && path.isAbsolute(argv[end - 1] ?? "")) {
      end--;
    }
    return !validateSafeBinArgv(argv.slice(1, end), profile, { binName: name });
  }
  for (const [index, arg] of argv.entries()) {
    if (
      index > 0 &&
      index !== absoluteInputIndex &&
      !path.isAbsolute(arg) &&
      (looksLikePathToken(arg) || (await resolvesToExistingFile(arg, cwd)))
    ) {
      return true;
    }
  }
  return false;
}

function hasScriptStartup(argv: string[]) {
  return (
    hasPosixLoginStartupBeforeScript(argv) ||
    hasPosixShellCodeLoadingOption(argv, normalizeExecutableToken(argv[0] ?? ""))
  );
}

const TOOLCHAIN_LOOKUP_DENIED =
  "SYSTEM_RUN_DENIED: The Mac app can select a different tool through xcrun. Run xcrun --find with the tool name on the Mac, then use the absolute path it returns.";

function needsToolchainLookup(wrapper?: string, child?: string) {
  return wrapper === "xcrun" && child !== undefined && !path.isAbsolute(child);
}

export type SystemRunReceiver = {
  execution: Awaited<ReturnType<typeof resolveExternalLauncher>>;
  argvIndex: number | null;
  directory?: "guard" | "unbound";
  after?: "guard" | "unbound";
  children?: number[];
  dynamicArguments?: boolean;
  inlineShell?: "installed" | "private";
};

type Launch = SystemRunReceiver & {
  step?: ExecAuthorizationCandidate["sourceStep"];
  previous?: Launch;
  relativeOperand?: boolean;
  requiresDirectory?: boolean;
  changedDirectory?: boolean;
  loginPath?: "carried" | "unbound";
  wholeLookup?: boolean;
  pin?: boolean;
};

function hasImplicitStartup(shell: string) {
  const name = normalizeExecutableToken(shell);
  return name === "fish" || name === "zsh" || (name === "bash" && process.platform === "linux");
}

function shellSteps(plan: ExecAuthorizationPlan) {
  const steps: {
    step?: ExecAuthorizationCandidate["sourceStep"];
    segment: ExecCommandSegment;
    index?: number;
    functionCall?: "local" | "possible";
  }[] = [];
  if (!plan.ok) {
    if (Array.isArray(plan.inspection)) {
      for (const [index, segment] of plan.inspection.entries()) {
        steps.push({ step: plan.inspectionSteps?.[index], segment });
      }
    }
    if (plan.reviewPlan?.ok) {
      steps.push(...(plan.reviewPlan.nestedSteps ?? []));
    }
    return steps;
  }
  const wrappers = new Set<ExecCommandSegment>();
  let index = 0;
  for (const { candidates } of plan.groups) {
    for (const { transport, sourceStep, sourceSegment } of candidates) {
      if (transport.kind === "shell-wrapper" && !wrappers.has(transport.wrapperSegment)) {
        wrappers.add(transport.wrapperSegment);
        steps.push({ step: transport.wrapperStep, segment: transport.wrapperSegment });
      }
      steps.push({ step: sourceStep, segment: sourceSegment, index: index++ });
    }
  }
  steps.push(...(plan.nestedSteps ?? []));
  return steps;
}

type ShellScope = {
  shell: string;
  target?: string;
  changedLookup?: boolean;
  loginPath?: Launch["loginPath"];
  pinLookup: boolean;
  changedDirectory: boolean;
  wholeShell?: boolean;
  last?: Launch;
};

function selectShellDispatch(argv: string[], shell: string, mac: boolean) {
  const name = normalizeExecutableToken(shell);
  const zsh = name === "zsh";
  const plan = resolveExecWrapperTrustPlan(argv);
  let external = false;
  let consumed = 0;
  let explicit = false;
  let exec: ReturnType<typeof resolveOptionCarrier> = null;
  for (const { wrapper, sourceArgv } of plan.wrapperInvocations) {
    if (external || sourceArgv[0] !== wrapper) {
      break;
    }
    if (wrapper === "exec") {
      exec = resolveOptionCarrier(sourceArgv);
      external = !zsh;
    } else if (wrapper === "command") {
      external = zsh || name === "fish";
    } else if (
      wrapper !== "builtin" ||
      !(zsh || name === "fish" || name === "bash" || (mac && name === "sh"))
    ) {
      break;
    }
    explicit = wrapper === "builtin";
    consumed += 1;
  }
  const remaining = plan.wrapperInvocations.slice(consumed);
  const selected = remaining[0]?.sourceArgv ?? plan.argv;
  const token = selected[0] ?? "";
  return {
    argv: selected,
    plan:
      consumed && remaining.length && !plan.policyBlocked
        ? resolveExecWrapperTrustPlan(selected)
        : { ...plan, wrapperInvocations: remaining },
    exec,
    external,
    explicit,
    unbound:
      (external && ["exec", "builtin", "command"].includes(token)) ||
      (token === "builtin" && remaining.length > 0),
  };
}

export function shellIdentitySegments(segments: readonly ExecCommandSegment[], argv: string[]) {
  const shell = selectSystemRunShell(argv)?.shell[0];
  if (!shell || !isPosixScriptShell(shell)) {
    return segments;
  }
  return segments.map((segment) => {
    const source = segment.sourceArgv ?? segment.argv;
    if (!source.includes("builtin")) {
      return segment;
    }
    const selected = selectShellDispatch(
      source,
      segment.shellWrapper?.argv[0] ?? shell,
      process.platform === "darwin",
    );
    return selected.unbound || selected.argv.length === source.length
      ? segment
      : { ...segment, sourceArgv: selected.argv };
  });
}

async function resolvePayloadInvocation(
  argv: string[],
  lookup: { cwd?: string; env?: NodeJS.ProcessEnv; shellCommand: boolean },
  owner: ShellScope,
  delegated: boolean,
  step: Launch["step"],
) {
  const mac = delegated || process.platform === "darwin";
  if (
    step?.executable === "[[" &&
    !step.argvSource &&
    step.text.startsWith("[[") &&
    ["bash", "zsh", "ksh", "mksh", ...(mac ? ["sh"] : [])].includes(
      normalizeExecutableToken(owner.shell),
    )
  ) {
    return {
      launchers: [],
      builtin: true,
      program: step.executable,
      independentTest: isDirectoryIndependentShellTest(step.argv, step),
    };
  }
  const selected = selectShellDispatch(argv, owner.shell, mac);
  const { exec, external, explicit } = selected;
  const program = selected.argv[0] ?? "";
  const builtin = !external && isSystemRunShellBuiltin(program, owner.shell, mac, owner.target);
  if (selected.unbound || (explicit && !builtin) || (delegated && builtin === null)) {
    return { launchers: [], unbound: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  if (builtin) {
    return {
      launchers: [],
      builtin,
      program,
      independentTest: isDirectoryIndependentShellTest(selected.argv, step),
    };
  }
  let plan = selected.plan;
  const launchers: (SystemRunReceiver["execution"] & { dispatch?: DispatchInspection })[] = [];
  let changedAt = owner.changedLookup ? 0 : exec?.clearsEnvironment ? 1 : undefined;
  for (;;) {
    for (const { sourceArgv } of plan.wrapperInvocations) {
      const execution = await resolveExternalLauncher(sourceArgv, {
        ...lookup,
        shellCommand: false,
      });
      const dispatch = inspectDispatchInvocation(execution.argv, launchers.length);
      if (dispatch?.ambiguousUtility) {
        return { launchers, unbound: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
      }
      launchers.push({ ...execution, dispatch });
    }
    if (!plan.blockedWrapper) {
      break;
    }
    if (launchers.at(-1)?.argv.length !== plan.argv.length) {
      const execution = await resolveExternalLauncher(plan.argv, lookup);
      launchers.push({
        ...execution,
        dispatch: inspectDispatchInvocation(plan.argv, launchers.length),
      });
    }
    const dispatch = launchers.at(-1)?.dispatch;
    const child = dispatch?.command;
    if (dispatch?.ambiguousUtility) {
      return { launchers, unbound: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
    if (dispatch?.env) {
      const { prelude, changesLookup, uncertainCwd } = dispatch.env;
      if (uncertainCwd || (prelude?.splitArgv && prelude.literalCommandIndex === undefined)) {
        return { launchers, unbound: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
      }
      const unbound = prelude?.splitArgv && checkAssignmentKeys(prelude.assignmentKeys);
      if (unbound) {
        return { launchers, unbound };
      }
      if (changesLookup) {
        changedAt ??= launchers.length;
      }
    }
    if (!child) {
      break;
    }
    plan = resolveExecWrapperTrustPlan(child);
  }
  const token = plan.argv[0] ?? "";
  if (
    changedAt !== undefined &&
    ((launchers.length >= changedAt && !token.includes("/")) ||
      launchers.slice(changedAt).some(({ rawExecutable }) => !rawExecutable.includes("/")))
  ) {
    return { launchers, unbound: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  if (
    delegated &&
    launchers.some(({ dispatch }) =>
      needsToolchainLookup(dispatch?.wrapper, dispatch?.command?.[0]),
    )
  ) {
    return { launchers, unbound: TOOLCHAIN_LOOKUP_DENIED };
  }
  if (!plan.blockedWrapper) {
    if (await isAmbiguousShellScriptPath(token, lookup.cwd)) {
      return { launchers, unbound: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
    const primary = await resolveExternalLauncher(plan.argv, lookup);
    if (!isPosixScriptShell(token)) {
      return { launchers, primary, transparent: selected.plan.dispatchChain !== null };
    }
    const shell = selectSystemRunShell(plan.argv);
    const startup =
      (shell ? shell.startup : hasScriptStartup(plan.argv)) ||
      (exec?.argv.length === plan.argv.length && (exec.login || exec.argv0?.startsWith("-")));
    if (!shell) {
      const script = posixScriptPath(primary.argv);
      return {
        launchers,
        primary,
        startup,
        relativeScript: Boolean(script && !path.isAbsolute(script)),
      };
    }
    launchers.push(primary);
    return { launchers, inner: primary, startup, changedLookup: changedAt !== undefined };
  }
  return { launchers };
}

async function validateScriptLaunchers(
  params: Parameters<typeof resolveSystemRunFiles>[0],
  shell: string[],
  selected: readonly ShellLauncher[],
): Promise<SystemRunBindingFailure | undefined> {
  for (const execution of selected) {
    const { resolvedPath } = execution;
    if (resolvedPath && !(await pathLooksMutableForShellPayload(resolvedPath))) {
      continue;
    }
    if (selected.length > 1 || !resolvedPath || !params.cwd) {
      return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
    const hash = buildCwdBoundHashedArgPattern(shell, params.cwd, process.platform);
    if (
      !(await isInstalledGitExecutable(execution, "shell")) &&
      !params.preparingAllowlist?.some(
        (entry) => entry.pattern === resolvedPath && matchesCwdBoundArgPattern(entry, hash),
      )
    ) {
      return {
        ok: false,
        message:
          "SYSTEM_RUN_DENIED: approval cannot verify the shell launcher. No approval request was created. Use a trusted installation of the intended shell where the node account cannot change the launcher, its directory or any symlinks. Then review the command interactively with that absolute path and the same working directory.",
      };
    }
  }
  return undefined;
}

async function resolveWindowsRunFiles(
  params: Parameters<typeof resolveSystemRunFiles>[0],
): ReturnType<typeof resolveSystemRunFiles> {
  const unwrapped = params.bindOperand ? unwrapArgvForMutableOperand(params.argv) : undefined;
  const operand = unwrapped
    ? await resolvePreparedFileOperandSnapshot(params, unwrapped)
    : { ok: true as const, snapshot: null };
  if (!operand.ok || !params.shellCommand) {
    if (
      operand.ok &&
      operand.snapshot &&
      unwrapped &&
      params.preparingAllowlist &&
      params.shellCommand === null &&
      !resolveShellWrapperTransportArgv(params.argv)
    ) {
      const { argv, launchers } = unwrapped;
      const name = argv[0] ?? "";
      if (isPosixScriptShell(name)) {
        const selected = await Promise.all(
          [...launchers, name].map((token) =>
            resolveExternalLauncher([token], { cwd: params.cwd, shellCommand: false }),
          ),
        );
        return (await validateScriptLaunchers(params, argv, selected)) ?? operand;
      }
    }
    return operand;
  }
  const literal = "literalWindowsDispatch" in operand && operand.literalWindowsDispatch;
  if (
    params.bindOperand &&
    params.literalWindowsDispatch !== undefined &&
    params.literalWindowsDispatch !== Boolean(literal)
  ) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  const rawExecutable = params.argv[0] ?? "";
  const name = normalizeExecutableToken(rawExecutable);
  if (
    literal ||
    params.literalWindowsDispatch ||
    (name !== "cmd" && !POWERSHELL_WRAPPERS.has(name))
  ) {
    return operand;
  }
  const launch = resolveShellCommandLaunch(params.argv);
  const resolvedPath = resolveWindowsCommandFromCwdOrPath({
    command: rawExecutable,
    cwd: params.cwd,
    env: resolveCommandEnv({ argv: launch.argv, baseEnv: params.env }),
    useCache: false,
  });
  if (!resolvedPath) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  const file = await snapshotFileOperandAtPath({ argvIndex: 0, filePath: resolvedPath });
  if (!file.ok) {
    return file;
  }
  const execution: ShellLauncher = {
    kind: "executable",
    rawExecutable,
    resolvedPath,
    resolvedRealPath: file.snapshot.path,
    executableName: path.basename(resolvedPath),
    argv: params.argv,
  };
  const installed =
    name === "cmd"
      ? file.snapshot.path.toLowerCase() === getWindowsCmdExePath().toLowerCase()
      : await isInstalledPowerShell(execution);
  const ordinary =
    installed &&
    (name !== "cmd" ||
      (params.argv.length === 5 &&
        ["/d", "/s", "/c"].every((flag, index) => params.argv[index + 1]?.toLowerCase() === flag)));
  const stat = params.approvedCwdSnapshot?.stat;
  return {
    ok: true,
    windowsExecutable: resolvedPath,
    shellBound: true,
    receivers: ordinary
      ? undefined
      : [{ execution, argvIndex: 0, inlineShell: installed ? "installed" : "private" }],
    snapshot: {
      ...(operand.snapshot ?? file.snapshot),
      sha256: sha256Hex(
        JSON.stringify([
          file.snapshot,
          resolvedPath,
          params.argv,
          launch,
          params.cwd,
          String(stat?.dev),
          String(stat?.ino),
          operand.snapshot,
        ]),
      ),
    },
  };
}

export async function resolveSystemRunFiles(params: {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  cwd: string | undefined;
  shellCommand: string | null;
  bindOperand: boolean;
  literalWindowsDispatch?: boolean;
  plannedAllowlistArgv?: string[];
  bindLaunchDirectory?: boolean;
  approvedCwdSnapshot?: ApprovedCwdSnapshot;
  reviewed?: boolean;
  preparingAllowlist?: readonly ExecAllowlistEntry[];
  exactCommand?: ExecAllowlistEntry;
  segmentAllowlistEntries?: readonly (ExecAllowlistEntry | null)[];
  cwdBoundSegments?: ReadonlyMap<number, ShellLauncher | "child" | "saved-invocation">;
  boundScriptSegments?: ReadonlySet<number>;
  delegated?: boolean;
  authorizationPlan?: ExecAuthorizationPlan;
}): Promise<
  | SystemRunBindingFailure
  | {
      ok: true;
      snapshot: SystemRunApprovalFileOperand | null;
      reviewedExecutables?: SystemRunApprovalFileOperand[];
      reviewedScript?: SystemRunApprovalFileOperand;
      reviewedDirectory?: boolean;
      shellBound?: boolean;
      windowsExecutable?: string;
      boundArgv?: string[];
      programPreview?: string;
      originalLookup?: ShellLauncher;
      unguardedLogin?: boolean;
      guardLogin?: boolean;
      guardStartup?: boolean;
      delegatedBuiltin?: boolean;
      authorizationPlan?: ExecAuthorizationPlan;
      receivers?: SystemRunReceiver[];
    }
> {
  if (process.platform === "win32") {
    return resolveWindowsRunFiles(params);
  }
  const unwrapped = unwrapArgvForMutableOperand(params.argv);
  const { fileWrapper, dispatches } = unwrapped;
  const inspected = fileWrapper && (params.bindOperand || params.reviewed);
  const powerShellFile = unwrapped.powerShell?.kind === "file" ? unwrapped.powerShell : undefined;
  const selection = powerShellFile
    ? undefined
    : selectSystemRunShell(params.argv, inspected ? unwrapped.argv : undefined);
  const transport = selection?.shell;
  const shellCommand =
    inspected && transport && unwrapped.inspectedPayload !== null
      ? unwrapped.inspectedPayload
      : params.shellCommand;
  const operand = params.bindOperand
    ? await resolvePreparedFileOperandSnapshot({ ...params, shellCommand }, unwrapped)
    : { ok: true as const, snapshot: null };
  if (!operand.ok) {
    return operand;
  }
  const shell = transport ?? unwrapped.argv;
  const name = shell[0] ?? "";
  const bound =
    params.bindOperand ||
    params.reviewed ||
    Boolean(params.cwdBoundSegments?.size || params.boundScriptSegments?.size);
  const posixScript = !transport && isPosixScriptShell(name);
  const direct = !transport && !posixScript;
  const script = posixScript ? posixScriptPath(shell) : undefined;
  const fileOperand = "wrappedFile" in operand ? operand.wrappedFile : operand.snapshot;
  const inputIndex =
    direct && fileOperand && fileOperand.argvIndex > unwrapped.baseIndex
      ? fileOperand.argvIndex - unwrapped.baseIndex
      : params.reviewed || params.boundScriptSegments?.has(0)
        ? powerShellFile?.index
        : undefined;
  const input =
    inputIndex === undefined
      ? undefined
      : (powerShellFile?.token ??
        ("programFile" in operand ? operand.programFile : undefined) ??
        unwrapped.argv[inputIndex]);
  const relativeInput = Boolean(input && !path.isAbsolute(input));
  const directScope = !transport ? params.cwdBoundSegments?.get(0) : undefined;
  const reviewedScript =
    params.delegated && !transport && fileOperand && fileOperand.argvIndex > unwrapped.baseIndex
      ? fileOperand
      : undefined;
  const scriptStartup = posixScript && bound && hasScriptStartup(shell);
  const lookup = { cwd: params.cwd, env: params.env, shellCommand: false };
  const directScript = Boolean(
    script &&
    (params.boundScriptSegments?.has(0) ||
      ((operand.snapshot || params.reviewed) && !path.isAbsolute(script))),
  );
  const stat = params.approvedCwdSnapshot?.stat;
  const bindDirectory = (file: SystemRunApprovalFileOperand) =>
    stat
      ? {
          ...file,
          sha256: sha256Hex(JSON.stringify([file, params.cwd, String(stat.dev), String(stat.ino)])),
        }
      : file;
  const bindProgramSelection =
    (params.delegated ||
      (params.bindOperand &&
        unwrapped.baseIndex > 0 &&
        !hasPathSelector(name) &&
        !unwrapped.unboundLookup)) &&
    !unwrapped.packageManagerExec &&
    !unwrapped.opaqueMultiplexerSeen &&
    dispatches.every(({ childIndex, wrapper }) => childIndex !== undefined && wrapper !== "xcrun");
  if (direct && !bound && !params.delegated) {
    return operand;
  }
  const program = direct ? await resolveExternalLauncher(unwrapped.argv, lookup) : undefined;
  const scopedDirectory = Boolean(
    params.delegated &&
    (params.boundScriptSegments?.size ||
      (params.cwdBoundSegments?.size && (!program || dispatches.length))),
  );
  const reviewedDirectory = Boolean(
    program &&
    (relativeInput ||
      ((params.bindOperand || params.reviewed || params.delegated) &&
        (hasRelativeSelector(program) ||
          (await hasRelativeInput(program, params.cwd, false, inputIndex))))),
  );
  const bindDispatch =
    bindProgramSelection || fileWrapper || (reviewedDirectory && dispatches.length > 0);
  if (program && !bindDispatch && (!directScope || !dispatches.length)) {
    if (!params.bindOperand && !params.delegated) {
      return operand;
    }
    const file =
      reviewedDirectory &&
      stat &&
      params.bindOperand &&
      !operand.snapshot &&
      !unwrapped.packageManagerExec &&
      program.resolvedRealPath
        ? await snapshotFileOperandAtPath({
            argvIndex: unwrapped.baseIndex,
            filePath: program.resolvedRealPath,
          })
        : operand;
    if (!file.ok) {
      return file;
    }
    return {
      ok: true,
      snapshot: reviewedDirectory && file.snapshot ? bindDirectory(file.snapshot) : file.snapshot,
      shellBound: file !== operand,
      reviewedScript,
      reviewedDirectory: reviewedDirectory || scopedDirectory,
    };
  }
  if (posixScript && !operand.snapshot && !directScript && !scriptStartup && !directScope) {
    return { ...operand, reviewedDirectory: scopedDirectory };
  }
  if (unwrapped.uncertainCwd || unwrapped.unboundLauncher || (direct && unwrapped.unboundLookup)) {
    return { ok: false as const, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  let argvIndex = selection?.index ?? unwrapped.baseIndex;
  if (unwrapped.opaqueMultiplexerSeen) {
    argvIndex -= params.argv[argvIndex - 1] === "--" ? 2 : 1;
    if (unwrapKnownShellMultiplexerInvocation(params.argv.slice(argvIndex)).kind !== "unwrapped") {
      return { ok: false as const, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
  }
  let nextPosition = 0;
  const launches: (Launch & { position: number })[] = [];
  let directoryInput = false;
  let bindLaunchDirectory = params.bindLaunchDirectory;
  const append = (receiver: Launch, file?: string) => {
    const launch = { ...receiver, position: nextPosition++ };
    launches.push(launch);
    if (file && !path.isAbsolute(file)) {
      directoryInput = true;
      launch.relativeOperand = true;
    }
    return launch;
  };
  const files: { argvIndex: number; resolvedPath: string; reviewPosition?: number }[] = [];
  const needsReview = (resolvedPath: string) =>
    params.delegated &&
    !["/bin", "/usr/bin", "/sbin", "/usr/sbin"].includes(path.dirname(resolvedPath));
  let boundArgv: string[] | undefined;
  const bindProgram = (
    index: number,
    resolvedPath: string,
    pin = params.delegated,
    position = nextPosition++,
  ) => {
    if (pin && !path.isAbsolute(params.argv[index] ?? "")) {
      boundArgv ??= [...params.argv];
      boundArgv[index] = resolvedPath;
    }
    files.push({
      argvIndex: index,
      resolvedPath,
      reviewPosition: needsReview(resolvedPath) ? position : undefined,
    });
  };
  if (direct && (await isAmbiguousShellScriptPath(params.argv[argvIndex] ?? "", params.cwd))) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  const outerLauncher =
    program && argvIndex === unwrapped.baseIndex
      ? program
      : await resolveExternalLauncher(params.argv.slice(argvIndex), lookup);
  if (scriptStartup) {
    if (
      !operand.snapshot ||
      params.cwdBoundSegments?.size ||
      !script ||
      !path.isAbsolute(script) ||
      normalizeExecutableToken(name) !== "bash" ||
      hasPosixShellCodeLoadingOption(shell, "bash") ||
      !(await isTrustedSystemExecutable(name, outerLauncher, true))
    ) {
      return { ok: false, message: LOGIN_CWD_DENIED };
    }
  }
  if (directScript) {
    if (!(await canKeepScriptDirectory(outerLauncher))) {
      return {
        ok: false,
        message: params.preparingAllowlist
          ? `${SCRIPT_DIRECTORY_DENIED} No approval request was created.`
          : SCRIPT_DIRECTORY_DENIED,
      };
    }
    if (!operand.snapshot && !dispatches.length) {
      return { ...operand, reviewedDirectory: scopedDirectory };
    }
  }
  let scopedLauncher = typeof directScope === "object" ? directScope : undefined;
  let next = 0;
  for (const dispatch of dispatches) {
    const { index, childIndex, file } = dispatch;
    if (index >= argvIndex) {
      break;
    }
    const argv = params.argv.slice(index);
    if (childIndex === undefined || index !== next || childIndex <= index) {
      return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
    if (params.delegated && needsToolchainLookup(dispatch.wrapper, params.argv[childIndex])) {
      return { ok: false, message: TOOLCHAIN_LOOKUP_DENIED };
    }
    const launch = append(
      {
        execution: await resolveExternalLauncher(argv, lookup),
        argvIndex: index,
        previous: launches.at(-1),
      },
      bound ? file : undefined,
    );
    if (scopedLauncher && matchesLauncher(scopedLauncher, launch.execution)) {
      launch.relativeOperand = true;
      scopedLauncher = undefined;
    }
    next = childIndex;
  }
  if (next !== argvIndex || scopedLauncher) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  const terminal = dispatches.at(-1);
  if (direct && terminal?.index !== argvIndex) {
    const receiver = launches.at(-1);
    if (receiver) {
      receiver.requiresDirectory =
        reviewedDirectory ||
        directScope === "child" ||
        (directScope === "saved-invocation" &&
          !(await isDirectoryIndependentProgram(outerLauncher)));
    }
    directoryInput ||= reviewedDirectory;
    if (params.bindOperand || params.delegated) {
      if (!outerLauncher.resolvedPath) {
        return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
      }
      bindProgram(argvIndex, outerLauncher.resolvedPath);
    }
  } else {
    append(
      {
        execution: outerLauncher,
        argvIndex,
        previous: launches.at(-1),
        relativeOperand: directScript || directScope === "child",
      },
      direct ? terminal?.file : undefined,
    );
  }
  if (
    posixScript &&
    operand.snapshot &&
    params.preparingAllowlist &&
    params.shellCommand === null
  ) {
    const failure = await validateScriptLaunchers(
      params,
      shell,
      launches.map(({ execution }) => execution),
    );
    if (failure) {
      return failure;
    }
  }
  let originalLookup: ShellLauncher | undefined;
  const outer: ShellScope = {
    shell: name,
    target: outerLauncher.resolvedRealPath,
    wholeShell: Boolean(params.exactCommand && !params.reviewed),
    pinLookup: Boolean(
      params.delegated || (selection && !selection.startup && hasImplicitStartup(name)),
    ),
    changedDirectory: false,
    last: launches.at(-1),
  };
  if (selection?.startup) {
    outer.loginPath =
      !params.delegated && carriesLoginPath(params.argv, params.env) ? "carried" : "unbound";
  }
  let unguardedLogin = outer.loginPath === "unbound";
  let guardLogin = false;
  let delegatedBuiltin = false;
  const pins: Parameters<typeof renderBoundShellLaunchers>[1] = [];
  const scopes = new Map<string, ShellScope & { step: ExecAuthorizationCandidate["sourceStep"] }>();
  let plan = params.shellCommand === shellCommand ? params.authorizationPlan : undefined;
  if (shellCommand && isPosixScriptShell(name)) {
    plan ??= await planShellAuthorization({
      command: shellCommand,
      shellArgv: shell,
      env: params.env,
      cwd: params.cwd,
    });
    const payload = { ...lookup, shellCommand: true };
    const candidates = plan.groups.flatMap((group) => group.candidates);
    for (const { step, segment, index, functionCall } of shellSteps(plan)) {
      const owner = (step?.parentCommandId && scopes.get(step.parentCommandId)) || outer;
      if (functionCall === "local" && !params.delegated) {
        continue;
      }
      const { changedDirectory, loginPath } = owner;
      const scoped = index === undefined ? undefined : params.cwdBoundSegments?.get(index);
      const wholeLookup =
        owner.wholeShell &&
        !params.delegated &&
        !scoped &&
        !operand.snapshot &&
        !(index !== undefined && params.boundScriptSegments?.has(index));
      const pinLookup = owner.pinLookup && (params.delegated || !functionCall);
      const context = {
        argvIndex: null,
        changedDirectory,
        loginPath,
        wholeLookup,
        pin: pinLookup && !wholeLookup && (params.delegated || !params.exactCommand),
        dynamicArguments: !hasLiteralShellWords(segment),
      };
      const {
        launchers,
        primary,
        transparent,
        builtin,
        independentTest,
        relativeScript,
        program: builtinName,
        unbound,
        inner,
        changedLookup,
        startup,
      } = await resolvePayloadInvocation(
        segment.sourceArgv ?? segment.argv,
        payload,
        owner,
        Boolean(params.delegated),
        step,
      );
      const relativeLookup =
        changedDirectory &&
        primary &&
        !hasStableExecutableLookup(primary.rawExecutable, primary, params.env);
      if (relativeLookup && !wholeLookup) {
        return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
      }
      if (unbound || (context.pin && primary && !relativeLookup && !primary.resolvedPath)) {
        return { ok: false, message: unbound ?? APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
      }
      if (
        primary &&
        relativeScript !== undefined &&
        ((relativeScript && (params.bindOperand || params.reviewed)) ||
          (index !== undefined && params.boundScriptSegments?.has(index))) &&
        !(await canKeepScriptDirectory(primary))
      ) {
        return { ok: false, message: SCRIPT_DIRECTORY_DENIED };
      }
      delegatedBuiltin ||= Boolean(params.delegated && builtin);
      unguardedLogin ||= Boolean(startup);
      const checkDirectory = Boolean(scoped || params.bindOperand || params.reviewed);
      let last = owner.last;
      let wholeShellInput = owner.wholeShell && !operand.snapshot && !inner;
      let dispatcher = typeof scoped === "object" ? scoped : undefined;
      for (const execution of launchers) {
        wholeShellInput &&= transparent && (await isTrustedNodeLauncher(execution));
        last = append(
          { ...context, execution, step, previous: last },
          checkDirectory ? execution.dispatch?.file : undefined,
        );
        if (dispatcher && matchesLauncher(dispatcher, execution)) {
          last.relativeOperand = true;
          dispatcher = undefined;
        }
      }
      if (dispatcher) {
        return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
      }
      if (last && !inner && index !== undefined) {
        (last.children ??= []).push(index);
      }
      if (step?.id) {
        const wholeShell =
          inner &&
          index !== undefined &&
          !params.reviewed &&
          (params.preparingAllowlist
            ? matchAllowlist(
                params.preparingAllowlist.filter(
                  (rule) => rule.argPattern?.trim() || rule.pattern === "*",
                ),
                inner,
                inner.argv,
                process.platform,
                params.cwd,
              )
            : params.segmentAllowlistEntries?.[index]);
        scopes.set(step.id, {
          step,
          shell: inner?.rawExecutable ?? owner.shell,
          target: inner ? inner.resolvedRealPath : owner.target,
          changedLookup: changedLookup ?? owner.changedLookup,
          loginPath: startup ? "unbound" : loginPath,
          pinLookup: owner.pinLookup || Boolean(inner && hasImplicitStartup(inner.rawExecutable)),
          changedDirectory,
          wholeShell: Boolean(wholeShell),
          last,
        });
      }
      owner.changedDirectory ||= changesShellDirectory(segment, owner.shell);
      if (startup && !inner && checkDirectory) {
        return { ok: false, message: LOGIN_CWD_DENIED };
      }
      if (loginPath || checkDirectory) {
        const relativeProgram = primary && hasRelativeSelector(primary);
        const expands = hasUnquotedShellExpansionSource(segment.raw, step?.zshEquals);
        const independent =
          independentTest ||
          (!relativeProgram &&
            !expands &&
            builtin &&
            ["echo", "printf", "print", "string", "help"].includes(builtinName));
        const childInput =
          !independent &&
          (expands ||
            relativeProgram ||
            (builtin && builtinName !== "command" && segment.argv.length > 1) ||
            (primary
              ? (relativeScript ??
                (await hasRelativeInput(primary, params.cwd, context.dynamicArguments)))
              : context.dynamicArguments));
        directoryInput ||= childInput;
        if (!bindLaunchDirectory && index !== undefined && params.preparingAllowlist?.length) {
          const execution = primary ?? segment.resolution?.execution;
          bindLaunchDirectory = isCwdBoundHashedArgPattern(
            matchAllowlist(
              [...params.preparingAllowlist],
              execution ?? null,
              primary?.argv ?? segment.argv,
              process.platform,
              params.cwd,
            )?.argPattern,
          );
        }
        const receiver = inner ? last?.previous : last;
        if (
          checkDirectory &&
          (scoped === "child" || (childInput && !wholeShellInput)) &&
          receiver
        ) {
          receiver.requiresDirectory = true;
        }
        const localSearch =
          !wholeLookup &&
          loginPath &&
          primary &&
          !path.isAbsolute(primary.rawExecutable) &&
          !params.delegated;
        if (localSearch && (loginPath === "unbound" || !primary.resolvedPath)) {
          return {
            ok: false,
            message:
              "SYSTEM_RUN_DENIED: login can change the selected program. Run the executable by absolute path in the approved directory.",
          };
        }
        if (
          loginPath &&
          (scoped ||
            (params.reviewed && childInput) ||
            (localSearch && !hasStableExecutableLookup(primary.rawExecutable, primary, params.env)))
        ) {
          if (loginPath === "unbound") {
            return { ok: false, message: LOGIN_CWD_DENIED };
          }
          guardLogin = true;
        }
      }
      if (primary?.resolvedPath && !relativeLookup) {
        const { resolvedPath, rawExecutable, argv } = primary;
        const pin = context.pin && !path.isAbsolute(rawExecutable);
        if (
          params.delegated &&
          pin &&
          !hasPathSelector(rawExecutable) &&
          !launchers.length &&
          !context.dynamicArguments &&
          params.argv.length === 3 &&
          params.argv[0] === "/bin/sh" &&
          params.argv[1] === "-c" &&
          plan.ok &&
          candidates.length === 1 &&
          candidates[0]?.transport.kind === "direct" &&
          step?.argv[0] === rawExecutable
        ) {
          originalLookup = primary;
        }
        if (
          needsReview(resolvedPath) ||
          (params.bindOperand &&
            resolvedPath !== operand.snapshot?.path &&
            ((pinLookup && !path.isAbsolute(rawExecutable)) ||
              (await pathLooksMutableForShellPayload(resolvedPath))))
        ) {
          bindProgram(argvIndex, resolvedPath, false);
        }
        if (pin) {
          if (!step) {
            return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
          }
          pins.push({ step, argv, resolvedPath });
        }
      }
    }
  }
  const receivers: SystemRunReceiver[] = [];
  let guardStartup = false;
  for (const launch of launches) {
    const { execution, argvIndex: index } = launch;
    const { rawExecutable, resolvedPath, resolvedRealPath } = execution;
    if (
      !resolvedPath ||
      !resolvedRealPath ||
      (!launch.wholeLookup &&
        ((launch.loginPath === "unbound" && !path.isAbsolute(rawExecutable)) ||
          ((launch.loginPath || launch.changedDirectory) &&
            !hasStableExecutableLookup(rawExecutable, execution, params.env)))) ||
      (await isAmbiguousShellScriptPath(rawExecutable, params.cwd))
    ) {
      return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
    const installed = await isTrustedNodeLauncher(execution);
    const trusted =
      installed ||
      (resolvedPath !== resolvedRealPath &&
        (await isTrustedSystemExecutable(rawExecutable, execution, true)));
    const invocation = index === argvIndex ? shell : execution.argv;
    const mode =
      isPosixScriptShell(invocation[0] ?? "") &&
      (index === argvIndex ? selection : selectSystemRunShell(invocation));
    const startup = mode && !mode.startup && hasImplicitStartup(invocation[0] ?? "");
    launch.directory =
      launch.changedDirectory || launch.loginPath === "unbound"
        ? "unbound"
        : launch.previous?.after;
    launch.after = launch.directory;
    if (!trusted || (startup && (params.delegated || index !== argvIndex))) {
      launch.after = "unbound";
    } else if (
      launch.directory !== "unbound" &&
      (startup || (mode && mode.startup && index === argvIndex && outer.loginPath === "carried"))
    ) {
      launch.after = "guard";
    }
    if (launch.requiresDirectory || launch.relativeOperand) {
      const directory = launch.requiresDirectory ? launch.after : launch.directory;
      if (directory === "unbound") {
        return {
          ok: false,
          message:
            "SYSTEM_RUN_DENIED: this wrapper cannot keep the command in the approved directory. Run directly, use a compatible wrapper or verified Bash, or select an equivalent absolute input path.",
        };
      }
      guardStartup ||= directory === "guard";
    }
    if (
      !trusted ||
      (mode && !mode.ordinary) ||
      hasPosixShellCodeLoadingOption(invocation, normalizeExecutableToken(invocation[0] ?? ""))
    ) {
      receivers.push(mode ? { ...launch, inlineShell: trusted ? "installed" : "private" } : launch);
    }
    const bindsDirectory = directoryInput && index === (direct ? 0 : argvIndex);
    if (
      installed &&
      path.isAbsolute(rawExecutable) &&
      !bindsDirectory &&
      !(index !== null && needsReview(resolvedPath))
    ) {
      continue;
    }
    const pin = params.delegated || launch.pin;
    if (index !== null) {
      bindProgram(index, resolvedPath, pin, launch.position);
      continue;
    }
    if (pin && !path.isAbsolute(rawExecutable)) {
      if (!launch.step) {
        return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
      }
      pins.push({ step: launch.step, argv: execution.argv, resolvedPath });
    }
    bindProgram(argvIndex, resolvedPath, false, launch.position);
  }
  if ((direct && !bindDispatch) || (posixScript && !params.bindOperand && !params.delegated)) {
    return { ...operand, reviewedDirectory: scopedDirectory };
  }
  if (pins.length && shellCommand) {
    const rendered = renderBoundShellLaunchers(shellCommand, pins, scopes);
    const argv = boundArgv ?? params.argv;
    const pinned =
      rendered.ok &&
      replacePosixShellInlineCommand({
        argv,
        oldCommand: shellCommand,
        nextCommand: rendered.command,
      });
    if (!pinned) {
      return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
    boundArgv = pinned;
  }
  let snapshot = operand.snapshot;
  if (
    bindLaunchDirectory &&
    transport &&
    isPosixScriptShell(name) &&
    !snapshot &&
    !files.length &&
    outerLauncher.resolvedPath
  ) {
    files.push({ argvIndex, resolvedPath: outerLauncher.resolvedPath });
  }
  const reviewedExecutables: { position: number; file: SystemRunApprovalFileOperand }[] = [];
  const runChildDirectly =
    direct &&
    params.plannedAllowlistArgv &&
    params.plannedAllowlistArgv.length < params.argv.length;
  for (const { argvIndex: index, resolvedPath, reviewPosition } of files) {
    let identity =
      direct && index === unwrapped.baseIndex && fileOperand?.argvIndex === index
        ? fileOperand
        : undefined;
    if (!identity) {
      const file = await snapshotFileOperandAtPath({ argvIndex: index, filePath: resolvedPath });
      const protectedChild =
        !file.ok &&
        reviewPosition !== undefined &&
        direct &&
        index === argvIndex &&
        launches.length === 1 &&
        launches[0]
          ? await protectedEnvChildIdentity(launches[0].execution, outerLauncher)
          : undefined;
      if (file.ok) {
        identity = file.snapshot;
      } else if (protectedChild) {
        identity = { argvIndex: index, ...protectedChild };
      } else {
        return file;
      }
      snapshot = {
        ...(snapshot ?? identity),
        sha256: sha256Hex(
          JSON.stringify([params.argv, params.cwd, resolvedPath, identity, snapshot]),
        ),
      };
    }
    if (reviewPosition !== undefined && (!runChildDirectly || index === argvIndex)) {
      reviewedExecutables.push({
        position: reviewPosition,
        file: runChildDirectly ? { ...identity, argvIndex: 0 } : identity,
      });
    }
  }
  if (snapshot && (directoryInput || isPosixScriptShell(name))) {
    snapshot = bindDirectory(snapshot);
  }
  return {
    ok: true,
    receivers,
    reviewedScript,
    reviewedDirectory: directoryInput || directScript || scopedDirectory,
    reviewedExecutables: reviewedExecutables.length
      ? reviewedExecutables.toSorted((a, b) => a.position - b.position).map(({ file }) => file)
      : undefined,
    guardStartup,
    guardLogin,
    unguardedLogin,
    originalLookup,
    programPreview:
      boundArgv &&
      params.bindOperand &&
      shellCommand &&
      maskExecApprovalCommand(shellCommand) !== shellCommand
        ? `Selected programs: ${formatExecCommand([
            ...launches.flatMap(({ argvIndex: index, execution }) =>
              index !== null && execution.resolvedPath ? [execution.resolvedPath] : [],
            ),
            ...pins
              .toSorted(
                (a, b) =>
                  a.step.span.startIndex - b.step.span.startIndex || b.argv.length - a.argv.length,
              )
              .map(({ resolvedPath }) => resolvedPath),
          ])}`
        : undefined,
    delegatedBuiltin,
    boundArgv,
    authorizationPlan: plan,
    snapshot,
    shellBound: snapshot !== operand.snapshot,
  };
}

export function matchSystemRunLaunchers(
  receivers: readonly SystemRunReceiver[],
  allowlist: readonly ExecAllowlistEntry[],
  unscopedChildren: ReadonlySet<number> | undefined,
  cwd?: string,
) {
  const matches = [];
  let guardStartup = false;
  const patterns: { pattern: string; argPattern: string }[] = [];
  let canSaveChildren = true;
  for (const {
    execution,
    directory,
    dynamicArguments,
    inlineShell,
    after,
    children,
  } of receivers) {
    if (after === "unbound" && children) {
      canSaveChildren &&= children.every((index) => unscopedChildren?.has(index));
    }
    const pattern = execution.resolvedRealPath;
    const windows = process.platform === "win32";
    const sameName = windows
      ? path.win32.basename(pattern ?? "").toLowerCase() ===
        path.win32.basename(execution.resolvedPath ?? "").toLowerCase()
      : path.basename(pattern ?? "") === path.basename(execution.rawExecutable);
    if (!pattern || (inlineShell !== "installed" && !sameName)) {
      continue;
    }
    const argv = dynamicArguments ? undefined : execution.argv;
    const rules = allowlist.filter(
      (entry) =>
        ((windows
          ? entry.pattern.toLowerCase() === pattern.toLowerCase()
          : entry.pattern === pattern) &&
          (!inlineShell || Boolean(entry.argPattern))) ||
        (entry.pattern === "*" && !entry.argPattern && entry.source !== "allow-always"),
    );
    const match = matchInvocation(
      directory === "guard",
      rules,
      execution,
      argv,
      process.platform,
      directory === "unbound" ? undefined : cwd,
    );
    if (match) {
      guardStartup ||= directory === "guard" && isCwdBoundHashedArgPattern(match.argPattern);
      matches.push({ ...match, resolvedPath: pattern });
    }
    if (argv && cwd && directory !== "unbound") {
      patterns.push({ pattern, argPattern: buildCwdBoundHashedArgPattern(argv, cwd) });
    }
  }
  return {
    matches,
    guardStartup,
    satisfied: matches.length === receivers.length,
    patterns,
    canSaveChildren,
    reusable: canSaveChildren && patterns.length === receivers.length,
  };
}

export function reviewedFileRequirement(files: {
  reviewedExecutables?: SystemRunApprovalFileOperand[];
  reviewedScript?: SystemRunApprovalFileOperand;
  reviewedDirectory?: boolean;
}): "identity" | "directory" | undefined {
  if (files.reviewedExecutables || files.reviewedScript) {
    return "identity";
  }
  return files.reviewedDirectory ? "directory" : undefined;
}

export async function buildSystemRunApprovalPlan(
  params: {
    ask?: ExecAsk;
    command?: unknown;
    rawCommand?: unknown;
    env?: Record<string, string> | null;
    cwd?: unknown;
    agentId?: unknown;
    sessionKey?: unknown;
  },
  bindApproval = true,
  allowlist: readonly ExecAllowlistEntry[] = [],
): Promise<
  | {
      ok: true;
      plan: SystemRunApprovalPlan;
      env: Record<string, string>;
      reviewedFileRequirement?: ReturnType<typeof reviewedFileRequirement>;
      receivers?: SystemRunReceiver[];
      boundArgv?: string[];
      delegatedBuiltin?: boolean;
      authorizationPlan?: ExecAuthorizationPlan;
      shellPayload: string | null;
      unguardedLogin?: boolean;
    }
  | SystemRunBindingFailure
> {
  let command = resolveSystemRunCommandRequest({
    command: params.command,
    rawCommand: params.rawCommand,
  });
  if (!command.ok) {
    return { ok: false, message: command.message };
  }
  if (command.argv.length === 0) {
    return { ok: false, message: "command required" };
  }
  const { previewText } = command;
  let cwd = readNonBlankString(params.cwd);
  if (bindApproval && process.platform === "win32" && command.shellPayload) {
    const dispatch = await resolveLiteralWindowsFileDispatch(
      command.argv,
      command.shellPayload,
      cwd,
    );
    if (dispatch) {
      command = resolveSystemRunCommandRequest({ command: dispatch });
      if (!command.ok) {
        return { ok: false, message: command.message };
      }
    }
  }
  const assignmentError = getEnvAssignmentError(command.argv);
  if (assignmentError) {
    return { ok: false, message: assignmentError };
  }
  if (
    bindApproval &&
    command.shellPayload === null &&
    isBlockedShellWrapperCommand(command.argv) &&
    !resolvePowerShellFileOperand(unwrapArgvForMutableOperand(command.argv).argv)
  ) {
    return {
      ok: false,
      reason: "unsupported-command-shape",
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
    };
  }
  if (!bindApproval) {
    try {
      cwd = await realpathForExec(cwd ?? process.cwd());
    } catch {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: working directory does not exist or is inaccessible",
      };
    }
  }
  const hardening = await hardenApprovedExecutionPaths({
    approvedByAsk: bindApproval,
    argv: command.argv,
    shellCommand: command.shellPayload,
    cwd,
  });
  if (!hardening.ok) {
    return hardening;
  }
  const preparedEnv = buildSystemRunPrepareCoverageEnv({ argv: hardening.argv, env: params.env });
  if (!preparedEnv.ok) {
    return preparedEnv;
  }
  const commandText = formatExecCommand(hardening.argv);
  const commandPreview = previewText && previewText !== commandText ? previewText : null;
  const mutableFileOperand = bindApproval
    ? await resolveSystemRunFiles({
        bindOperand: true,
        bindLaunchDirectory: Boolean(cwd) || params.ask === "always" || params.ask === "on-miss",
        preparingAllowlist: allowlist,
        exactCommand:
          command.shellPayload && allowlist
            ? findExactCommandDurableExecApproval({
                commandText,
                allowlist,
                commandMarkerOnly: true,
              })
            : undefined,
        approvedCwdSnapshot: hardening.approvedCwdSnapshot,
        delegated: preferMacAppExecHost,
        argv: hardening.argv,
        env: preparedEnv.env,
        cwd: hardening.cwd,
        shellCommand: command.shellPayload,
      })
    : { ok: true as const, snapshot: null, boundArgv: undefined };
  if (!mutableFileOperand.ok) {
    return mutableFileOperand;
  }
  return {
    ok: true,
    env: preparedEnv.env,
    receivers: mutableFileOperand.receivers,
    reviewedFileRequirement: bindApproval ? reviewedFileRequirement(mutableFileOperand) : undefined,
    unguardedLogin: mutableFileOperand.unguardedLogin,
    boundArgv: mutableFileOperand.boundArgv,
    delegatedBuiltin: mutableFileOperand.delegatedBuiltin,
    authorizationPlan: mutableFileOperand.authorizationPlan,
    shellPayload: command.shellPayload,
    plan: {
      argv: hardening.argv,
      cwd: hardening.cwd ?? null,
      commandText,
      commandPreview:
        mutableFileOperand.programPreview ??
        (mutableFileOperand.boundArgv
          ? maskExecApprovalCommand(
              formatExecCommand(mutableFileOperand.boundArgv),
              mutableFileOperand.boundArgv,
            )
          : commandPreview),
      agentId: normalizeNullableString(params.agentId),
      sessionKey: normalizeNullableString(params.sessionKey),
      mutableFileOperand: mutableFileOperand.snapshot ?? undefined,
    },
  };
}

export async function revalidateApprovedExecutionPaths(params: {
  cwd?: string;
  approvedCwdSnapshot?: ApprovedCwdSnapshot;
  executableBinding?: SystemRunMutableFileBinding;
}): Promise<{ kind: "cwd" | "executable"; message: string } | undefined> {
  if (
    params.approvedCwdSnapshot &&
    !(await revalidateApprovedCwdSnapshot(params.approvedCwdSnapshot))
  ) {
    return { kind: "cwd", message: APPROVAL_CWD_DRIFT_DENIED_MESSAGE };
  }
  if (params.executableBinding) {
    const current = await revalidateSystemRunMutableFileBinding({
      binding: params.executableBinding,
      cwd: params.cwd,
    });
    if (!current.ok) {
      return { kind: "executable", message: current.message };
    }
  }
  return undefined;
}
