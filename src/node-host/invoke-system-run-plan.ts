import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  normalizeNullableString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import { inspectEnvInvocation, resolveOptionCarrier } from "../infra/command-carriers.js";
import { maskExecApprovalCommand } from "../infra/exec-approval-command-display.js";
import {
  hasStableExecutableLookup,
  resolveLiteralWindowsFileDispatch,
  changesShellDirectory,
} from "../infra/exec-approvals-allowlist.js";
import type {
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
import {
  buildCwdBoundHashedArgPattern,
  hasPathSelector,
  isCwdBoundHashedArgPattern,
  isInstalledGitExecutable,
  isPosixScriptShell,
  isShellApplet,
  isTrustedSystemExecutable,
  isSystemLauncherTarget,
  isVerifiedShellApplet,
  matchAllowlist,
  matchesCwdBoundArgPattern,
  parseExecArgvToken,
  realpathForExec,
  resolveCommandResolutionFromArgv,
  resolveExternalLauncher,
  resolveExternalLaunchers,
} from "../infra/exec-command-resolution.js";
import {
  DEFAULT_SAFE_BINS,
  SAFE_BIN_PROFILES,
  validateSafeBinArgv,
} from "../infra/exec-safe-bin-policy.js";
import {
  extractEnvAssignmentKeysFromDispatchWrappers,
  isBlockedShellWrapperCommand,
  isShellWrapperInvocation,
  normalizeExecutableToken,
  POWERSHELL_WRAPPERS,
  resolveShellWrapperTransportArgv,
  unwrapKnownDispatchWrapperInvocation,
  unwrapKnownShellMultiplexerInvocation,
} from "../infra/exec-wrapper-resolution.js";
import { resolveExecWrapperTrustPlan } from "../infra/exec-wrapper-trust-plan.js";
import {
  inspectHostExecEnvOverrides,
  sanitizeHostExecEnv,
  sanitizeSystemRunEnvOverrides,
} from "../infra/host-env-security.js";
import {
  hasPosixLoginStartupBeforeScript,
  isPowerShellInlineFileCommandFlag,
  resolvePowerShellFileOperand,
  resolvePowerShellInlineCommandMatch,
} from "../infra/shell-inline-command.js";
import {
  resolvePreparedFileOperandSnapshot,
  revalidateSystemRunMutableFileBinding,
  type SystemRunMutableFileBinding,
} from "../infra/system-run-approval-binding.js";
import { isSystemRunShellBuiltin } from "../infra/system-run-approval-context.js";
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
  const envAssignmentKeys = extractEnvAssignmentKeysFromDispatchWrappers(argv);
  const envAssignmentOverrides =
    envAssignmentKeys.length > 0
      ? Object.fromEntries(envAssignmentKeys.map((key) => [key, "1"]))
      : undefined;
  const envAssignmentDiagnostics = inspectHostExecEnvOverrides({
    overrides: envAssignmentOverrides,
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
    (resolution?.wrapperChain?.length ?? 0) !== 0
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

function hasOnlyAbsoluteCatInputs(args: string[]) {
  let options = true;
  for (const arg of args) {
    const token = parseExecArgvToken(arg);
    if (options && token.kind === "terminator") {
      options = false;
    } else if (options && token.kind === "option") {
      if (
        !/^-[AbeElnstTuv]+$/u.test(arg) &&
        !/^--(?:number(?:-nonblank)?|show-(?:all|ends|tabs|nonprinting)|squeeze-blank)$/u.test(arg)
      ) {
        return false;
      }
    } else {
      options = false;
      if (token.kind !== "stdin" && !path.isAbsolute(arg)) {
        return false;
      }
    }
  }
  return true;
}

function hasDirectoryIndependentInput(program: string, args: string[]) {
  const dir = path.dirname(program);
  if (dir !== "/usr/bin" && dir !== "/bin") {
    return false;
  }
  const name = path.basename(program);
  if (name === "echo" || name === "printf") {
    return true;
  }
  if (name === "date") {
    return args.every(
      (arg) => arg === "-u" || arg === "--utc" || arg === "--universal" || arg.startsWith("+"),
    );
  }
  if (name === "cat") {
    return hasOnlyAbsoluteCatInputs(args);
  }
  const profile = SAFE_BIN_PROFILES[name];
  return (
    profile !== undefined &&
    DEFAULT_SAFE_BINS.some((bin) => bin === name) &&
    validateSafeBinArgv(args, profile, { binName: name })
  );
}

async function hasRelativeInput(program: SystemRunReceiver["execution"], cwd: string | undefined) {
  const { argv, rawExecutable, resolvedPath } = program;
  const name = normalizeExecutableToken(rawExecutable);
  if (isPosixScriptShell(name)) {
    const script = resolvePosixShellScriptOperand(argv, name);
    return script && !path.isAbsolute(argv[script.index] ?? "");
  }
  if (name === "pwd" || name === "ln") {
    return true;
  }
  const system = resolvedPath && /^\/(?:usr\/)?bin\//u.test(resolvedPath);
  for (const arg of argv.slice(1)) {
    if (
      !path.isAbsolute(arg) &&
      (system || looksLikePathToken(arg) || (await resolvesToExistingFile(arg, cwd)))
    ) {
      return true;
    }
  }
  return false;
}

function usesRelativeLock({ argv }: SystemRunReceiver["execution"]) {
  const dispatch = unwrapKnownDispatchWrapperInvocation(argv);
  return (
    dispatch.kind === "unwrapped" &&
    dispatch.wrapper === "flock" &&
    !path.isAbsolute(argv.at(-dispatch.argv.length - 1) ?? "")
  );
}

function hasScriptStartup(argv: string[]) {
  return (
    hasPosixLoginStartupBeforeScript(argv) ||
    hasPosixShellCodeLoadingOption(argv, normalizeExecutableToken(argv[0] ?? ""))
  );
}

const TOOLCHAIN_LOOKUP_DENIED =
  "SYSTEM_RUN_DENIED: The Mac app can select a different tool through xcrun. Run xcrun --find with the tool name on the Mac, then use the absolute path it returns.";

function needsToolchainLookup(dispatch: ReturnType<typeof unwrapKnownDispatchWrapperInvocation>) {
  return (
    dispatch.kind === "unwrapped" &&
    dispatch.wrapper === "xcrun" &&
    !path.isAbsolute(dispatch.argv[0] ?? "")
  );
}

export type SystemRunReceiver = {
  execution: Awaited<ReturnType<typeof resolveExternalLauncher>>;
  argvIndex: number | null;
  changedDirectory?: boolean;
  loginPath?: "carried" | "unbound";
  dynamicArguments?: boolean;
  inlineShell?: "installed" | "private";
};

function shellSteps(plan: ExecAuthorizationPlan) {
  const steps: {
    step?: ExecAuthorizationCandidate["sourceStep"];
    segment: ExecCommandSegment;
    index?: number;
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
  loginPath?: SystemRunReceiver["loginPath"];
  changedDirectory: boolean;
  launchers: SystemRunReceiver["execution"][];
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
      external = zsh;
    } else if (wrapper !== "builtin" || !(zsh || name === "bash" || (mac && name === "sh"))) {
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
    plan: { ...plan, wrapperInvocations: remaining },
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
) {
  const mac = delegated || process.platform === "darwin";
  const selected = selectShellDispatch(argv, owner.shell, mac);
  const { exec, external, explicit } = selected;
  const program = selected.argv[0] ?? "";
  const builtin = !external && isSystemRunShellBuiltin(program, owner.shell, mac, owner.target);
  if (selected.unbound || (explicit && !builtin) || (delegated && builtin === null)) {
    return { launchers: [], unbound: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  if (builtin) {
    return { launchers: [], builtin, program };
  }
  let plan = selected.plan;
  const { launchers } = await resolveExternalLaunchers({
    ...lookup,
    argv: selected.argv,
    directPlan: plan,
    shellCommand: false,
  });
  let changedAt = owner.changedLookup ? 0 : exec?.clearsEnvironment ? 1 : undefined;
  while (plan.blockedWrapper === "env") {
    const { prelude, changesLookup, uncertainCwd } = inspectEnvInvocation(plan.argv);
    if (uncertainCwd || prelude?.splitArgv) {
      return { launchers, unbound: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
    if (!prelude) {
      break;
    }
    const child = plan.argv.slice(prelude.commandIndex);
    if (changesLookup) {
      changedAt ??= launchers.length;
    }
    plan = resolveExecWrapperTrustPlan(child);
    const inner = await resolveExternalLaunchers({
      ...lookup,
      argv: child,
      directPlan: plan,
      shellCommand: false,
    });
    launchers.push(...inner.launchers);
  }
  const token = plan.argv[0] ?? "";
  if (
    changedAt !== undefined &&
    ((launchers.length >= changedAt && !path.isAbsolute(token)) ||
      launchers.slice(changedAt).some(({ rawExecutable }) => !path.isAbsolute(rawExecutable)))
  ) {
    return { launchers, unbound: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  if (
    delegated &&
    launchers.some((launcher) =>
      needsToolchainLookup(unwrapKnownDispatchWrapperInvocation(launcher.argv)),
    )
  ) {
    return { launchers, unbound: TOOLCHAIN_LOOKUP_DENIED };
  }
  if (plan.blockedWrapper && launchers.at(-1)?.argv.length !== plan.argv.length) {
    launchers.push(await resolveExternalLauncher(plan.argv, lookup));
  } else if (!plan.blockedWrapper) {
    const primary = await resolveExternalLauncher(plan.argv, lookup);
    if (!isPosixScriptShell(token)) {
      return { launchers, primary };
    }
    const shell = selectSystemRunShell(plan.argv);
    const startup =
      (shell ? shell.startup : hasScriptStartup(plan.argv)) ||
      (exec?.argv.length === plan.argv.length && (exec.login || exec.argv0?.startsWith("-")));
    if (!shell) {
      return { launchers, primary, startup };
    }
    launchers.push(primary);
    return { launchers, inner: primary, startup, changedLookup: changedAt !== undefined };
  }
  return { launchers };
}

export async function resolveSystemRunFiles(params: {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  cwd: string | undefined;
  shellCommand: string | null;
  bindOperand: boolean;
  approvedCwdSnapshot?: ApprovedCwdSnapshot;
  reviewed?: boolean;
  cwdBoundSegments?: ReadonlySet<number>;
  delegated?: boolean;
  authorizationPlan?: ExecAuthorizationPlan;
}): Promise<
  | SystemRunBindingFailure
  | {
      ok: true;
      snapshot: SystemRunApprovalFileOperand | null;
      shellBound?: boolean;
      delegatedArgv?: string[];
      programPreview?: string;
      lookupName?: string;
      unguardedLogin?: boolean;
      guardLogin?: boolean;
      guardStartup?: boolean;
      delegatedBuiltin?: boolean;
      authorizationPlan?: ExecAuthorizationPlan;
      receivers?: SystemRunReceiver[];
    }
> {
  const operand = params.bindOperand
    ? await resolvePreparedFileOperandSnapshot(params)
    : { ok: true as const, snapshot: null };
  if (!operand.ok || process.platform === "win32") {
    return operand;
  }
  const selection = selectSystemRunShell(params.argv);
  const transport = selection?.shell;
  const unwrapped = unwrapArgvForMutableOperand(params.argv);
  const shell = transport ?? unwrapped.argv;
  const name = shell[0] ?? "";
  if (!transport) {
    if (!isPosixScriptShell(name)) {
      return operand;
    }
    if (
      (params.bindOperand || params.reviewed || params.cwdBoundSegments?.size) &&
      hasScriptStartup(shell)
    ) {
      return { ok: false, message: LOGIN_CWD_DENIED };
    }
    if (!operand.snapshot) {
      return operand;
    }
  }
  if (POWERSHELL_WRAPPERS.has(normalizeExecutableToken(name))) {
    const { valueTokenIndex } = resolvePowerShellInlineCommandMatch(shell);
    if (
      valueTokenIndex !== null &&
      isPowerShellInlineFileCommandFlag(shell[valueTokenIndex - 1] ?? "")
    ) {
      return operand;
    }
  }
  if (unwrapped.uncertainCwd || unwrapped.unboundLauncher) {
    return { ok: false as const, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  let argvIndex = selection?.index ?? params.argv.length - shell.length;
  if (unwrapped.opaqueMultiplexerSeen) {
    argvIndex -= params.argv[argvIndex - 1] === "--" ? 2 : 1;
    if (unwrapKnownShellMultiplexerInvocation(params.argv.slice(argvIndex)).kind !== "unwrapped") {
      return { ok: false as const, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
  }
  const launches: (SystemRunReceiver & { step?: ExecAuthorizationCandidate["sourceStep"] })[] = [];
  const files: { argvIndex: number; resolvedPath: string }[] = [];
  const lookup = { cwd: params.cwd, env: params.env, shellCommand: false };
  for (let index = 0; index < argvIndex;) {
    const argv = params.argv.slice(index);
    const prefix = unwrapKnownDispatchWrapperInvocation(argv);
    if (params.delegated && needsToolchainLookup(prefix)) {
      return { ok: false, message: TOOLCHAIN_LOOKUP_DENIED };
    }
    if (prefix.kind !== "unwrapped" || prefix.argv.length >= argv.length) {
      return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
    launches.push({ execution: await resolveExternalLauncher(argv, lookup), argvIndex: index });
    index += argv.length - prefix.argv.length;
  }
  const outerLauncher = await resolveExternalLauncher(params.argv.slice(argvIndex), lookup);
  launches.push({ execution: outerLauncher, argvIndex });
  let delegatedArgv: string[] | undefined;
  let lookupName: string | undefined;
  const outer: ShellScope = {
    shell: name,
    target: outerLauncher.resolvedRealPath,
    changedDirectory: false,
    launchers: launches.map((launch) => launch.execution),
  };
  if (selection?.startup) {
    outer.loginPath =
      !params.delegated && carriesLoginPath(params.argv, params.env) ? "carried" : "unbound";
  }
  let unguardedLogin = outer.loginPath === "unbound";
  let guardLogin = false;
  let delegatedBuiltin = false;
  let directoryInput = false;
  const directoryLaunchers = new Set<SystemRunReceiver["execution"]>();
  const pins: Parameters<typeof renderBoundShellLaunchers>[1] = [];
  const scopes = new Map<string, ShellScope & { step: ExecAuthorizationCandidate["sourceStep"] }>();
  let plan = params.authorizationPlan;
  if (params.shellCommand && isPosixScriptShell(name)) {
    plan ??= await planShellAuthorization({
      command: params.shellCommand,
      shellArgv: shell,
      env: params.env,
      cwd: params.cwd,
    });
    const payload = { ...lookup, shellCommand: true };
    const candidates = plan.groups.flatMap((group) => group.candidates);
    for (const { step, segment, index } of shellSteps(plan)) {
      const owner = (step?.parentCommandId && scopes.get(step.parentCommandId)) || outer;
      const { changedDirectory, loginPath } = owner;
      const scoped = index !== undefined && params.cwdBoundSegments?.has(index) === true;
      const context = {
        argvIndex: null,
        changedDirectory,
        loginPath,
        dynamicArguments: !hasLiteralShellWords(segment),
      };
      const {
        launchers,
        primary,
        builtin,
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
      );
      if (unbound || (params.delegated && primary && !primary.resolvedPath)) {
        return { ok: false, message: unbound ?? APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
      }
      delegatedBuiltin ||= Boolean(params.delegated && builtin);
      unguardedLogin ||= Boolean(startup);
      const chain = [...owner.launchers, ...launchers];
      if (step?.id) {
        scopes.set(step.id, {
          step,
          shell: inner?.rawExecutable ?? owner.shell,
          target: inner ? inner.resolvedRealPath : owner.target,
          changedLookup: changedLookup ?? owner.changedLookup,
          loginPath: startup ? "unbound" : loginPath,
          changedDirectory,
          launchers: chain,
        });
      }
      owner.changedDirectory ||= changesShellDirectory(segment);
      if (startup && !inner && (scoped || params.bindOperand || params.reviewed)) {
        return { ok: false, message: LOGIN_CWD_DENIED };
      }
      if (loginPath || scoped || params.bindOperand || params.reviewed) {
        const args = primary?.argv.slice(1) ?? [];
        const relativeProgram =
          primary &&
          hasPathSelector(primary.rawExecutable) &&
          !path.isAbsolute(primary.rawExecutable);
        const lock = launchers.findLastIndex(usesRelativeLock);
        const independent =
          !relativeProgram &&
          ((!context.dynamicArguments &&
            builtin &&
            ["echo", "printf", "print", "string", "help"].includes(builtinName)) ||
            (primary?.resolvedPath &&
              (!context.dynamicArguments ||
                ["echo", "printf"].includes(path.basename(primary.resolvedPath))) &&
              hasDirectoryIndependentInput(primary.resolvedPath, args) &&
              primary.resolvedRealPath &&
              (await isSystemLauncherTarget(primary.resolvedPath, primary.resolvedRealPath))));
        const childInput =
          !independent &&
          (context.dynamicArguments ||
            relativeProgram ||
            builtinName === "pwd" ||
            (builtin && builtinName !== "command" && segment.argv.length > 1) ||
            (primary && (await hasRelativeInput(primary, params.cwd))));
        directoryInput ||= childInput || lock >= 0;
        const childBound = childInput || (scoped && !independent && primary);
        if (scoped || params.bindOperand || params.reviewed) {
          let end = lock >= 0 ? owner.launchers.length + lock + 1 : 0;
          if (childBound) {
            end = chain.length;
          } else if (scoped && inner) {
            end = chain.length - 1;
          }
          for (const launcher of chain.slice(0, end)) {
            directoryLaunchers.add(launcher);
          }
        }
        const localSearch =
          loginPath && primary && !path.isAbsolute(primary.rawExecutable) && !params.delegated;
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
            (params.reviewed && (!independent || lock >= 0)) ||
            (params.bindOperand && lock >= 0) ||
            (localSearch && !hasStableExecutableLookup(primary.rawExecutable, primary, params.env)))
        ) {
          if (loginPath === "unbound") {
            return { ok: false, message: LOGIN_CWD_DENIED };
          }
          guardLogin = true;
        }
      }
      if (primary?.resolvedPath) {
        const { resolvedPath, rawExecutable, argv } = primary;
        const pin = params.delegated && !path.isAbsolute(rawExecutable);
        if (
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
          lookupName = rawExecutable;
        }
        if (
          params.bindOperand &&
          resolvedPath !== operand.snapshot?.path &&
          (pin || (await pathLooksMutableForShellPayload(resolvedPath)))
        ) {
          files.push({ argvIndex, resolvedPath });
        }
        if (pin) {
          if (!step) {
            return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
          }
          pins.push({ step, argv, resolvedPath });
        }
      }
      for (const execution of launchers) {
        launches.push({ ...context, execution, step });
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
      (launch.loginPath === "unbound" && !path.isAbsolute(rawExecutable)) ||
      ((launch.loginPath || launch.changedDirectory) &&
        !hasStableExecutableLookup(rawExecutable, execution, params.env)) ||
      (await isAmbiguousShellScriptPath(rawExecutable, params.cwd))
    ) {
      return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
    const installed = await isTrustedSystemExecutable(rawExecutable, execution);
    const trusted =
      installed ||
      (resolvedPath !== resolvedRealPath &&
        (await isTrustedSystemExecutable(rawExecutable, execution, true)));
    const invocation = index === argvIndex ? shell : execution.argv;
    const mode =
      isPosixScriptShell(invocation[0] ?? "") &&
      (index === argvIndex ? selection : selectSystemRunShell(invocation));
    if (directoryLaunchers.has(execution)) {
      const program = normalizeExecutableToken(invocation[0] ?? "");
      const startup =
        mode &&
        !mode.startup &&
        (program === "zsh" || (process.platform === "linux" && program === "bash"));
      if (!trusted || (startup && (params.delegated || index !== argvIndex))) {
        return {
          ok: false,
          message:
            "SYSTEM_RUN_DENIED: this wrapper cannot keep the command in the approved directory. Run directly, use a compatible wrapper or verified Bash, or select an equivalent absolute input path.",
        };
      }
      guardStartup ||= Boolean(startup);
    }
    if (
      !trusted ||
      (mode && !mode.ordinary) ||
      hasPosixShellCodeLoadingOption(invocation, normalizeExecutableToken(invocation[0] ?? ""))
    ) {
      receivers.push(mode ? { ...launch, inlineShell: trusted ? "installed" : "private" } : launch);
    }
    if (installed && path.isAbsolute(rawExecutable) && !(index === argvIndex && directoryInput)) {
      continue;
    }
    if (params.delegated && !path.isAbsolute(rawExecutable)) {
      if (index !== null) {
        delegatedArgv ??= [...params.argv];
        delegatedArgv[index] = resolvedPath;
      } else if (launch.step) {
        pins.push({ step: launch.step, argv: execution.argv, resolvedPath });
      } else {
        return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
      }
    }
    files.push({ argvIndex: index ?? argvIndex, resolvedPath });
  }
  if (pins.length && params.shellCommand) {
    const rendered = renderBoundShellLaunchers(params.shellCommand, pins, scopes);
    const argv = delegatedArgv ?? params.argv;
    const pinned =
      rendered.ok &&
      replacePosixShellInlineCommand({
        argv,
        oldCommand: params.shellCommand,
        nextCommand: rendered.command,
      });
    if (!pinned) {
      return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
    delegatedArgv = pinned;
  }
  let snapshot = operand.snapshot;
  for (const { argvIndex: index, resolvedPath } of files) {
    const file = await snapshotFileOperandAtPath({ argvIndex: index, filePath: resolvedPath });
    if (!file.ok) {
      return file;
    }
    snapshot = {
      ...(snapshot ?? file.snapshot),
      sha256: sha256Hex(
        JSON.stringify([params.argv, params.cwd, resolvedPath, file.snapshot, snapshot]),
      ),
    };
  }
  const stat = params.approvedCwdSnapshot?.stat;
  if (snapshot && stat && isPosixScriptShell(name)) {
    snapshot = {
      ...snapshot,
      sha256: sha256Hex(JSON.stringify([snapshot, params.cwd, String(stat.dev), String(stat.ino)])),
    };
  }
  return {
    ok: true,
    receivers,
    guardStartup,
    guardLogin,
    unguardedLogin,
    lookupName,
    programPreview:
      delegatedArgv &&
      params.bindOperand &&
      params.shellCommand &&
      maskExecApprovalCommand(params.shellCommand) !== params.shellCommand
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
    delegatedArgv,
    authorizationPlan: plan,
    snapshot,
    shellBound: snapshot !== operand.snapshot,
  };
}

export function matchSystemRunLaunchers(
  receivers: readonly SystemRunReceiver[],
  allowlist: readonly ExecAllowlistEntry[],
  cwd?: string,
) {
  const matches = [];
  let guardLogin = false;
  const patterns: { pattern: string; argPattern: string }[] = [];
  for (const {
    execution,
    changedDirectory,
    loginPath,
    dynamicArguments,
    inlineShell,
  } of receivers) {
    const pattern = execution.resolvedRealPath;
    if (
      !pattern ||
      (inlineShell !== "installed" &&
        path.basename(pattern) !== path.basename(execution.rawExecutable))
    ) {
      continue;
    }
    const argv = dynamicArguments ? undefined : execution.argv;
    const directory = changedDirectory || loginPath === "unbound" ? undefined : cwd;
    const rules = allowlist.filter(
      (entry) =>
        (entry.pattern === pattern && (!inlineShell || Boolean(entry.argPattern))) ||
        (entry.pattern === "*" && !entry.argPattern && entry.source !== "allow-always"),
    );
    const match =
      (loginPath === "carried" && directory
        ? matchAllowlist(rules, execution, argv, process.platform)
        : null) ?? matchAllowlist(rules, execution, argv, process.platform, directory);
    if (match) {
      guardLogin ||= loginPath === "carried" && isCwdBoundHashedArgPattern(match.argPattern);
      matches.push({ ...match, resolvedPath: pattern });
    }
    if (argv && directory) {
      patterns.push({ pattern, argPattern: buildCwdBoundHashedArgPattern(argv, directory) });
    }
  }
  return {
    matches,
    guardLogin,
    satisfied: matches.length === receivers.length,
    patterns,
    reusable: patterns.length === receivers.length,
  };
}

export async function buildSystemRunApprovalPlan(
  params: {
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
      receivers?: SystemRunReceiver[];
      delegatedArgv?: string[];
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
        approvedCwdSnapshot: hardening.approvedCwdSnapshot,
        delegated: preferMacAppExecHost,
        argv: hardening.argv,
        env: preparedEnv.env,
        cwd: hardening.cwd,
        shellCommand: command.shellPayload,
      })
    : { ok: true as const, snapshot: null, delegatedArgv: undefined };
  if (!mutableFileOperand.ok) {
    return mutableFileOperand;
  }
  if (
    mutableFileOperand.snapshot &&
    command.shellPayload === null &&
    !resolveShellWrapperTransportArgv(hardening.argv)
  ) {
    const { argv, launchers } = unwrapArgvForMutableOperand(hardening.argv);
    if (isPosixScriptShell(argv[0] ?? "")) {
      for (const name of [...launchers, argv[0] ?? ""]) {
        const execution = await resolveExternalLauncher([name], {
          cwd: hardening.cwd,
          shellCommand: false,
        });
        const { resolvedPath } = execution;
        if (resolvedPath && !(await pathLooksMutableForShellPayload(resolvedPath))) {
          continue;
        }
        if (!launchers.length && resolvedPath && hardening.cwd) {
          if (await isInstalledGitExecutable(execution, "shell")) {
            continue;
          }
          const hash = buildCwdBoundHashedArgPattern(argv, hardening.cwd, process.platform);
          if (
            allowlist.some(
              (entry) => entry.pattern === resolvedPath && matchesCwdBoundArgPattern(entry, hash),
            )
          ) {
            continue;
          }
          return {
            ok: false,
            message:
              "SYSTEM_RUN_DENIED: approval cannot verify the shell launcher. No approval request was created. Use a trusted installation of the intended shell where the node account cannot change the launcher, its directory or any symlinks. Then review the command interactively with that absolute path and the same working directory.",
          };
        }
        return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
      }
    }
  }
  return {
    ok: true,
    env: preparedEnv.env,
    receivers: mutableFileOperand.receivers,
    unguardedLogin: mutableFileOperand.unguardedLogin,
    delegatedArgv: mutableFileOperand.delegatedArgv,
    delegatedBuiltin: mutableFileOperand.delegatedBuiltin,
    authorizationPlan: mutableFileOperand.authorizationPlan,
    shellPayload: command.shellPayload,
    plan: {
      argv: hardening.argv,
      cwd: hardening.cwd ?? null,
      commandText,
      commandPreview:
        mutableFileOperand.programPreview ??
        (mutableFileOperand.delegatedArgv
          ? maskExecApprovalCommand(
              formatExecCommand(mutableFileOperand.delegatedArgv),
              mutableFileOperand.delegatedArgv,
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
