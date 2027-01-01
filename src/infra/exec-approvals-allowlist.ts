import { stat } from "node:fs/promises";
import path from "node:path";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  isInterpreterLikeAllowlistPattern,
  resolveProgramFile,
} from "./command-analysis/inline-eval.js";
import { detectInlineEvalArgv } from "./command-analysis/risks.js";
import { isSystemRunShellBuiltin } from "./command-carriers.js";
import { sha256Hex } from "./crypto-digest.js";
import {
  isDispatchWrapperExecutable,
  resolveDispatchWrapperTrustPlan,
} from "./dispatch-wrapper-resolution.js";
import {
  isWindowsPlatform,
  matchAllowlist,
  buildCwdBoundHashedArgPattern,
  resolveExecutableTrustPath,
  resolveExecutionTargetCandidatePath,
  resolveExecutionTargetResolution,
  resolveExecutionTargetTrustPath,
  resolveCommandResolutionFromArgv,
  resolvePlannedSegmentArgv,
  resolvePolicyTargetCandidatePath,
  resolvePolicyTargetResolution,
  resolvePolicyTargetTrustPath,
  type ExecCommandAnalysis,
  type ExecCommandSegment,
  type ExecutableResolution,
} from "./exec-approvals-analysis.js";
import type { AllowAlwaysPattern, ExecAllowlistEntry } from "./exec-approvals.types.js";
import {
  canUseReusableWrapperPayloadCandidates,
  isPathScopedExecutableToken,
  planShellAuthorization,
  type ExecAuthorizationPlan,
} from "./exec-authorization-plan.js";
import {
  type CommandResolution,
  type ShellLauncher,
  bindSandboxProfile,
  hasLauncherParent,
  isCwdBoundHashedArgPattern,
  isInstalledGitExecutable,
  installedNodeLauncherName,
  isInstalledPowerShell,
  isPosixScriptShell,
  isShellApplet,
  isTransparentEnv,
  isTrustedSystemExecutable,
  isVerifiedShellApplet,
  matchingAllowlistEntries,
  requiresExecApprovalRenewal,
  resolveExecutableRealPath,
  resolveExternalLaunchers,
  sandboxProfileOperand,
} from "./exec-command-resolution.js";
import {
  DEFAULT_SAFE_BINS,
  SAFE_BIN_PROFILES,
  type SafeBinProfile,
  validateSafeBinArgv,
} from "./exec-safe-bin-policy.js";
import { isTrustedSafeBinPath } from "./exec-safe-bin-trust.js";
import { isSafeBuiltinSegment } from "./exec-safe-builtins.js";
import {
  extractBindableShellWrapperInlineCommand,
  hasPosixShellStartupBeforeInlineCommand,
  isShellWrapperExecutable,
  normalizeExecutableToken,
  POSIX_PARSEABLE_SHELL_WRAPPERS,
  POSIX_SHELL_WRAPPERS,
  POWERSHELL_WRAPPERS,
  resolveShellWrapperTransportArgv,
} from "./exec-wrapper-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import { expandHomePrefix } from "./home-dir.js";
import {
  hasKnownPackageManagerExecContextOptions,
  resolveKnownPackageManagerExecInvocation,
} from "./package-manager-exec-wrapper.js";
import {
  POSIX_INLINE_COMMAND_FLAGS,
  canUsePowerShellScriptRule,
  isDirectShellPositionalCarrierCommand,
  resolveInlineCommandMatch,
  resolvePowerShellFileOperand,
  resolvePowerShellInvocation,
} from "./shell-inline-command.js";
import { resolvesToExistingFile } from "./system-run-mutable-file-policy.js";
import {
  hasLiteralShellWords,
  isAmbiguousShellScriptPath,
  resolvePosixShellScriptOperand,
} from "./system-run-shell-file-operand.js";
import {
  analyzeWindowsShellCommand,
  isDirectWindowsShellPayload,
  isLiteralWindowsDispatch,
} from "./windows-shell-command.js";

function hasShellLineContinuation(command: string): boolean {
  return /\\(?:\r\n|\n|\r)/.test(command);
}

export function resolveSafeBins(entries?: readonly string[] | null): Set<string> {
  const bins = entries === undefined ? DEFAULT_SAFE_BINS : entries;
  return new Set(
    Array.isArray(bins)
      ? bins.map((entry) => normalizeLowercaseStringOrEmpty(entry)).filter(Boolean)
      : [],
  );
}

async function isSafeBinUsage(params: {
  argv: string[];
  resolution: ExecutableResolution | null;
  safeBins: Set<string>;
  platform?: string | null;
  trustedSafeBinDirs?: ReadonlySet<string>;
  safeBinProfiles?: Readonly<Record<string, SafeBinProfile>>;
}): Promise<boolean> {
  if (isWindowsPlatform(params.platform ?? process.platform)) {
    return false;
  }
  const resolution = params.resolution;
  const execName = normalizeOptionalLowercaseString(resolution?.executableName);
  if (!execName) {
    return false;
  }
  if (!params.safeBins.has(execName)) {
    return false;
  }
  const trustPath = await resolveExecutableTrustPath(resolution);
  if (!trustPath) {
    return false;
  }
  if (
    !(await isTrustedSafeBinPath({
      resolvedPath: trustPath,
      trustedDirs: params.trustedSafeBinDirs,
    }))
  ) {
    return false;
  }
  const argv = params.argv.slice(1);
  const safeBinProfiles = params.safeBinProfiles ?? SAFE_BIN_PROFILES;
  const profile = safeBinProfiles[execName];
  if (!profile) {
    return false;
  }
  return validateSafeBinArgv(argv, profile, { binName: execName });
}

export { requiresExecApprovalRenewal };

export function execApprovalRenewalHint(
  allowlist: readonly ExecAllowlistEntry[],
  platform?: string | null,
): string {
  return allowlist.some((entry) => requiresExecApprovalRenewal(entry, platform))
    ? '\nOlder saved approvals may need renewal. Review the command in an interactive session with the same host, agent and working directory. If you intend to run it, choose "Always allow here" when offered.'
    : "";
}

export type ExecAllowlistEvaluation = {
  allowlistSatisfied: boolean;
  cwdBoundSegments?: Map<number, ShellLauncher | "child" | "saved-invocation">;
  boundScriptSegments?: Set<number>;
  windowsScriptBinding?: string;
  powerShellRenewal?: boolean;
  allowlistMatches: Array<ExecAllowlistEntry & { resolvedPath?: string }>;
  segmentAllowlistEntries: Array<ExecAllowlistEntry | null>;
  segmentSatisfiedBy: ExecSegmentSatisfiedBy[];
};

export type ExecSegmentSatisfiedBy =
  | "allowlist"
  | "safeBins"
  | "inlineChain"
  | "safeBuiltins"
  | "skills"
  | null;
export type SkillBinTrustEntry = {
  name: string;
  resolvedPath: string;
};
type ExecAllowlistContext = {
  directNode?: boolean;
  allowlist: ExecAllowlistEntry[];
  safeBins: Set<string>;
  safeBinProfiles?: Readonly<Record<string, SafeBinProfile>>;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
  trustedSafeBinDirs?: ReadonlySet<string>;
  skillBins?: readonly SkillBinTrustEntry[];
  autoAllowSkills?: boolean;
  allowShellBuiltins?: boolean;
  enforcePlannedArgv?: boolean;
  shellArgv?: readonly string[];
  transportArgv?: string[];
  renderTransport?: (analysis: ExecAllowlistAnalysis) => string[] | null;
  transportDispatch?: ShellLauncher[];
  remoteAbsolutePaths?: boolean;
  preparedDispatch?: ReadonlyMap<string, ShellLauncher>;
  unknownInheritedEnv?: boolean;
};

function segmentShell(segment: ExecCommandSegment, context: ExecAllowlistContext) {
  const wrapper = segment.shellWrapper?.argv;
  return (wrapper && resolveShellWrapperTransportArgv(wrapper)?.[0]) ?? context.shellArgv?.[0];
}

function hasSafeBuiltin(segment: ExecCommandSegment, context: ExecAllowlistContext) {
  if (
    !context.allowShellBuiltins ||
    !isSafeBuiltinSegment({ segment, platform: context.platform })
  ) {
    return false;
  }
  const shell = segmentShell(segment, context);
  return (
    !shell ||
    isSystemRunShellBuiltin(segment.argv[0] ?? "", shell, context.platform === "darwin") === true
  );
}

function normalizeSkillBinResolvedPath(value: string | undefined): string | null {
  const trimmed = normalizeOptionalString(value);
  if (!trimmed) {
    return null;
  }
  const resolved = path.resolve(trimmed);
  if (process.platform === "win32") {
    return normalizeLowercaseStringOrEmpty(resolved.replace(/\\/g, "/"));
  }
  return resolved;
}

function buildSkillBinTrustIndex(
  entries: readonly SkillBinTrustEntry[] | undefined,
): Map<string, Set<string>> {
  const trustByName = new Map<string, Set<string>>();
  if (!entries || entries.length === 0) {
    return trustByName;
  }
  for (const entry of entries) {
    const name = normalizeOptionalLowercaseString(entry.name);
    const resolvedPath = normalizeSkillBinResolvedPath(entry.resolvedPath);
    if (!name || !resolvedPath) {
      continue;
    }
    const paths = trustByName.get(name) ?? new Set<string>();
    paths.add(resolvedPath);
    trustByName.set(name, paths);
  }
  return trustByName;
}

async function isSkillAutoAllowedSegment(params: {
  segment: ExecCommandSegment;
  allowSkills: boolean;
  skillBinTrust: ReadonlyMap<string, ReadonlySet<string>>;
}): Promise<boolean> {
  if (!params.allowSkills) {
    return false;
  }
  const resolution = params.segment.resolution;
  const execution = resolveExecutionTargetResolution(resolution);
  const trustPath = await resolveExecutionTargetTrustPath(resolution);
  if (!execution?.resolvedPath || !trustPath) {
    return false;
  }
  const rawExecutable = execution.rawExecutable?.trim() ?? "";
  if (!rawExecutable || isPathScopedExecutableToken(rawExecutable)) {
    return false;
  }
  const executableName = normalizeOptionalLowercaseString(execution.executableName);
  const resolvedPath = normalizeSkillBinResolvedPath(trustPath);
  if (!executableName || !resolvedPath) {
    return false;
  }
  return Boolean(params.skillBinTrust.get(executableName)?.has(resolvedPath));
}

const MAX_SHELL_WRAPPER_INLINE_EVAL_DEPTH = 3;

type SegmentMatchEvaluation = {
  scoped?: ShellLauncher;
  powerShellRenewal?: boolean;
  boundScript?: boolean;
  windowsScriptBinding?: string;
  effectiveArgv: string[];
  inlineCommand: string | null;
  match: ExecAllowlistEntry | null;
  matches: ExecAllowlistEntry[];
};

const MAX_PACKAGE_MANAGER_EXEC_UNWRAP_DEPTH = 6;

type PackageManagerTrustTarget =
  | { kind: "blocked" }
  | { kind: "not-package-manager"; argv: string[] }
  | { kind: "package-manager"; argv: string[]; payloadArgv: string[] };
function resolvePackageManagerTrustTargetArgv(
  argv: string[],
  platform: NodeJS.Platform = process.platform,
): PackageManagerTrustTarget {
  let current = argv;
  let packageManagerArgv: string[] | undefined;
  for (let depth = 0; depth < MAX_PACKAGE_MANAGER_EXEC_UNWRAP_DEPTH; depth += 1) {
    const dispatchPlan = resolveDispatchWrapperTrustPlan(current, undefined, platform);
    if (dispatchPlan.policyBlocked) {
      return { kind: "blocked" };
    }
    current = dispatchPlan.argv;
    const packageManagerExec = resolveKnownPackageManagerExecInvocation(current);
    if (
      packageManagerExec.kind === "unwrapped" &&
      hasKnownPackageManagerExecContextOptions(current)
    ) {
      return { kind: "blocked" };
    }
    if (packageManagerExec.kind === "unsafe-exec") {
      return { kind: "blocked" };
    }
    if (packageManagerExec.kind !== "unwrapped") {
      if (!packageManagerArgv) {
        return { kind: "not-package-manager", argv: current };
      }
      const payloadPlan = resolveExecWrapperTrustPlan(current, undefined, platform);
      if (
        payloadPlan.policyBlocked ||
        (payloadPlan.shellWrapperExecutable && payloadPlan.shellInlineCommand)
      ) {
        return { kind: "blocked" };
      }
      return { kind: "package-manager", argv: packageManagerArgv, payloadArgv: payloadPlan.argv };
    }
    packageManagerArgv ??= current;
    current = packageManagerExec.argv;
  }
  return { kind: "blocked" };
}

function executableResolutionsReferToSameTarget(
  left: ExecutableResolution | null,
  right: ExecutableResolution | null,
): boolean {
  if (!left || !right) {
    return false;
  }
  return (
    left.rawExecutable === right.rawExecutable &&
    left.resolvedPath === right.resolvedPath &&
    left.resolvedRealPath === right.resolvedRealPath &&
    left.executableName === right.executableName
  );
}

export function matchesWindowsDispatchScript(
  segment: ExecCommandSegment,
  transport: string[],
  cwd: string,
  patterns: AllowAlwaysPattern[],
) {
  const receiver = segment.resolution?.effectiveArgv;
  const rule = patterns.at(-1);
  if (
    !receiver ||
    !rule ||
    !segment.resolution?.dispatch ||
    patterns.length !== segment.resolution.dispatch.length + 1 ||
    !isLiteralWindowsDispatch(segment.raw, segment, transport)
  ) {
    return false;
  }
  const file = resolvePowerShellFileOperand(receiver, "win32");
  return Boolean(
    file &&
    path.win32.isAbsolute(file.token) &&
    matchesWindowsPowerShellScriptRule([{ ...segment, argv: receiver }], cwd, rule, transport),
  );
}

export function matchInvocation(
  preferUnscoped: boolean,
  ...args: Parameters<typeof matchingAllowlistEntries>
) {
  let scoped: ExecAllowlistEntry | null = null;
  for (const entry of matchingAllowlistEntries(...args)) {
    if (!preferUnscoped || !isCwdBoundHashedArgPattern(entry.argPattern)) {
      return entry;
    }
    scoped ??= entry;
  }
  return scoped;
}

async function matchDispatch(
  resolution: CommandResolution | null,
  context: Pick<
    ExecAllowlistContext,
    | "allowlist"
    | "cwd"
    | "platform"
    | "remoteAbsolutePaths"
    | "preparedDispatch"
    | "transportArgv"
    | "directNode"
  >,
  rendered?: string[] | null,
) {
  if (
    rendered === null ||
    (rendered && rendered.length !== resolution?.dispatch?.[0]?.argv.length)
  ) {
    return null;
  }
  const matches = [];
  let scoped: ShellLauncher | undefined;
  for (const selected of resolution?.dispatch ?? []) {
    const prepared = context.preparedDispatch?.get(JSON.stringify(selected.argv));
    if (context.preparedDispatch && !prepared && hasLauncherParent(selected.rawExecutable)) {
      return null;
    }
    const launcher =
      prepared ??
      (rendered ? { ...selected, argv: rendered.slice(-selected.argv.length) } : selected);
    const installed = prepared && installedNodeLauncherName(prepared);
    if (prepared ? installed === "env" : await isTransparentEnv(launcher)) {
      continue;
    }
    const remote =
      !prepared &&
      context.remoteAbsolutePaths &&
      !isWindowsPlatform(context.platform) &&
      process.platform !== "win32" &&
      path.posix.isAbsolute(launcher.rawExecutable);
    const target = remote ? launcher.rawExecutable : launcher.resolvedRealPath;
    if (
      !target ||
      (!prepared && (await isAmbiguousShellScriptPath(launcher.rawExecutable, context.cwd)))
    ) {
      return null;
    }
    const trusted = prepared
      ? installed
      : await isTrustedSystemExecutable(launcher.rawExecutable, launcher);
    const rules = trusted
      ? context.allowlist
      : context.allowlist.filter((entry) => entry.pattern === target || entry.pattern === "*");
    if (!rules.length) {
      return null;
    }
    if (
      sandboxProfileOperand(launcher.argv) !== undefined &&
      !(context.preparedDispatch || context.remoteAbsolutePaths
        ? prepared?.profileArgPattern
        : await bindSandboxProfile(launcher, context.cwd))
    ) {
      return null;
    }
    const match = matchInvocation(
      Boolean(
        (context.transportArgv || context.directNode) && !isWindowsPlatform(context.platform),
      ),
      rules,
      remote ? { ...launcher, resolvedPath: target, resolvedRealPath: target } : launcher,
      launcher.argv,
      context.platform,
      context.cwd,
      true,
      launcher.profileArgPattern,
    );
    if (!match) {
      return null;
    }
    if (isCwdBoundHashedArgPattern(match.argPattern)) {
      scoped = selected;
    }
    matches.push({ ...match, resolvedPath: target });
  }
  return { matches, scoped };
}

async function resolveSegmentAllowlistMatch(params: {
  segment: ExecCommandSegment;
  requireArguments?: boolean;
  context: ExecAllowlistContext;
  deferDispatch?: boolean;
}): Promise<SegmentMatchEvaluation | null> {
  const dispatch = params.deferDispatch
    ? { matches: [], scoped: undefined }
    : await matchDispatch(params.segment.resolution, params.context);
  if (!dispatch) {
    return null;
  }
  const effectiveArgv =
    params.segment.resolution?.effectiveArgv && params.segment.resolution.effectiveArgv.length > 0
      ? params.segment.resolution.effectiveArgv
      : params.segment.argv;
  if (
    resolvePackageManagerTrustTargetArgv(
      effectiveArgv,
      (params.context.platform ?? undefined) as NodeJS.Platform | undefined,
    ).kind === "blocked"
  ) {
    return { effectiveArgv, inlineCommand: null, match: null, matches: [] };
  }
  const resolution = params.segment.resolution;
  const allowlistSegment =
    effectiveArgv === params.segment.argv
      ? params.segment
      : { ...params.segment, argv: effectiveArgv };
  const executableResolution = resolvePolicyTargetResolution(resolution);
  const executionResolution = resolveExecutionTargetResolution(resolution);
  const rawExecutable = executableResolution?.rawExecutable ?? "";
  const remoteAbsolutePath =
    params.context.remoteAbsolutePaths &&
    !isWindowsPlatform(params.context.platform) &&
    process.platform !== "win32" &&
    path.posix.isAbsolute(rawExecutable)
      ? rawExecutable
      : undefined;
  const candidatePath = resolvePolicyTargetCandidatePath(resolution, params.context.cwd);
  const applet = executableResolution && isShellApplet(executableResolution);
  if (applet && !(await isVerifiedShellApplet(executableResolution))) {
    return { effectiveArgv, inlineCommand: null, match: null, matches: [] };
  }
  const trustPath = applet
    ? candidatePath
    : await resolvePolicyTargetTrustPath(resolution, params.context.cwd);
  const candidateResolution =
    candidatePath && executableResolution
      ? { ...executableResolution, resolvedPath: candidatePath, resolvedRealPath: trustPath }
      : executableResolution;
  const powerShell = resolvePowerShellInvocation(effectiveArgv, params.context.platform);
  const powerShellFile = powerShell?.kind === "file" ? powerShell : undefined;
  const windowsScript = powerShellFile !== undefined && process.platform === "win32";
  const inlineCommand =
    powerShell && powerShell.kind !== "inline"
      ? null
      : extractBindableShellWrapperInlineCommand(effectiveArgv);
  const opaquePosixShellWrapper = isOpaquePosixShellWrapperSegment(allowlistSegment);
  const isShellWrapperInvocation = isShellWrapperSegment(allowlistSegment);
  const isPositionalCarrierInvocation =
    inlineCommand !== null && isDirectShellPositionalCarrierCommand(inlineCommand);
  const allowlistTargetIsExecutionTarget = executableResolutionsReferToSameTarget(
    executableResolution,
    executionResolution,
  );
  const invocationRules = params.requireArguments
    ? params.context.allowlist.filter((entry) => entry.argPattern?.trim())
    : params.context.allowlist;
  const requiresBoundArgPattern =
    allowlistTargetIsExecutionTarget &&
    (inlineCommand !== null || (isShellWrapperInvocation && effectiveArgv.length > 1));
  const executableRules = requiresBoundArgPattern
    ? invocationRules.filter((entry) => entry.argPattern?.trim() || entry.pattern.trim() === "*")
    : invocationRules;
  const preferUnscoped = Boolean(
    (params.context.directNode &&
      !isWindowsPlatform(params.context.platform) &&
      ((resolution?.dispatch?.length &&
        (!isShellWrapperInvocation || powerShellFile || isPosixScriptShell(rawExecutable))) ||
        (inlineCommand === null && isPosixScriptShell(rawExecutable)))) ||
    (params.context.transportArgv &&
      ((!isWindowsPlatform(params.context.platform) &&
        isPosixScriptShell(
          segmentShell(params.segment, params.context) ?? params.context.transportArgv[0] ?? "",
        )) ||
        hasPosixShellStartupBeforeInlineCommand(effectiveArgv) ||
        hasPosixShellStartupBeforeInlineCommand(params.context.transportArgv))),
  );
  const executableMatch = isPositionalCarrierInvocation
    ? null
    : (matchInvocation(
        preferUnscoped,
        executableRules,
        candidateResolution,
        effectiveArgv,
        params.context.platform,
        params.context.cwd,
        Boolean(resolution?.dispatch || resolution?.transport),
      ) ??
      (remoteAbsolutePath && executableResolution
        ? matchInvocation(
            preferUnscoped,
            executableRules,
            {
              ...executableResolution,
              resolvedPath: remoteAbsolutePath,
              resolvedRealPath: remoteAbsolutePath,
            },
            effectiveArgv,
            params.context.platform,
            params.context.cwd,
          )
        : null));
  const shellPositionalArgvCandidate =
    inlineCommand !== null
      ? await resolveShellWrapperPositionalArgvCandidate({
          segment: allowlistSegment,
          cwd: params.context.cwd,
          env: params.context.env,
          platform: params.context.platform,
        })
      : undefined;
  const matchShellPath = async (
    allowlist: ExecAllowlistEntry[],
    candidate: string,
    argv: string[],
    candidateTrustPath: string,
  ) => {
    const args: Parameters<typeof matchingAllowlistEntries> = [
      allowlist,
      {
        kind: "executable",
        rawExecutable: candidate,
        resolvedPath: candidate,
        resolvedRealPath: candidateTrustPath,
        executableName: path.basename(candidate),
      },
      argv,
      params.context.platform,
      params.context.cwd,
    ];
    if (!windowsScript) {
      return matchInvocation(preferUnscoped, ...args);
    }
    for (const entry of matchingAllowlistEntries(...args)) {
      if (
        entry.source !== "allow-always" ||
        entry.pattern === candidateTrustPath ||
        (await sameWindowsScript(entry.pattern, candidateTrustPath))
      ) {
        return entry;
      }
    }
    return null;
  };
  const shellPositionalArgvMatch = shellPositionalArgvCandidate
    ? await matchShellPath(
        shellPositionalArgvCandidate.durable
          ? params.context.allowlist
          : params.context.allowlist.filter((entry) => entry.argPattern === undefined),
        shellPositionalArgvCandidate.path,
        shellPositionalArgvCandidate.argv,
        shellPositionalArgvCandidate.trustPath,
      )
    : null;
  const primary = executableMatch ?? shellPositionalArgvMatch;
  const script =
    !primary && inlineCommand === null
      ? await resolveShellScriptCandidate(
          allowlistSegment,
          params.context,
          powerShellFile,
          params.segment,
          invocationRules,
        )
      : undefined;
  let scriptRules = invocationRules;
  let powerShellRenewal = false;
  if (script?.posix) {
    scriptRules = invocationRules.filter(
      (entry) => entry.source !== "allow-always" || entry.pattern === script.trustPath,
    );
  } else if (
    script &&
    powerShellFile &&
    params.context.directNode &&
    process.platform !== "win32"
  ) {
    powerShellRenewal = hasAmbiguousScriptGrant(script, invocationRules, params.context.cwd);
    if (script.argv.length === 1) {
      scriptRules = invocationRules.filter((entry) => entry.source !== "allow-always");
    }
  }
  const shellScriptMatch = script
    ? await matchShellPath(scriptRules, script.argv[0], script.argv, script.trustPath)
    : null;
  const launchers =
    primary &&
    inlineCommand === null &&
    (powerShellFile || isPosixScriptShell(effectiveArgv[0] ?? ""))
      ? await matchRetainedShellLaunchers(params.segment, params.context, invocationRules)
      : (script?.launcherMatches ?? []);
  const match = primary ?? shellScriptMatch;
  const selected =
    shellScriptMatch && script ? { ...shellScriptMatch, resolvedPath: script.trustPath } : match;
  const { transportArgv, cwd } = params.context;
  return {
    effectiveArgv,
    inlineCommand: opaquePosixShellWrapper ? null : inlineCommand,
    powerShellRenewal,
    boundScript: Boolean(
      shellScriptMatch &&
      (script?.relative ||
        (script?.posix &&
          !isWindowsPlatform(params.context.platform) &&
          isCwdBoundHashedArgPattern(shellScriptMatch.argPattern))),
    ),
    windowsScriptBinding:
      windowsScript &&
      launchers &&
      transportArgv &&
      cwd &&
      shellScriptMatch?.source === "allow-always"
        ? bindWindowsScript(transportArgv, cwd, shellScriptMatch)
        : undefined,
    match: launchers ? match : null,
    scoped: dispatch.scoped,
    matches:
      launchers && selected ? [...dispatch.matches, ...launchers, selected] : dispatch.matches,
  };
}

async function resolveSegmentSatisfaction(params: {
  match: ExecAllowlistEntry | null;
  segment: ExecCommandSegment;
  effectiveArgv: string[];
  context: ExecAllowlistContext;
  allowSkills: boolean;
  skillBinTrust: ReadonlyMap<string, ReadonlySet<string>>;
}): Promise<ExecSegmentSatisfiedBy> {
  if (params.match) {
    return "allowlist";
  }
  const argv = params.effectiveArgv;
  const execution = resolveExecutionTargetResolution(params.segment.resolution);
  const program = resolveProgramFile(argv, normalizeExecutableToken(argv[0] ?? ""), {
    resolvedExecutable: path.basename(execution?.resolvedRealPath ?? ""),
    sourceArgv: params.segment.argv,
    env: params.context.env,
  });
  if (typeof program === "string") {
    return null;
  }
  const safe = await isSafeBinUsage({
    argv,
    resolution: execution,
    safeBins: params.context.safeBins,
    safeBinProfiles: params.context.safeBinProfiles,
    platform: params.context.platform,
    trustedSafeBinDirs: params.context.trustedSafeBinDirs,
  });
  if (safe) {
    return "safeBins";
  }
  if (hasSafeBuiltin(params.segment, params.context)) {
    return "safeBuiltins";
  }
  const skillAllow = await isSkillAutoAllowedSegment({
    segment: params.segment,
    allowSkills: params.allowSkills,
    skillBinTrust: params.skillBinTrust,
  });
  return skillAllow ? "skills" : null;
}

async function evaluateShellWrapperInlineCommand(params: {
  inlineCommand: string;
  context: ExecAllowlistContext;
  inlineDepth: number;
}): Promise<ExecAllowlistEntry[] | null> {
  if (params.inlineDepth >= MAX_SHELL_WRAPPER_INLINE_EVAL_DEPTH) {
    return null;
  }
  if (hasShellLineContinuation(params.inlineCommand)) {
    return null;
  }
  const analysis = await analyzeWindowsShellCommand({
    command: params.inlineCommand,
    cwd: params.context.cwd,
    env: params.context.env,
    platform: params.context.platform,
  });
  if (!analysis.ok || analysis.segments.length === 0) {
    return null;
  }

  const matches: ExecAllowlistEntry[] = [];
  for (const group of analysis.chains ?? [analysis.segments]) {
    const result = await evaluateSegments(group, params.context, params.inlineDepth);
    if (!result.allowlistSatisfied) {
      return null;
    }
    matches.push(...result.allowlistMatches);
  }
  return matches;
}

function emptyExecAllowlistEvaluation(): ExecAllowlistEvaluation {
  return {
    allowlistSatisfied: false,
    allowlistMatches: [],
    segmentAllowlistEntries: [],
    segmentSatisfiedBy: [],
  };
}

async function evaluateSegments(
  segments: ExecCommandSegment[],
  params: ExecAllowlistContext,
  inlineDepth = 0,
): Promise<ExecAllowlistEvaluation> {
  const result = emptyExecAllowlistEvaluation();
  const { allowlistMatches, segmentAllowlistEntries, segmentSatisfiedBy } = result;
  const skillBinTrust = buildSkillBinTrustIndex(params.skillBins);
  const allowSkills = params.autoAllowSkills === true && skillBinTrust.size > 0;

  for (const segment of segments) {
    if (segment.resolution?.policyBlocked === true) {
      segmentAllowlistEntries.push(null);
      segmentSatisfiedBy.push(null);
      return result;
    }
    const evaluation = await resolveSegmentAllowlistMatch({
      segment,
      context: params,
    });
    if (!evaluation) {
      segmentAllowlistEntries.push(null);
      segmentSatisfiedBy.push(null);
      return result;
    }
    const { effectiveArgv, inlineCommand, match, matches } = evaluation;
    if (evaluation.powerShellRenewal && !match) {
      result.powerShellRenewal = true;
    }
    if (evaluation.windowsScriptBinding && segments.length === 1) {
      result.windowsScriptBinding = evaluation.windowsScriptBinding;
    }
    allowlistMatches.push(...matches);
    if (params.directNode) {
      const index = segmentAllowlistEntries.length;
      if (evaluation.boundScript) {
        (result.boundScriptSegments ??= new Set()).add(index);
      }
      if (evaluation.scoped && !isWindowsPlatform(params.platform)) {
        (result.cwdBoundSegments ??= new Map()).set(index, evaluation.scoped);
      }
    }
    segmentAllowlistEntries.push(match ?? null);
    const by = await resolveSegmentSatisfaction({
      match,
      segment,
      effectiveArgv,
      context: params,
      allowSkills,
      skillBinTrust,
    });
    const inlineResult =
      by === null && inlineCommand && isWindowsPlatform(params.platform)
        ? await evaluateShellWrapperInlineCommand({
            inlineCommand,
            context: params,
            inlineDepth: inlineDepth + 1,
          })
        : null;
    if (inlineResult) {
      allowlistMatches.push(...inlineResult);
      segmentSatisfiedBy.push("allowlist");
      continue;
    }
    segmentSatisfiedBy.push(by);
    if (!by) {
      return result;
    }
  }
  result.allowlistSatisfied = true;

  return result;
}

export function hasStableExecutableLookup(
  token: string | undefined,
  resolved: ExecutableResolution | null,
  env?: NodeJS.ProcessEnv,
): boolean {
  if (!token || token.startsWith("~")) {
    return false;
  }
  if (path.isAbsolute(token)) {
    return true;
  }
  const search = env?.PATH ?? process.env.PATH;
  if (token.includes("/") || search === undefined) {
    return false;
  }
  for (const dir of search.split(":")) {
    if (!path.isAbsolute(dir)) {
      return false;
    }
    if (resolved?.rawExecutable === token && resolved.resolvedPath === path.join(dir, token)) {
      return true;
    }
  }
  return true;
}

function hasIndependentLookup(segment: ExecCommandSegment, context: ExecAllowlistContext): boolean {
  const execution = resolveExecutionTargetResolution(segment.resolution);
  const independent = (token: string | undefined, resolved = execution) =>
    hasStableExecutableLookup(token, resolved, context.env);
  const argv = segment.resolution?.effectiveArgv ?? segment.argv;
  const target = resolvePolicyTargetResolution(segment.resolution);
  return (
    independent(segment.argv[0]) &&
    independent(argv[0]) &&
    !segment.resolution?.dispatch?.some(
      (launcher) => !independent(launcher.rawExecutable, launcher),
    ) &&
    (!target || independent(target.rawExecutable, target)) &&
    !POWERSHELL_WRAPPERS.has(normalizeExecutableToken(argv[0] ?? "")) &&
    (!isShellWrapperSegment(segment) ||
      path.isAbsolute(resolveShellWrapperScriptOperand({ ...segment, argv })?.token ?? ""))
  );
}

export function changesShellDirectory(segment: ExecCommandSegment, shell?: string): boolean {
  const [head, ...args] = segment.argv;
  const zsh = normalizeExecutableToken(shell ?? "") === "zsh";
  if (zsh && head === "command") {
    return false;
  }
  const command =
    head === "command" || head === "builtin" ? args.find((arg) => !arg.startsWith("-")) : head;
  return (
    command === "cd" || command === "pushd" || command === "popd" || (command === "chdir" && zsh)
  );
}

export function trustedCwdSegmentCount(
  segments: readonly ExecCommandSegment[],
  shell?: string,
): number {
  const firstChange = segments.findIndex((segment) =>
    changesShellDirectory(segment, segment.shellWrapper?.argv[0] ?? shell),
  );
  return firstChange === -1 ? segments.length : firstChange + 1;
}

async function evaluateAuthorizationPlan(params: {
  plan: Extract<ExecAuthorizationPlan, { ok: true }>;
  context: ExecAllowlistContext;
}): Promise<ExecAllowlistAnalysis> {
  const result: ExecAllowlistAnalysis = {
    ...emptyExecAllowlistEvaluation(),
    analysisOk: true,
    allowlistSatisfied: true,
    segments: [],
    authorizationPlan: params.plan,
  };
  const skillBins = params.context.skillBins ?? [];
  const allowSkills = params.context.autoAllowSkills === true && skillBins.length > 0;
  const skillBinTrust = buildSkillBinTrustIndex(skillBins);
  const candidates = params.plan.groups.flatMap((group) => group.candidates);
  result.segments = candidates.map((candidate) => candidate.sourceSegment);
  const trustedCount = trustedCwdSegmentCount(result.segments, params.context.shellArgv?.[0]);
  if (
    trustedCount < candidates.length ||
    candidates.some(
      (candidate) =>
        candidate.trustMode === "exact-command" ||
        extractBindableShellWrapperInlineCommand(candidate.sourceSegment.argv) !== null,
    )
  ) {
    result.uncertainCwd = true;
  }
  const unbound = { ...params.context, cwd: undefined };
  for (const [index, candidate] of candidates.entries()) {
    let match: ExecAllowlistEntry | null = null;
    let satisfiedBy: ExecSegmentSatisfiedBy = null;
    let segment = candidate.sourceSegment;
    let context = index < trustedCount ? params.context : unbound;
    const resolution = segment.resolution;
    if (resolution && context.transportDispatch) {
      resolution.transport = context.transportDispatch;
    }
    if (
      resolution &&
      ((isPosixScriptShell(resolution.execution.rawExecutable) &&
        extractBindableShellWrapperInlineCommand(resolution.effectiveArgv ?? segment.argv) ===
          null) ||
        resolvePowerShellFileOperand(resolution.effectiveArgv ?? segment.argv, context.platform))
    ) {
      const shellLaunch = await resolveExternalLaunchers({
        argv: segment.argv,
        dispatch: resolution.dispatch,
        cwd: context.cwd,
        env: context.env,
        shellCommand: true,
        transport: context.transportArgv
          ? { argv: context.transportArgv, command: params.plan.originalCommand }
          : undefined,
        wrapperArgv: segment.shellWrapper?.argv,
      });
      if (!hasLiteralShellWords(segment)) {
        shellLaunch.blocksScript = true;
        context = {
          ...context,
          allowlist: context.allowlist.filter((entry) => !entry.argPattern?.trim()),
        };
      }
      segment = { ...segment, resolution: { ...resolution, shellLaunch } };
      result.segments[index] = segment;
    }
    if (
      candidate.trustMode !== "prompt-only" &&
      (index < trustedCount || hasIndependentLookup(segment, context))
    ) {
      const requiresArguments = candidate.sourceStep.dynamicShellPayload;
      const evaluation = await resolveSegmentAllowlistMatch({
        segment,
        context,
        requireArguments: requiresArguments,
        deferDispatch: true,
      });
      match = evaluation?.match ?? null;
      const childBound = evaluation?.boundScript || isCwdBoundHashedArgPattern(match?.argPattern);
      if (match && !childBound) {
        (result.unscopedChildren ??= new Set()).add(index);
      }
      const assignment = candidate.sourceStep.assignment;
      if (
        evaluation &&
        (match ||
          (!requiresArguments &&
            (!assignment || assignment === "inert") &&
            !candidate.reasons.includes("dynamic-assignment")))
      ) {
        satisfiedBy = await resolveSegmentSatisfaction({
          match,
          segment,
          effectiveArgv: evaluation.effectiveArgv,
          context,
          allowSkills,
          skillBinTrust,
        });
      }
      const dispatch = resolution?.dispatch
        ? await matchDispatch(
            resolution,
            context,
            context.renderTransport && (satisfiedBy === "safeBins" || context.enforcePlannedArgv)
              ? resolvePlannedSegmentArgv(segment, { safeBin: satisfiedBy === "safeBins" })
              : undefined,
          )
        : undefined;
      if (dispatch === null) {
        match = null;
        satisfiedBy = null;
      } else if (evaluation) {
        if (evaluation.boundScript) {
          (result.boundScriptSegments ??= new Set()).add(index);
        }
        const scope = childBound ? "child" : dispatch?.scoped;
        if (scope) {
          (result.cwdBoundSegments ??= new Map()).set(index, scope);
        }
        result.allowlistMatches.push(...(dispatch?.matches ?? []), ...evaluation.matches);
      }
    } else if (candidate.trustMode !== "prompt-only" && hasSafeBuiltin(segment, context)) {
      const explicit = await resolveSegmentAllowlistMatch({ segment, context });
      if (explicit && !explicit.match) {
        satisfiedBy = "safeBuiltins";
      }
    }
    result.segmentAllowlistEntries.push(match);
    result.segmentSatisfiedBy.push(satisfiedBy);
    if (!satisfiedBy) {
      result.allowlistSatisfied = false;
    }
  }
  return result;
}

export async function evaluateExecAllowlist(
  params: {
    analysis: ExecCommandAnalysis;
  } & ExecAllowlistContext,
): Promise<ExecAllowlistEvaluation> {
  if (!params.analysis.ok || params.analysis.segments.length === 0) {
    return emptyExecAllowlistEvaluation();
  }
  if (!params.analysis.chains) {
    return evaluateSegments(params.analysis.segments, params);
  }
  const result = emptyExecAllowlistEvaluation();
  for (const group of params.analysis.chains) {
    const groupResult = await evaluateSegments(group, params);
    if (!groupResult.allowlistSatisfied) {
      return emptyExecAllowlistEvaluation();
    }
    result.allowlistMatches.push(...groupResult.allowlistMatches);
    result.segmentAllowlistEntries.push(...groupResult.segmentAllowlistEntries);
    result.segmentSatisfiedBy.push(...groupResult.segmentSatisfiedBy);
  }
  result.allowlistSatisfied = true;
  return result;
}

export type ExecAllowlistAnalysis = ExecAllowlistEvaluation & {
  uncertainCwd?: boolean;
  unscopedChildren?: Set<number>;
  analysisOk: boolean;
  segments: ExecCommandSegment[];
  authorizationPlan?: ExecAuthorizationPlan;
};

function hasSegmentExecutableMatch(
  segment: ExecCommandSegment,
  predicate: (token: string) => boolean,
): boolean {
  const execution = resolveExecutionTargetResolution(segment.resolution);
  const candidates = [execution?.executableName, execution?.rawExecutable, segment.argv[0]];
  return candidates.some((candidate) => {
    const trimmed = normalizeOptionalString(candidate);
    return trimmed ? predicate(trimmed) : false;
  });
}

function isShellWrapperSegment(segment: ExecCommandSegment): boolean {
  return hasSegmentExecutableMatch(segment, isShellWrapperExecutable);
}

function isOpaquePosixShellWrapperSegment(segment: ExecCommandSegment): boolean {
  return hasSegmentExecutableMatch(segment, (token) => {
    const wrapper = normalizeExecutableToken(token);
    return POSIX_SHELL_WRAPPERS.has(wrapper) && !POSIX_PARSEABLE_SHELL_WRAPPERS.has(wrapper);
  });
}

const SHELL_WRAPPER_DISQUALIFYING_SCRIPT_OPTIONS = [
  "--rcfile",
  "--init-file",
  "--startup-file",
] as const;

function hasDisqualifyingShellWrapperScriptOption(token: string): boolean {
  return SHELL_WRAPPER_DISQUALIFYING_SCRIPT_OPTIONS.some(
    (option) => token === option || token.startsWith(`${option}=`),
  );
}

function resolveOtherShellScriptIndex(argv: string[], shell: string): number | null {
  if (POWERSHELL_WRAPPERS.has(shell)) {
    return null;
  }
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]?.trim();
    if (shell === "fish" && (!token || token !== argv[i])) {
      return null;
    }
    if (!token) {
      continue;
    }
    if (token === "--") {
      return i + 1;
    }
    if (
      token === "-s" ||
      hasDisqualifyingShellWrapperScriptOption(token) ||
      POSIX_INLINE_COMMAND_FLAGS.has(token) ||
      /^-[^-]*[cs][^-]*$/i.test(token)
    ) {
      return null;
    }
    if (!token.startsWith("-") && !token.startsWith("+")) {
      return i;
    }
    if (shell === "fish") {
      return null;
    }
  }
  return null;
}

function resolveShellWrapperScriptOperand(segment: ExecCommandSegment) {
  if (!isShellWrapperSegment(segment) || isOpaquePosixShellWrapperSegment(segment)) {
    return undefined;
  }
  const { argv } = segment;
  const shell = normalizeExecutableToken(argv[0] ?? "");
  const posix = isPosixScriptShell(shell);
  const operand =
    posix && shell !== "fish"
      ? resolvePosixShellScriptOperand(
          argv,
          shell,
          (option) =>
            hasDisqualifyingShellWrapperScriptOption(option) ||
            POSIX_INLINE_COMMAND_FLAGS.has(option) ||
            /^-[^-]*[cs][^-]*$/i.test(option),
        )
      : { index: resolveOtherShellScriptIndex(argv, shell), terminator: undefined };
  if (operand?.index == null) {
    return undefined;
  }
  const { index, terminator } = operand;
  const token = argv[index];
  if (
    !token ||
    (posix
      ? (token.startsWith("~") && !segment.resolution?.shellLaunch) ||
        hasPosixShellStartupBeforeInlineCommand(argv)
      : token !== token.trim())
  ) {
    return undefined;
  }
  return { index, terminator, token, posix };
}

function hasAmbiguousScriptGrant(
  script: { trustPath: string; argv: string[] },
  rules: readonly ExecAllowlistEntry[],
  cwd: string | undefined,
): boolean {
  if (!cwd) {
    return false;
  }
  const empty = buildCwdBoundHashedArgPattern(script.argv.slice(0, 1), cwd);
  return rules.some(
    (entry) =>
      entry.source === "allow-always" &&
      entry.pattern === script.trustPath &&
      entry.argPattern === empty,
  );
}

type ShellScriptContext = Pick<
  ExecAllowlistContext,
  "cwd" | "env" | "platform" | "enforcePlannedArgv" | "transportArgv" | "unknownInheritedEnv"
>;

async function matchRetainedShellLaunchers(
  source: ExecCommandSegment,
  context: ShellScriptContext,
  allowlist?: readonly ExecAllowlistEntry[],
  scriptPath?: string,
) {
  const { cwd, env } = context;
  const launch =
    source.resolution?.shellLaunch ??
    (source.resolution?.wrapperChain?.length
      ? await resolveExternalLaunchers({
          argv: source.argv,
          dispatch: source.resolution.dispatch,
          cwd,
          env,
          shellCommand: false,
        })
      : undefined);
  const interpreter = source.resolution?.execution;
  if (
    launch?.blocksScript ||
    (launch?.loginTransport &&
      interpreter &&
      !hasStableExecutableLookup(interpreter.rawExecutable, interpreter, env))
  ) {
    return undefined;
  }
  const matches = [];
  for (const execution of launch?.launchers ?? []) {
    if (launch?.loginTransport && !path.isAbsolute(execution.rawExecutable)) {
      return undefined;
    }
    if (source.resolution?.dispatch?.includes(execution)) {
      if (scriptPath && execution.resolvedRealPath === scriptPath) {
        return undefined;
      }
      if (
        allowlist ||
        (isWindowsPlatform(context.platform) &&
          context.transportArgv &&
          isLiteralWindowsDispatch(source.raw, source, context.transportArgv)) ||
        (process.platform === "win32" && (await isTransparentEnv(execution)))
      ) {
        continue;
      }
    }
    if (await isTrustedSystemExecutable(execution.rawExecutable, execution)) {
      continue;
    }
    if (
      !allowlist ||
      !execution.resolvedRealPath ||
      execution.resolvedRealPath === scriptPath ||
      (await isAmbiguousShellScriptPath(execution.rawExecutable, cwd))
    ) {
      return undefined;
    }
    const match = matchAllowlist(
      allowlist.filter((entry) => entry.pattern === execution.resolvedRealPath),
      execution,
      execution.argv,
      context.platform,
      cwd,
    );
    if (!match) {
      return undefined;
    }
    matches.push({ ...match, resolvedPath: execution.resolvedRealPath });
  }
  return matches;
}

async function sameWindowsScript(saved: string, selected: string): Promise<boolean> {
  try {
    const [left, right] = await Promise.all([
      stat(saved, { bigint: true }),
      stat(selected, { bigint: true }),
    ]);
    return left.dev !== 0n && left.ino !== 0n && left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

function bindWindowsScript(transportArgv: string[], cwd: string, rule: AllowAlwaysPattern) {
  return sha256Hex(JSON.stringify([transportArgv, cwd, rule.pattern, rule.argPattern]));
}

export function matchesWindowsPowerShellScriptRule(
  segments: readonly ExecCommandSegment[],
  cwd: string | undefined,
  rule: AllowAlwaysPattern,
  transportArgv: string[],
  binding?: string,
): boolean {
  const [segment] = segments;
  if (!cwd || segments.length !== 1 || !segment || segment.resolution?.policyBlocked) {
    return false;
  }
  const { argv } = segment;
  const file = resolvePowerShellFileOperand(argv, "win32");
  return (
    file !== undefined &&
    canUsePowerShellScriptRule(file, cwd) &&
    path.win32.isAbsolute(argv[0] ?? "") &&
    path.win32.isAbsolute(rule.pattern) &&
    (binding === undefined
      ? path.win32.relative(rule.pattern, path.win32.resolve(cwd, file.token)) === ""
      : binding === bindWindowsScript(transportArgv, cwd, rule)) &&
    buildCwdBoundHashedArgPattern(argv.slice(file.index), cwd, "win32") === rule.argPattern
  );
}

async function resolveShellScriptCandidate(
  segment: ExecCommandSegment,
  context: ShellScriptContext,
  powerShellFile: ReturnType<typeof resolvePowerShellFileOperand>,
  source: ExecCommandSegment,
  allowlist?: readonly ExecAllowlistEntry[],
) {
  const { cwd } = context;
  const operand = powerShellFile
    ? { ...powerShellFile, posix: false, terminator: undefined }
    : resolveShellWrapperScriptOperand(segment);
  if (!operand) {
    return undefined;
  }
  const { token, index, posix } = operand;
  if (
    powerShellFile &&
    (context.unknownInheritedEnv ||
      !canUsePowerShellScriptRule(powerShellFile, cwd) ||
      !(await isInstalledPowerShell(segment.resolution?.execution)))
  ) {
    return undefined;
  }
  if (posix) {
    const interpreter = segment.resolution?.execution;
    const verified = isWindowsPlatform(context.platform ?? process.platform)
      ? await isInstalledGitExecutable(interpreter, "shell")
      : await isTrustedSystemExecutable(
          segment.argv[0] ?? "",
          interpreter,
          allowlist && context.enforcePlannedArgv && !context.transportArgv,
        );
    if (!verified || (await isAmbiguousShellScriptPath(token, cwd))) {
      return undefined;
    }
  }
  const expanded =
    !posix && !powerShellFile && token.startsWith("~") ? expandHomePrefix(token) : token;
  const base = cwd?.trim() ? cwd : process.cwd();
  const candidate =
    !powerShellFile && path.isAbsolute(expanded) ? expanded : path.resolve(base, expanded);
  const oneShot =
    posix &&
    ((operand.terminator !== undefined && operand.terminator !== "--") ||
      segment.argv.some(
        (arg, i) => !arg.trim() || (i < index && path.resolve(base, arg) === candidate),
      ));
  const realPath = await resolveExecutableRealPath(candidate);
  if (
    (posix || powerShellFile) &&
    (!realPath || realPath !== realPath.trim() || !(await resolvesToExistingFile(realPath, cwd)))
  ) {
    return undefined;
  }
  const trustPath = realPath ?? candidate;
  if (
    posix &&
    source.resolution?.shellLaunch?.loginTransport &&
    !path.isAbsolute(token) &&
    (operand.terminator || [token, trustPath].some((name) => /^[+-]/u.test(path.basename(name))))
  ) {
    return undefined;
  }
  const launcherMatches =
    posix || powerShellFile
      ? await matchRetainedShellLaunchers(source, context, allowlist, realPath)
      : [];
  if (!launcherMatches) {
    return undefined;
  }
  const argv: [string, ...string[]] = [candidate, ...segment.argv.slice(index + 1)];
  return {
    argv,
    trustPath,
    posix,
    oneShot,
    launcherMatches,
    relative:
      (posix || (powerShellFile !== undefined && process.platform !== "win32")) &&
      !path.isAbsolute(token),
  };
}

type ShellWrapperPositionalArgvCandidate = {
  path: string;
  trustPath: string;
  argv: string[];
  durable: boolean;
};

function isDurableShellPositionalCarrierCommand(command: string, tailArgv: string[]): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return false;
  }

  const shellWhitespace = String.raw`[^\S\r\n]+`;
  const positionalZero = String.raw`(?:\$(?:0|\{0\})|"\$(?:0|\{0\})")`;
  if (tailArgv.length === 0) {
    return new RegExp(
      `^(?:exec${shellWhitespace}(?:--${shellWhitespace})?)?${positionalZero}$`,
      "u",
    ).test(trimmed);
  }

  const positionalAll = String.raw`(?:\$(?:@|\{@\})|"\$(?:@|\{@\})")`;
  return new RegExp(
    `^(?:exec${shellWhitespace}(?:--${shellWhitespace})?)?${positionalZero}${shellWhitespace}${positionalAll}$`,
    "u",
  ).test(trimmed);
}

async function resolveShellWrapperPositionalArgvCandidate(params: {
  segment: ExecCommandSegment;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
}): Promise<ShellWrapperPositionalArgvCandidate | undefined> {
  if (!isShellWrapperSegment(params.segment)) {
    return undefined;
  }

  const argv = params.segment.argv;
  if (!Array.isArray(argv) || argv.length < 4) {
    return undefined;
  }

  const wrapper = normalizeExecutableToken(argv[0] ?? "");
  if (!["ash", "bash", "dash", "fish", "ksh", "sh", "zsh"].includes(wrapper)) {
    return undefined;
  }

  const inlineMatch = resolveInlineCommandMatch(argv, POSIX_INLINE_COMMAND_FLAGS, {
    allowCombinedC: true,
  });
  if (inlineMatch.valueTokenIndex === null || !inlineMatch.command) {
    return undefined;
  }
  if (
    !isDirectShellPositionalCarrierCommand(inlineMatch.command) ||
    !(await isTrustedSystemExecutable(argv[0] ?? "", params.segment.resolution?.execution))
  ) {
    return undefined;
  }

  const carriedOffset = argv
    .slice(inlineMatch.valueTokenIndex + 1)
    .findIndex((token) => token.trim().length > 0);
  if (carriedOffset === -1) {
    return undefined;
  }
  const carriedIndex = inlineMatch.valueTokenIndex + 1 + carriedOffset;
  const carriedExecutable = argv[carriedIndex]?.trim() ?? "";
  if (!carriedExecutable) {
    return undefined;
  }
  const carriedTailArgv = argv.slice(carriedIndex + 1);
  const durable = isDurableShellPositionalCarrierCommand(inlineMatch.command, carriedTailArgv);

  const carriedName = normalizeExecutableToken(carriedExecutable);
  if (isDispatchWrapperExecutable(carriedName) || isShellWrapperExecutable(carriedName)) {
    return undefined;
  }

  const resolution = await resolveCommandResolutionFromArgv(
    [carriedExecutable],
    params.cwd,
    params.env,
    (params.platform ?? undefined) as NodeJS.Platform | undefined,
  );
  const candidatePath = resolveExecutionTargetCandidatePath(resolution, params.cwd);
  if (!candidatePath) {
    return undefined;
  }
  const trustPath =
    (await resolveExecutionTargetTrustPath(resolution, params.cwd)) ?? candidatePath;
  return {
    path: candidatePath,
    trustPath,
    argv: [trustPath, ...carriedTailArgv],
    durable,
  };
}

function addAllowAlwaysPattern(
  out: AllowAlwaysPattern[],
  pattern: string,
  argPattern?: string,
): void {
  const exists = out.some(
    (p) => p.pattern === pattern && (p.argPattern ?? undefined) === (argPattern ?? undefined),
  );
  if (!exists) {
    out.push({ pattern, argPattern });
  }
}

function isResolvedWindowsDispatchPayload(
  command: string,
  payload: ExecCommandSegment | undefined,
) {
  const resolution = payload?.resolution;
  if (!resolution) {
    return false;
  }
  return (
    isDirectWindowsShellPayload(command) &&
    [...(resolution.dispatch ?? []), resolution.execution].every(
      (exe) =>
        exe.resolvedRealPath &&
        path.isAbsolute(exe.rawExecutable) &&
        exe.rawExecutable === exe.resolvedPath,
    )
  );
}

export async function resolveLiteralWindowsFileDispatch(
  argv: string[],
  command: string,
  cwd?: string,
): Promise<string[] | undefined> {
  const shell = argv[0];
  if (
    !shell ||
    !path.isAbsolute(shell) ||
    !POWERSHELL_WRAPPERS.has(normalizeExecutableToken(shell)) ||
    argv.length !== 5 ||
    argv[4] !== command ||
    argv[1]?.toLowerCase() !== "-noprofile" ||
    argv[2]?.toLowerCase() !== "-noninteractive" ||
    argv[3]?.toLowerCase() !== "-command"
  ) {
    return undefined;
  }
  const analysis = await analyzeWindowsShellCommand({ command, cwd });
  const segment = analysis.segments[0];
  const resolution = segment?.resolution;
  const receiver = resolution?.effectiveArgv;
  if (
    !segment ||
    !receiver ||
    !isLiteralWindowsDispatch(command, segment) ||
    !isResolvedWindowsDispatchPayload(command, segment) ||
    !resolvePowerShellFileOperand(receiver, "win32")?.explicit
  ) {
    return undefined;
  }
  const outer = await resolveCommandResolutionFromArgv([shell], cwd);
  return outer && (await isInstalledPowerShell(outer.execution)) ? segment.argv : undefined;
}

async function collectAllowAlwaysPatterns(
  inputSegment: ExecCommandSegment,
  params: Omit<Parameters<typeof resolveAllowAlwaysPatternEntries>[0], "segments">,
  depth: number,
  out: AllowAlwaysPattern[],
) {
  if (depth >= 3 || inputSegment.resolution?.policyBlocked) {
    return;
  }

  const packageManagerTarget = resolvePackageManagerTrustTargetArgv(
    inputSegment.argv,
    (params.platform ?? undefined) as NodeJS.Platform | undefined,
  );
  if (packageManagerTarget.kind === "blocked") {
    return;
  }
  const trustPlan = resolveExecWrapperTrustPlan(
    packageManagerTarget.argv,
    undefined,
    (params.platform ?? undefined) as NodeJS.Platform | undefined,
  );
  if (trustPlan.policyBlocked) {
    return;
  }
  const segment = { ...inputSegment, argv: trustPlan.argv };

  const candidatePath = await resolveExecutionTargetTrustPath(segment.resolution, params.cwd);
  if (!candidatePath) {
    return;
  }
  const payloadArgv =
    packageManagerTarget.kind === "package-manager" ? packageManagerTarget.payloadArgv : undefined;
  const interpreterPath = payloadArgv?.[0] ?? candidatePath;
  if (isInterpreterLikeAllowlistPattern(interpreterPath)) {
    const effectiveArgv = payloadArgv ?? segment.resolution?.effectiveArgv ?? segment.argv;
    const strictInlineEval = params.strictInlineEval === true;
    if (
      (!strictInlineEval && normalizeExecutableToken(interpreterPath) !== "git") ||
      (strictInlineEval && detectInlineEvalArgv(effectiveArgv) !== null)
    ) {
      return;
    }
  }
  const addExecution = () =>
    addAllowAlwaysPattern(
      out,
      candidatePath,
      buildCwdBoundHashedArgPattern(
        segment.argv,
        params.cwd ?? process.cwd(),
        params.platform,
        segment.resolution?.dispatch || segment.resolution?.transport
          ? segment.resolution.execution
          : undefined,
      ),
    );
  if (!trustPlan.shellWrapperExecutable) {
    addExecution();
    return;
  }
  const powerShell = resolvePowerShellInvocation(segment.argv, params.platform);
  if (powerShell?.kind === "ambiguous") {
    return;
  }
  const powerShellFile = powerShell?.kind === "file" ? powerShell : undefined;
  const inlineCommand = powerShellFile ? null : trustPlan.shellInlineCommand;
  if (inlineCommand && isOpaquePosixShellWrapperSegment(segment)) {
    return;
  }
  const positionalArgvCandidate =
    inlineCommand !== null
      ? await resolveShellWrapperPositionalArgvCandidate({
          segment,
          cwd: params.cwd,
          env: params.env,
          platform: params.platform,
        })
      : undefined;
  if (positionalArgvCandidate) {
    if (!positionalArgvCandidate.durable) {
      return;
    }
    const argPattern = buildCwdBoundHashedArgPattern(
      positionalArgvCandidate.argv,
      params.cwd ?? process.cwd(),
      params.platform,
    );
    addAllowAlwaysPattern(out, positionalArgvCandidate.trustPath, argPattern);
    return;
  }
  if (!inlineCommand) {
    const directRules = powerShellFile ? params.directNodeAllowlist : undefined;
    if (
      powerShellFile &&
      segment.resolution?.dispatch &&
      !directRules &&
      (!canUsePowerShellScriptRule(powerShellFile, params.cwd) ||
        !(await isInstalledPowerShell(segment.resolution.execution)))
    ) {
      addExecution();
      return;
    }
    const script = await resolveShellScriptCandidate(
      segment,
      params,
      powerShellFile,
      inputSegment,
      directRules,
    );
    const bindInvocation =
      script &&
      directRules &&
      process.platform !== "win32" &&
      (script.argv.length === 1 || hasAmbiguousScriptGrant(script, directRules, params.cwd));
    if (
      script &&
      !bindInvocation &&
      !script.oneShot &&
      !(script.posix && /[*?]/u.test(script.trustPath))
    ) {
      const argPattern = buildCwdBoundHashedArgPattern(
        script.argv,
        params.cwd?.trim() ? params.cwd : process.cwd(),
        params.platform,
      );
      addAllowAlwaysPattern(out, script.trustPath, argPattern);
    } else if (
      powerShellFile &&
      segment.resolution?.execution.resolvedRealPath === candidatePath &&
      (script?.launcherMatches ??
        (await matchRetainedShellLaunchers(inputSegment, params, directRules)))
    ) {
      addExecution();
    }
    return;
  }
  if (
    !isWindowsPlatform(params.platform) ||
    POSIX_SHELL_WRAPPERS.has(normalizeExecutableToken(segment.argv[0] ?? ""))
  ) {
    return;
  }
  if (segment.resolution?.dispatch) {
    const payload = inputSegment.inspection?.[0];
    if (
      !payload ||
      payload.raw !== inlineCommand ||
      !isResolvedWindowsDispatchPayload(inlineCommand, payload) ||
      !canUseReusableWrapperPayloadCandidates([payload], { allowAbsolutePaths: true }) ||
      isShellWrapperExecutable(payload.resolution?.execution.rawExecutable ?? "")
    ) {
      return;
    }
    const child = await resolveAllowAlwaysPatternEntries({ ...params, segments: [payload] });
    if (child.length) {
      addExecution();
      out.push(...child);
    }
    return;
  }
  const nested = await analyzeWindowsShellCommand({
    command: inlineCommand,
    cwd: params.cwd,
    env: params.env,
    platform: params.platform,
  });
  if (!nested.ok || !canUseReusableWrapperPayloadCandidates(nested.segments)) {
    return;
  }
  for (const nestedSegment of nested.segments) {
    await collectAllowAlwaysPatterns(nestedSegment, params, depth + 1, out);
  }
}

export async function resolveAllowAlwaysPatternEntries(params: {
  directNodeAllowlist?: readonly ExecAllowlistEntry[];
  transportArgv?: string[];
  segments: ExecCommandSegment[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
  strictInlineEval?: boolean;
}): Promise<AllowAlwaysPattern[]> {
  const patterns: AllowAlwaysPattern[] = [];
  for (const segment of params.segments) {
    const child: AllowAlwaysPattern[] = [];
    await collectAllowAlwaysPatterns(segment, params, 0, child);
    if (!child.length) {
      continue;
    }
    const resolution = segment.resolution;
    const { directNodeAllowlist, transportArgv } = params;
    if (
      resolution?.dispatch &&
      directNodeAllowlist &&
      resolvePowerShellFileOperand(resolution.effectiveArgv ?? segment.argv, params.platform) &&
      !(
        params.platform === "win32" &&
        transportArgv?.length === segment.argv.length &&
        transportArgv.every((arg, index) => arg === segment.argv[index]) &&
        isResolvedWindowsDispatchPayload(segment.raw, segment)
      )
    ) {
      const authorized = await matchDispatch(resolution, {
        allowlist: [...directNodeAllowlist],
        cwd: params.cwd,
        platform: params.platform,
      });
      if (!authorized) {
        return [];
      }
      patterns.push(...child);
      continue;
    }
    const launchers = [...(resolution?.transport ?? []), ...(resolution?.dispatch ?? [])];
    for (const launcher of launchers) {
      if (await isTransparentEnv(launcher)) {
        continue;
      }
      if (!launcher.resolvedRealPath || !(await bindSandboxProfile(launcher, params.cwd))) {
        return [];
      }
      addAllowAlwaysPattern(
        patterns,
        launcher.resolvedRealPath,
        launcher.profileArgPattern ??
          buildCwdBoundHashedArgPattern(
            launcher.argv,
            params.cwd ?? process.cwd(),
            params.platform,
            launcher,
          ),
      );
    }
    for (const entry of child) {
      addAllowAlwaysPattern(patterns, entry.pattern, entry.argPattern);
    }
  }
  return patterns;
}

async function evaluateShellPayload(
  params: Parameters<typeof evaluateShellAllowlistWithAuthorization>[0],
): Promise<ExecAllowlistAnalysis> {
  if (isWindowsPlatform(params.platform)) {
    const analysis = hasShellLineContinuation(params.command)
      ? undefined
      : await analyzeWindowsShellCommand(params);
    if (!analysis?.ok) {
      return { analysisOk: false, ...emptyExecAllowlistEvaluation(), segments: [] };
    }
    return {
      analysisOk: true,
      ...(await evaluateExecAllowlist({ ...params, analysis, allowShellBuiltins: true })),
      segments: analysis.segments,
    };
  }
  const allowlistContext = { ...params, allowShellBuiltins: true };
  const authorizationPlan = await planShellAuthorization({ ...params });
  if (!authorizationPlan.ok) {
    return {
      analysisOk: false,
      uncertainCwd: true,
      ...emptyExecAllowlistEvaluation(),
      segments: Array.isArray(authorizationPlan.inspection) ? authorizationPlan.inspection : [],
      authorizationPlan,
    };
  }
  return evaluateAuthorizationPlan({ plan: authorizationPlan, context: allowlistContext });
}

export async function evaluateShellAllowlistWithAuthorization(
  params: {
    command: string;
    shellArgv?: readonly string[];
    env?: NodeJS.ProcessEnv;
  } & ExecAllowlistContext,
): Promise<ExecAllowlistAnalysis> {
  const argv = params.transportArgv;
  if (!argv || !isDispatchWrapperExecutable(argv[0] ?? "")) {
    return evaluateShellPayload(params);
  }
  const transport = await resolveCommandResolutionFromArgv(
    argv,
    params.cwd,
    params.env,
    process.platform,
    { literalArgv: true },
  );
  const segment = { raw: params.command, argv, resolution: transport };
  if (
    transport?.dispatch &&
    transport.effectiveArgv &&
    resolvePowerShellFileOperand(transport.effectiveArgv, params.platform)
  ) {
    const analysis = { ok: true, segments: [segment] };
    return {
      analysisOk: true,
      segments: analysis.segments,
      ...(await evaluateExecAllowlist({ ...params, analysis })),
    };
  }
  const result = await evaluateShellPayload({
    ...params,
    transportArgv: transport?.effectiveArgv,
    transportDispatch: transport?.dispatch,
  });
  if (!transport?.dispatch || transport.policyBlocked) {
    return { ...result, ...emptyExecAllowlistEvaluation() };
  }
  const payload = result.segments[0];
  const windows = isWindowsPlatform(params.platform);
  if (windows || !payload) {
    result.segments = [{ ...segment, inspection: result.segments }];
  } else {
    payload.inspection = [segment, ...(payload.inspection ?? [])];
  }
  const rendered =
    result.allowlistSatisfied && params.renderTransport
      ? params.renderTransport(result)
      : undefined;
  const dispatch = await matchDispatch(transport, params, rendered === argv ? undefined : rendered);
  if (!dispatch) {
    return { ...result, ...emptyExecAllowlistEvaluation() };
  }
  const { matches } = dispatch;
  if (windows) {
    const shell = matchAllowlist(
      params.allowlist.filter((entry) => entry.argPattern?.trim() || entry.pattern === "*"),
      transport.execution,
      transport.effectiveArgv,
      params.platform,
      params.cwd,
      true,
    );
    if (
      !shell ||
      !transport.execution.resolvedRealPath ||
      !isResolvedWindowsDispatchPayload(params.command, payload)
    ) {
      return { ...result, ...emptyExecAllowlistEvaluation() };
    }
    matches.push({ ...shell, resolvedPath: transport.execution.resolvedRealPath });
  }
  result.allowlistMatches.unshift(...matches);
  return result;
}
