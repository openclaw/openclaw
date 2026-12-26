import path from "node:path";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import { splitShellArgs } from "../utils/shell-argv.js";
import {
  isInterpreterLikeAllowlistPattern,
  resolveProgramFile,
} from "./command-analysis/inline-eval.js";
import {
  detectInlineEvalArgv,
  detectInlineEvalInSegments,
  isDispatchLauncher,
} from "./command-analysis/risks.js";
import {
  explainShellCommand,
  isCommandExplanationLimitError,
} from "./command-explainer/extract.js";
import {
  isDispatchWrapperExecutable,
  resolveDispatchWrapperTrustPlan,
  unwrapDispatchWrappersForResolution,
} from "./dispatch-wrapper-resolution.js";
import {
  analyzeArgvCommand,
  isWindowsPlatform,
  matchAllowlist,
  buildCwdBoundHashedArgPattern,
  resolveExecutableTrustPath,
  resolveExecutionTargetResolution,
  resolveExecutionTargetTrustPath,
  resolveCommandResolutionFromArgv,
  resolvePolicyTargetCandidatePath,
  resolvePolicyTargetResolution,
  resolvePolicyTargetTrustPath,
  type ExecCommandAnalysis,
  type ExecCommandSegment,
  type ExecutableResolution,
} from "./exec-approvals-analysis.js";
import type { AllowAlwaysPattern, ExecAllowlistEntry } from "./exec-approvals.types.js";
import {
  canDelegateShell,
  canUseReusableWrapperPayloadCandidates,
  commandSegmentFromStep,
  effectiveExpansionIndex,
  isPathScopedExecutableToken,
  planExecAuthorization,
  planShellAuthorization,
  type ExecAuthorizationPlan,
} from "./exec-authorization-plan.js";
import {
  isCwdBoundHashedArgPattern,
  isInstalledGitShell,
  isPosixScriptShell,
  isShellApplet,
  isSystemLauncherTarget,
  isVerifiedShellApplet,
  resolveExecutableRealPath,
  resolveExternalLaunchers,
  resolveLiteralExecutable,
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
} from "./exec-wrapper-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import { resolveExecFilePath } from "./executable-path.js";
import { expandHomePrefix } from "./home-dir.js";
import {
  hasKnownPackageManagerExecContextOptions,
  resolveKnownPackageManagerExecInvocation,
} from "./package-manager-exec-wrapper.js";
import {
  POSIX_INLINE_COMMAND_FLAGS,
  parseShellPositionalCarrier,
  shortOptionFlags,
  resolvePosixInlineCommand,
  resolveShellPositionalTarget,
  resolvePowerShellFileInvocation,
} from "./shell-inline-command.js";
import {
  isLiteralShellWrapperExecutable,
  extractShellWrapperInlineCommand,
  resolveShellWrapperTransportArgv,
} from "./shell-wrapper-resolution.js";
import { resolvesToExistingFile } from "./system-run-mutable-file-policy.js";
import {
  hasLiteralShellWords,
  isAmbiguousShellScriptPath,
  resolvePositionalShellProgram,
  resolvePosixShellScriptOperand,
  resolvePosixShellScriptPath,
} from "./system-run-shell-file-operand.js";
import { analyzeWindowsShellCommand } from "./windows-shell-command.js";

function hasShellLineContinuation(command: string): boolean {
  return /\\(?:\r\n|\n|\r)/.test(command);
}

async function explainShellPolicySegments(params: {
  command: string;
  shellArgv: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
}): Promise<ExecCommandSegment[]> {
  try {
    const explanation = await explainShellCommand(params.command, params);
    const steps = [...explanation.topLevelCommands, ...explanation.nestedCommands];
    const segments: ExecCommandSegment[] = [];
    for (const step of steps) {
      if (step.functionInvoked !== false) {
        segments.push(await commandSegmentFromStep(step, params));
      }
    }
    return segments;
  } catch (error) {
    if (isCommandExplanationLimitError(error)) {
      return [
        {
          raw: params.command,
          argv: [],
          resolution: null,
          nestedInlineEval: {
            executable: "shell",
            normalizedExecutable: "shell",
            flag: "<command>",
            argv: [],
          },
        },
      ];
    }
    return [];
  }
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
  const execName = resolution?.executableName.toLowerCase();
  if (!execName || !params.safeBins.has(execName)) {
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

export type ExecAllowlistEvaluation = {
  allowlistSatisfied: boolean;
  allowlistMatches: ExecAllowlistEntry[];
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
  transportArgv?: string[];
  shellGrant?: AllowAlwaysPattern;
  inspectionCommand?: string;
  remotePaths?: "caller" | "node";
  preparedPatterns?: readonly AllowAlwaysPattern[];
  windowsPosixParent?: boolean;
  windowsNativeArgv?: boolean;
};

function normalizeSkillBinResolvedPath(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  const resolved = path.resolve(value);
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
  const rawExecutable = execution.rawExecutable;
  if (!rawExecutable || isPathScopedExecutableToken(rawExecutable)) {
    return false;
  }
  const executableName = execution.executableName.toLowerCase();
  const resolvedPath = normalizeSkillBinResolvedPath(trustPath);
  if (!executableName || !resolvedPath) {
    return false;
  }
  return Boolean(params.skillBinTrust.get(executableName)?.has(resolvedPath));
}

const MAX_SHELL_WRAPPER_INLINE_EVAL_DEPTH = 3;

type SegmentMatchEvaluation = {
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

function scriptArgvAt(
  argv: string[],
  index: number,
  isPowerShell: boolean,
  params: {
    segment: ExecCommandSegment;
    cwd?: string;
    absoluteOnly?: boolean;
    platform?: string | null;
  },
): [string, ...string[]] | null {
  const token = argv[index];
  if (
    !token ||
    token.trim() !== token ||
    (params.segment.firstExpansion ?? Infinity) <= index ||
    (params.absoluteOnly && !path.isAbsolute(token))
  ) {
    return null;
  }
  const file = isPowerShell && isWindowsPlatform(params.platform) ? expandHomePrefix(token) : token;
  const script = resolveExecFilePath(file, params.cwd, isPowerShell ? "powershell" : "physical");
  return [script, ...argv.slice(index + 1)];
}

async function canDelegateLocalShell(
  segment: ExecCommandSegment,
  platform?: string | null,
): Promise<boolean> {
  const receiver = segment.resolution?.execution;
  if (isWindowsPlatform(platform)) {
    return (
      !POSIX_SHELL_WRAPPERS.has(normalizeExecutableToken(segment.argv[0] ?? "")) ||
      isInstalledGitShell(receiver)
    );
  }
  return canDelegateShell(segment.argv, receiver?.resolvedRealPath, receiver?.resolvedPath);
}

function powerShellFileInvocation(argv: string[]) {
  return POWERSHELL_WRAPPERS.has(normalizeExecutableToken(argv[0] ?? ""))
    ? resolvePowerShellFileInvocation(argv)
    : null;
}

export async function requiresShellArgvAuthorization(params: {
  argv: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  remote?: boolean;
}): Promise<boolean> {
  const transport = resolveShellWrapperTransportArgv(params.argv);
  if (!transport || POWERSHELL_WRAPPERS.has(normalizeExecutableToken(transport[0] ?? ""))) {
    return true;
  }
  if (params.remote) {
    return false;
  }
  const resolution = await resolveCommandResolutionFromArgv(
    params.argv,
    params.cwd,
    params.env,
    process.platform,
    { useCache: false },
  );
  return (
    Boolean(resolution?.unverifiedWrapper) ||
    !canDelegateShell(
      transport,
      resolution?.execution.resolvedRealPath,
      resolution?.execution.resolvedPath,
    )
  );
}

function resolvePowerShellFileScriptArgv(params: {
  segment: ExecCommandSegment;
  platform?: string | null;
  cwd?: string;
}): [string, ...string[]] | null {
  const argv = resolveSegmentSourceArgv(params.segment);
  const file = powerShellFileInvocation(argv);
  if (
    !file ||
    (!isWindowsPlatform(params.platform) &&
      (file.changesDirectory ||
        file.hasStartup ||
        !canDelegateShell(argv, params.segment.resolution?.execution.resolvedRealPath))) ||
    !isLiteralShellWrapperExecutable(argv[0] ?? "", params.platform ?? process.platform)
  ) {
    return null;
  }
  return scriptArgvAt(argv, file.argvIndex, true, params);
}

function resolveSegmentSourceArgv(segment: ExecCommandSegment): string[] {
  const sourceArgv = segment.sourceArgv;
  if (!Array.isArray(sourceArgv) || sourceArgv.length === 0) {
    return segment.argv;
  }

  const segmentExecutable = normalizeExecutableToken(segment.argv[0] ?? "");
  if (!segmentExecutable) {
    return segment.argv;
  }
  if (normalizeExecutableToken(sourceArgv[0] ?? "") === segmentExecutable) {
    return sourceArgv;
  }

  const unwrappedSourceArgv = unwrapDispatchWrappersForResolution(sourceArgv);
  return normalizeExecutableToken(unwrappedSourceArgv[0] ?? "") === segmentExecutable
    ? unwrappedSourceArgv
    : segment.argv;
}

function usesRemotePosixPaths(context: ExecAllowlistContext): boolean {
  return (
    context.remotePaths !== undefined &&
    !isWindowsPlatform(context.platform) &&
    process.platform !== "win32"
  );
}

function remoteTrustPath(
  raw: string,
  local: string | undefined,
  context: ExecAllowlistContext,
  argv?: string[],
  singleExecutable = false,
  shellIdentity?: AllowAlwaysPattern,
) {
  if (!path.posix.isAbsolute(raw) || raw.split("/").includes("..")) {
    return undefined;
  }
  const { cwd, platform } = context;
  const preparedPatterns = shellIdentity
    ? context.preparedPatterns?.filter((entry) => entry !== shellIdentity)
    : context.preparedPatterns;
  let target = path.posix.normalize(raw);
  if (local && local !== target) {
    if (!singleExecutable || !argv || preparedPatterns?.length !== 1) {
      return undefined;
    }
    target = local;
  }
  if (argv && preparedPatterns?.length) {
    const argPattern = cwd && buildCwdBoundHashedArgPattern(argv, cwd, platform);
    if (
      !argPattern ||
      !preparedPatterns.some((entry) => entry.pattern === target && entry.argPattern === argPattern)
    ) {
      return undefined;
    }
  }
  return target;
}

export function preparedShellIdentity(
  segment: Pick<ExecCommandSegment, "argv">,
  patterns: readonly AllowAlwaysPattern[] | undefined,
  cwd: string | undefined,
  platform?: string | null,
) {
  if (!cwd || patterns?.length !== 2 || !isShellWrapperSegment(segment)) {
    return undefined;
  }
  const argPattern = buildCwdBoundHashedArgPattern(segment.argv, cwd, platform);
  return patterns.find(
    (entry) => entry.argPattern === argPattern && canDelegateShell(segment.argv, entry.pattern),
  );
}

async function resolveSegmentAllowlistMatch(params: {
  segment: ExecCommandSegment;
  requireArguments?: boolean;
  context: ExecAllowlistContext;
  multipleCommands?: boolean;
}): Promise<SegmentMatchEvaluation> {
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
  if (resolution?.unverifiedWrapper && !isWindowsPlatform(params.context.platform)) {
    const outer = resolution.unverifiedWrapper;
    const argv = params.segment.argv;
    const directPolicyTarget =
      outer.rawExecutable === resolution.policy.rawExecutable &&
      outer.resolvedPath === outer.resolvedRealPath;
    const rules = params.context.allowlist.filter(
      (entry) =>
        entry.pattern === outer.resolvedRealPath &&
        (isCwdBoundHashedArgPattern(entry.argPattern) || (directPolicyTarget && !entry.argPattern)),
    );
    const match = params.context.remotePaths
      ? null
      : matchAllowlist(rules, outer, argv, params.context.platform, params.context.cwd);
    return { effectiveArgv: argv, inlineCommand: null, match, matches: match ? [match] : [] };
  }
  const allowlistSegment =
    effectiveArgv === params.segment.argv
      ? params.segment
      : {
          ...params.segment,
          argv: effectiveArgv,
          firstExpansion: effectiveExpansionIndex(params.segment),
        };
  const executableResolution = resolvePolicyTargetResolution(resolution);
  const executionResolution = resolveExecutionTargetResolution(resolution);
  const rawExecutable = executableResolution?.rawExecutable ?? "";
  const isShellWrapperInvocation = isShellWrapperExecutable(effectiveArgv[0] ?? "");
  const nodeOnly = params.context.remotePaths === "node";
  const remote = usesRemotePosixPaths(params.context);
  const candidatePath = resolvePolicyTargetCandidatePath(resolution, params.context.cwd);
  const applet = executableResolution && isShellApplet(executableResolution);
  if (applet && !(await isVerifiedShellApplet(executableResolution))) {
    return { effectiveArgv, inlineCommand: null, match: null, matches: [] };
  }
  const trustPath = remote
    ? remoteTrustPath(
        rawExecutable,
        nodeOnly ? undefined : executableResolution?.resolvedRealPath,
        params.context,
        nodeOnly || isShellWrapperInvocation ? undefined : effectiveArgv,
        params.multipleCommands === false && params.segment.argv[0] === rawExecutable,
      )
    : applet
      ? candidatePath
      : await resolvePolicyTargetTrustPath(resolution, params.context.cwd);
  const candidateResolution =
    candidatePath && executableResolution
      ? {
          ...executableResolution,
          resolvedPath: remote ? trustPath : candidatePath,
          resolvedRealPath: trustPath,
        }
      : executableResolution;
  const inlineCommand = extractBindableShellWrapperInlineCommand(allowlistSegment.argv);
  const opaquePosixShellWrapper = isOpaquePosixShellWrapperSegment(allowlistSegment);
  const powerShellFileScriptArgv = !remote
    ? resolvePowerShellFileScriptArgv({
        platform: params.context.platform,
        segment: allowlistSegment,
        cwd: params.context.cwd,
      })
    : null;
  const carrier = inlineCommand && parseShellPositionalCarrier(inlineCommand);
  const allowlistTargetIsExecutionTarget = executableResolutionsReferToSameTarget(
    executableResolution,
    executionResolution,
  );
  let invocationRules = params.context.allowlist;
  if (carrier) {
    const target = resolveShellPositionalTarget(
      effectiveArgv,
      resolvePosixInlineCommand(effectiveArgv),
      carrier,
    );
    invocationRules =
      target && target !== "unstable" && effectiveArgv[target.argvIndex]?.trim()
        ? invocationRules.filter((entry) => isCwdBoundHashedArgPattern(entry.argPattern))
        : [];
  } else if (params.requireArguments) {
    invocationRules = invocationRules.filter((entry) => entry.argPattern?.trim());
  }
  let executableMatch = matchAllowlist(
    invocationRules,
    candidateResolution,
    effectiveArgv,
    params.context.platform,
    params.context.cwd,
    params.context.shellGrant ? "shell" : "command",
  );
  const hasBoundArgPattern =
    typeof executableMatch?.argPattern === "string" && executableMatch.argPattern.trim().length > 0;
  const isBareWildcardMatch = executableMatch?.pattern?.trim() === "*" && !hasBoundArgPattern;
  const requiresBoundArgPattern =
    allowlistTargetIsExecutionTarget &&
    (inlineCommand !== null || (isShellWrapperInvocation && effectiveArgv.length > 1));
  if (requiresBoundArgPattern && !hasBoundArgPattern && !isBareWildcardMatch) {
    executableMatch = null;
  }
  const shellIdentity = remote
    ? preparedShellIdentity(
        allowlistSegment,
        params.context.preparedPatterns,
        params.context.cwd,
        params.context.platform,
      )
    : undefined;
  const delegate =
    isShellWrapperInvocation &&
    (carrier || inlineCommand === null || isWindowsPlatform(params.context.platform)) &&
    (remote
      ? shellIdentity
      : await canDelegateLocalShell(allowlistSegment, params.context.platform));
  const shellPositionalArgvCandidate =
    carrier && delegate
      ? await resolveShellWrapperPositionalArgvCandidate({
          carrier,
          segment: allowlistSegment,
          remote,
          cwd: params.context.cwd,
          env: params.context.env,
          platform: params.context.platform,
        })
      : undefined;
  const matchShellPath = async (
    allowlist: ExecAllowlistEntry[],
    candidate: string,
    argv: string[],
    candidateTrustPath?: string,
  ) => {
    const physical = candidateTrustPath ?? (await resolveExecutableRealPath(candidate));
    const target = remote
      ? remoteTrustPath(
          candidate,
          physical,
          params.context,
          argv,
          Boolean(carrier && shellIdentity && params.multipleCommands === false),
          shellIdentity,
        )
      : (physical ?? candidate);
    if (!target) {
      return null;
    }
    return matchAllowlist(
      allowlist,
      {
        kind: "executable",
        rawExecutable: candidate,
        resolvedPath: candidate,
        resolvedRealPath: target,
        executableName: path.basename(candidate),
      },
      argv,
      params.context.platform,
      params.context.cwd,
    );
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
  if (carrier) {
    params.segment.forwardedExecutable =
      shellPositionalArgvMatch && !executableMatch
        ? shellPositionalArgvCandidate?.forwardedExecutable
        : undefined;
  }
  const primary = executableMatch ?? shellPositionalArgvMatch;
  const script =
    !primary && (powerShellFileScriptArgv || (inlineCommand === null && delegate))
      ? await resolveShellScriptCandidate(
          allowlistSegment,
          params.context,
          powerShellFileScriptArgv,
          params.segment,
          invocationRules,
        )
      : undefined;
  const shellScriptMatch = script
    ? await matchShellPath(
        script.posix
          ? invocationRules.filter(
              (entry) =>
                (!script.unprovenArguments || !entry.argPattern) &&
                (entry.source !== "allow-always" || entry.pattern === script.trustPath),
            )
          : invocationRules,
        script.argv[0],
        script.argv,
        script.trustPath,
      )
    : null;
  const launchers =
    primary && inlineCommand === null && isPosixScriptShell(effectiveArgv[0] ?? "")
      ? await matchRetainedShellLaunchers(params.segment, params.context, invocationRules)
      : (script?.launcherMatches ?? []);
  const match = primary ?? shellScriptMatch;
  const selected =
    shellScriptMatch && script ? { ...shellScriptMatch, resolvedPath: script.trustPath } : match;
  return {
    effectiveArgv,
    inlineCommand:
      powerShellFileScriptArgv ||
      opaquePosixShellWrapper ||
      (isWindowsPlatform(params.context.platform) && !delegate)
        ? null
        : inlineCommand,
    match: launchers ? match : null,
    matches: launchers && selected ? [...launchers, selected] : [],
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
  if (params.segment.resolution?.unverifiedWrapper || typeof program === "string") {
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
  if (
    params.context.allowShellBuiltins === true &&
    isSafeBuiltinSegment({ segment: params.segment, platform: params.context.platform })
  ) {
    return "safeBuiltins";
  }
  const skillAllow = await isSkillAutoAllowedSegment({
    segment: params.segment,
    allowSkills: params.allowSkills,
    skillBinTrust: params.skillBinTrust,
  });
  return skillAllow ? "skills" : null;
}

function canDelegateGitShellArgv(argv: string[]): boolean {
  const executable = argv[0] ?? "";
  return (
    /^(?:[a-z]:[\\/]|[.\w~]+\/)/iu.test(executable) &&
    argv.every(
      (word) => !/[:/]/u.test(word) || /^(?:[a-z]:[\\/]|(?:\w+=)?[.\w~]+\/)[^:]*$/iu.test(word),
    )
  );
}

async function evaluateShellWrapperInlineCommand(params: {
  inlineCommand: string;
  posix: boolean;
  context: ExecAllowlistContext;
  inlineDepth: number;
}): Promise<ExecAllowlistEntry[] | null> {
  if (params.inlineDepth >= MAX_SHELL_WRAPPER_INLINE_EVAL_DEPTH) {
    return null;
  }
  if (hasShellLineContinuation(params.inlineCommand)) {
    return null;
  }
  const argv = params.posix
    ? splitShellArgs(params.inlineCommand, { rejectShellSyntax: true })
    : undefined;
  if (
    argv === null ||
    (argv && !canDelegateGitShellArgv(argv)) ||
    (argv?.[0] && expandHomePrefix(argv[0], { env: params.context.env }) !== argv[0])
  ) {
    return null;
  }
  const analysis = argv
    ? await analyzeArgvCommand({ argv, cwd: params.context.cwd, env: params.context.env })
    : await analyzeWindowsShellCommand({
        command: params.inlineCommand,
        cwd: params.context.cwd,
        env: params.context.env,
        platform: params.context.platform,
      });
  if (
    !analysis.ok ||
    analysis.segments.length === 0 ||
    (argv && analysis.segments[0]?.resolution?.wrapperChain?.length)
  ) {
    return null;
  }

  const matches: ExecAllowlistEntry[] = [];
  for (const group of analysis.chains ?? [analysis.segments]) {
    const result = await evaluateSegments(
      group,
      { ...params.context, windowsPosixParent: params.posix, windowsNativeArgv: false },
      params.inlineDepth,
    );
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
    const payload = params.inspectionCommand ?? extractShellWrapperInlineCommand(segment.argv);
    if (payload && !segment.nestedInlineEval) {
      segment.nestedInlineEval =
        detectInlineEvalInSegments(
          await explainShellPolicySegments({
            command: payload,
            shellArgv: segment.argv,
            cwd: params.cwd,
            env: params.env,
            platform: params.platform,
          }),
        ) ?? undefined;
    }
    if (segment.resolution?.policyBlocked === true) {
      segmentAllowlistEntries.push(null);
      segmentSatisfiedBy.push(null);
      return result;
    }
    const { effectiveArgv, inlineCommand, match, matches } = await resolveSegmentAllowlistMatch({
      segment,
      context: params,
    });
    allowlistMatches.push(...matches);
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
            posix: isPosixScriptShell(effectiveArgv[0] ?? ""),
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

function hasStableExecutableLookup(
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
    (!target || independent(target.rawExecutable, target)) &&
    !POWERSHELL_WRAPPERS.has(normalizeExecutableToken(argv[0] ?? "")) &&
    (!isShellWrapperExecutable(argv[0] ?? "") ||
      path.isAbsolute(resolveShellWrapperScriptOperand({ ...segment, argv })?.token ?? ""))
  );
}

function changesShellDirectory(segment: ExecCommandSegment): boolean {
  const [head, ...args] = segment.argv;
  const command =
    head === "command" || head === "builtin" ? args.find((arg) => !arg.startsWith("-")) : head;
  return command === "cd" || command === "pushd" || command === "popd";
}

export function trustedCwdSegmentCount(segments: readonly ExecCommandSegment[]): number {
  const firstChange = segments.findIndex(changesShellDirectory);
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
  const trustedCount = trustedCwdSegmentCount(result.segments);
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
    if (
      resolution &&
      isPosixScriptShell(resolution.execution.rawExecutable) &&
      extractBindableShellWrapperInlineCommand(resolution.effectiveArgv ?? segment.argv) === null
    ) {
      const shellLaunch = await resolveExternalLaunchers({
        argv: segment.argv,
        cwd: context.cwd,
        env: context.env,
        shellCommand: true,
        transport: context.transportArgv
          ? { argv: context.transportArgv, command: params.plan.originalCommand }
          : undefined,
        wrapperArgv: segment.shellWrapper?.argv,
      });
      const scriptShell = context.transportArgv
        ? undefined
        : {
            argv: resolution.effectiveArgv ?? segment.argv,
            executable: normalizeExecutableToken(resolution.execution.rawExecutable),
          };
      if (!hasLiteralShellWords(segment, scriptShell)) {
        shellLaunch.blocksScript = true;
        context = {
          ...context,
          allowlist: context.allowlist.filter((entry) => !entry.argPattern?.trim()),
        };
      }
      segment = { ...segment, resolution: { ...resolution, shellLaunch } };
      result.segments[index] = segment;
    }
    if (context.allowlist.length && segment.firstExpansion !== undefined) {
      context = { ...context, allowlist: context.allowlist.filter((entry) => !entry.argPattern) };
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
        multipleCommands: candidates.length > 1,
      });
      match = evaluation.match;
      result.allowlistMatches.push(...evaluation.matches);
      const assignment = candidate.sourceStep.assignment;
      if (
        match ||
        (!requiresArguments &&
          (!assignment || assignment === "inert") &&
          !candidate.reasons.includes("dynamic-assignment"))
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
    } else if (
      candidate.trustMode !== "prompt-only" &&
      context.allowShellBuiltins &&
      isSafeBuiltinSegment({ segment, platform: context.platform })
    ) {
      const explicit = await resolveSegmentAllowlistMatch({ segment, context });
      if (!explicit.match) {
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
  directShellArgv?: string[];
  shellGrant?: AllowAlwaysPattern;
  uncertainCwd?: boolean;
  analysisOk: boolean;
  segments: ExecCommandSegment[];
  authorizationPlan?: ExecAuthorizationPlan;
};

function isShellWrapperSegment(segment: Pick<ExecCommandSegment, "argv">): boolean {
  return isLiteralShellWrapperExecutable(segment.argv[0] ?? "");
}

function isOpaquePosixShellWrapperSegment(segment: ExecCommandSegment): boolean {
  const wrapper = normalizeExecutableToken(segment.argv[0] ?? "");
  return POSIX_SHELL_WRAPPERS.has(wrapper) && !POSIX_PARSEABLE_SHELL_WRAPPERS.has(wrapper);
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
    const token = argv[i];
    if (!token || token.trim() !== token) {
      return null;
    }
    if (token === "--") {
      return i + 1;
    }
    if (!token.startsWith("-") && !token.startsWith("+")) {
      return i;
    }
    if (
      shell === "fish" ||
      hasDisqualifyingShellWrapperScriptOption(token) ||
      /^-[^-]*[cs][^-]*$/i.test(token)
    ) {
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
            (option.startsWith("-") && /[cs]/u.test(shortOptionFlags(option, shell))),
        )
      : { index: resolveOtherShellScriptIndex(argv, shell), terminator: undefined };
  if (operand?.index == null) {
    return undefined;
  }
  const { index, terminator } = operand;
  const token = argv[index];
  if (
    !token ||
    (segment.firstExpansion !== undefined && segment.firstExpansion <= index) ||
    (posix
      ? token !== token.trim() ||
        (token.startsWith("~") && !segment.resolution?.shellLaunch) ||
        hasPosixShellStartupBeforeInlineCommand(argv)
      : token !== token.trim())
  ) {
    return undefined;
  }
  return { index, terminator, token, posix };
}

async function isTrustedSystemExecutable(
  token: string,
  execution: ExecutableResolution | undefined,
  pinsRealPath = false,
): Promise<boolean> {
  if (
    !execution?.resolvedPath ||
    !execution.resolvedRealPath ||
    execution.rawExecutable !== token
  ) {
    return false;
  }
  const target = execution.resolvedRealPath;
  if (
    pinsRealPath &&
    !isShellApplet(execution) &&
    execution.resolvedPath !== target &&
    (await isTrustedSafeBinPath({ resolvedPath: target }))
  ) {
    const installed = path.join(path.dirname(target), path.basename(token));
    if ((await resolveExecutableRealPath(installed)) === target) {
      return true;
    }
  }
  if (
    (token.includes("/") && (!path.isAbsolute(token) || path.normalize(token) !== token)) ||
    !(await isTrustedSafeBinPath({ resolvedPath: execution.resolvedPath }))
  ) {
    return false;
  }
  return (
    execution.resolvedRealPath === execution.resolvedPath ||
    (await isTrustedSafeBinPath({ resolvedPath: execution.resolvedRealPath })) ||
    (isDispatchWrapperExecutable(token) &&
      isSystemLauncherTarget(execution.resolvedPath, execution.resolvedRealPath))
  );
}

type ShellScriptContext = Pick<
  ExecAllowlistContext,
  | "cwd"
  | "env"
  | "platform"
  | "enforcePlannedArgv"
  | "transportArgv"
  | "windowsPosixParent"
  | "windowsNativeArgv"
>;

async function matchRetainedShellLaunchers(
  source: ExecCommandSegment,
  context: ShellScriptContext,
  allowlist?: ExecAllowlistEntry[],
  scriptPath?: string,
) {
  const { cwd, env } = context;
  const launch =
    source.resolution?.shellLaunch ??
    (source.resolution?.wrapperChain?.length
      ? await resolveExternalLaunchers({ argv: source.argv, cwd, env, shellCommand: false })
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
  const removesWrappers =
    allowlist &&
    context.enforcePlannedArgv &&
    !context.transportArgv &&
    source.resolution?.wrapperChain?.length;
  const matches = [];
  for (const execution of removesWrappers ? [] : (launch?.launchers ?? [])) {
    if (launch?.loginTransport && !path.isAbsolute(execution.rawExecutable)) {
      return undefined;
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

async function resolveShellScriptCandidate(
  segment: ExecCommandSegment,
  context: ShellScriptContext,
  powerShellFile: [string, ...string[]] | null,
  source: ExecCommandSegment,
  allowlist?: ExecAllowlistEntry[],
) {
  const { cwd } = context;
  if (powerShellFile) {
    const trustPath = (await resolveExecutableRealPath(powerShellFile[0])) ?? powerShellFile[0];
    return { argv: powerShellFile, trustPath, posix: false };
  }
  const operand = resolveShellWrapperScriptOperand(segment);
  if (!operand) {
    return undefined;
  }
  const { token, index, posix } = operand;
  const interpreter = segment.resolution?.execution;
  if (posix) {
    const verified = isWindowsPlatform(context.platform ?? process.platform)
      ? await isInstalledGitShell(interpreter)
      : await isTrustedSystemExecutable(
          segment.argv[0] ?? "",
          interpreter,
          allowlist && context.enforcePlannedArgv && !context.transportArgv,
        );
    if (!verified || (!allowlist && (await isAmbiguousShellScriptPath(token, cwd)))) {
      return undefined;
    }
  }
  const nativeWindowsEntry =
    posix &&
    isWindowsPlatform(context.platform ?? process.platform) &&
    !context.windowsNativeArgv &&
    !(
      context.windowsPosixParent &&
      source.argv[0] === interpreter?.rawExecutable &&
      path
        .basename(path.dirname(path.dirname(interpreter?.resolvedRealPath ?? "")))
        .toLowerCase() === "usr"
    );
  if (nativeWindowsEntry && /[*?[\]{}]/u.test(token)) {
    return undefined;
  }
  const unprovenArguments =
    nativeWindowsEntry && segment.argv.slice(index + 1).some((arg) => /[*?[\]{}]/u.test(arg));
  const base = cwd?.trim() ? cwd : process.cwd();
  const candidate = posix
    ? resolvePosixShellScriptPath(token, base)
    : path.resolve(base, expandHomePrefix(token));
  if (!candidate) {
    return undefined;
  }
  const oneShot =
    posix &&
    (unprovenArguments ||
      (operand.terminator !== undefined && !["--", "-b", "+b"].includes(operand.terminator)) ||
      segment.argv.some(
        (arg, i) =>
          (!arg.trim() && (i <= index || !isWindowsPlatform(context.platform))) ||
          (i < index && path.resolve(base, arg) === candidate),
      ));
  const realPath = await resolveExecutableRealPath(candidate);
  if (
    posix &&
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
  const launcherMatches = posix
    ? await matchRetainedShellLaunchers(source, context, allowlist, realPath)
    : [];
  if (!launcherMatches) {
    return undefined;
  }
  const argv: [string, ...string[]] = [candidate, ...segment.argv.slice(index + 1)];
  return { argv, trustPath, posix, oneShot, unprovenArguments, launcherMatches };
}

type ShellWrapperPositionalArgvCandidate = {
  path: string;
  trustPath: string;
  argv: string[];
  durable: boolean;
  forwardedExecutable?: ExecCommandSegment["forwardedExecutable"];
};

async function resolveShellWrapperPositionalArgvCandidate(params: {
  carrier: NonNullable<ReturnType<typeof parseShellPositionalCarrier>>;
  segment: ExecCommandSegment;
  remote?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
}): Promise<ShellWrapperPositionalArgvCandidate | undefined> {
  if (!isShellWrapperSegment(params.segment)) {
    return undefined;
  }

  const argv = resolveSegmentSourceArgv(params.segment);
  if (!Array.isArray(argv) || argv.length < 4) {
    return undefined;
  }

  const wrapper = normalizeExecutableToken(argv[0] ?? "");
  if (!["ash", "bash", "dash", "fish", "ksh", "sh", "zsh"].includes(wrapper)) {
    return undefined;
  }

  const inline = resolvePosixInlineCommand(argv);
  if (params.remote && inline.postCommandOptions) {
    return undefined;
  }
  const selection = resolvePositionalShellProgram(argv, wrapper, inline, params.carrier);
  if (
    !selection ||
    selection === "unstable" ||
    (params.segment.firstExpansion ?? Infinity) <= selection.argvIndex
  ) {
    return undefined;
  }
  if (
    !params.remote &&
    !(await isTrustedSystemExecutable(argv[0] ?? "", params.segment.resolution?.execution))
  ) {
    return undefined;
  }
  const { argvIndex, exactTail: durable } = selection;
  const carriedExecutable = argv[argvIndex];
  if (!carriedExecutable || carriedExecutable.trim() !== carriedExecutable) {
    return undefined;
  }
  const carriedArgv = argv.slice(argvIndex);
  if (isWindowsPlatform(params.platform) && !canDelegateGitShellArgv(carriedArgv)) {
    return undefined;
  }
  const isWrapper = (file: string) => isDispatchLauncher(file) || isShellWrapperExecutable(file);
  if (isWrapper(carriedExecutable)) {
    return undefined;
  }

  if (params.remote) {
    if (!path.posix.isAbsolute(carriedExecutable)) {
      return undefined;
    }
    const trustPath =
      (await resolveExecutableRealPath(carriedExecutable)) ??
      path.posix.normalize(carriedExecutable);
    if (isWrapper(trustPath)) {
      return undefined;
    }
    return {
      path: carriedExecutable,
      trustPath,
      argv: carriedArgv,
      durable,
    };
  }

  const { resolvedPath: candidatePath, resolvedRealPath: trustPath } =
    await resolveLiteralExecutable(carriedExecutable, {
      cwd: params.cwd,
      env: params.env,
      useCache: false,
    });
  const bare = !isWindowsPlatform(params.platform) && !carriedExecutable.includes("/");
  if (
    !candidatePath ||
    !trustPath ||
    isWrapper(trustPath) ||
    (bare &&
      (!path.isAbsolute(candidatePath) ||
        resolveShellPositionalTarget(
          argv.with(argvIndex, candidatePath),
          inline,
          params.carrier,
        ) === "unstable"))
  ) {
    return undefined;
  }
  return {
    path: candidatePath,
    trustPath,
    argv: carriedArgv.with(0, trustPath),
    durable,
    forwardedExecutable: bare ? { argvIndex, path: candidatePath } : undefined,
  };
}

function addAllowAlwaysPattern(
  out: AllowAlwaysPattern[],
  pattern: string,
  argPattern?: string,
): void {
  if (pattern.trim() !== pattern) {
    return;
  }
  const exists = out.some(
    (p) => p.pattern === pattern && (p.argPattern ?? undefined) === (argPattern ?? undefined),
  );
  if (!exists) {
    out.push({ pattern, argPattern });
  }
}

async function collectAllowAlwaysPatterns(
  inputSegment: ExecCommandSegment,
  params: Omit<Parameters<typeof resolveAllowAlwaysPatternEntries>[0], "segments">,
  depth: number,
  out: AllowAlwaysPattern[],
) {
  if (
    depth >= 3 ||
    inputSegment.resolution?.policyBlocked ||
    inputSegment.firstExpansion !== undefined ||
    (inputSegment.resolution?.unverifiedWrapper && !isWindowsPlatform(params.platform))
  ) {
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
  if (!trustPlan.shellWrapperExecutable) {
    const argPattern = buildCwdBoundHashedArgPattern(
      segment.argv,
      params.cwd ?? process.cwd(),
      params.platform,
    );
    addAllowAlwaysPattern(out, candidatePath, argPattern);
    return;
  }
  const powerShellFileScriptArgv = resolvePowerShellFileScriptArgv({
    platform: params.platform,
    segment,
    cwd: params.cwd,
  });
  if (!(await canDelegateLocalShell(segment, params.platform))) {
    return;
  }
  const inlineCommand = powerShellFileScriptArgv ? null : trustPlan.shellInlineCommand;
  if (inlineCommand && isOpaquePosixShellWrapperSegment(segment)) {
    return;
  }
  const carrier = inlineCommand && parseShellPositionalCarrier(inlineCommand);
  const positionalArgvCandidate = carrier
    ? await resolveShellWrapperPositionalArgvCandidate({
        carrier,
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
    const script = await resolveShellScriptCandidate(
      segment,
      params,
      powerShellFileScriptArgv,
      inputSegment,
    );
    if (script && !script.oneShot && !(script.posix && /[*?]/u.test(script.trustPath))) {
      const argPattern = buildCwdBoundHashedArgPattern(
        script.argv,
        params.cwd?.trim() ? params.cwd : process.cwd(),
        params.platform,
      );
      addAllowAlwaysPattern(out, script.trustPath, argPattern);
    }
    return;
  }
  if (
    !isWindowsPlatform(params.platform) ||
    POSIX_SHELL_WRAPPERS.has(normalizeExecutableToken(segment.argv[0] ?? ""))
  ) {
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
  segments: ExecCommandSegment[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
  strictInlineEval?: boolean;
}): Promise<AllowAlwaysPattern[]> {
  const patterns: AllowAlwaysPattern[] = [];
  for (const segment of params.segments) {
    await collectAllowAlwaysPatterns(segment, params, 0, patterns);
  }
  return patterns;
}

export function resolveShellTransportCoverage(
  segment: ExecCommandSegment,
  command: string,
  cwd?: string,
  platform?: string | null,
) {
  const { argv, resolution } = segment;
  const transport = resolution?.effectiveArgv ?? argv;
  const target = resolution?.execution.resolvedRealPath;
  const file = powerShellFileInvocation(transport);
  const posix = POSIX_PARSEABLE_SHELL_WRAPPERS.has(normalizeExecutableToken(transport[0] ?? ""));
  if (!posix && (!file || canDelegateShell(transport, target))) {
    return undefined;
  }
  const token = argv[0];
  const payload = extractBindableShellWrapperInlineCommand(argv);
  if (
    !cwd ||
    !target ||
    !token ||
    transport.length !== argv.length ||
    path.posix.normalize(token) !== target ||
    token.split("/").includes("..") ||
    payload === null ||
    (payload !== command && argv[file?.argvIndex ?? argv.length - 1] !== command) ||
    (file
      ? file.hasStartup || file.changesDirectory
      : resolvePosixInlineCommand(argv).valueTokenIndex !== argv.length - 1)
  ) {
    return { complete: false, patterns: [] };
  }
  const argPattern = buildCwdBoundHashedArgPattern(argv, cwd, platform, "shell");
  return { complete: true, patterns: [{ pattern: target, argPattern }] };
}

export async function evaluateShellAllowlistWithAuthorization(
  params: {
    command: string;
    shellArgv?: string[];
    prepareDirectShellEnv?: () => void;
    unknownInheritedEnv?: boolean;
    env?: NodeJS.ProcessEnv;
  } & ExecAllowlistContext,
): Promise<ExecAllowlistAnalysis> {
  const windows = isWindowsPlatform(params.platform);
  const authorizeArgv =
    !windows &&
    params.shellArgv &&
    (await requiresShellArgvAuthorization({
      argv: params.shellArgv,
      cwd: params.cwd,
      env: params.env,
      remote: params.remotePaths !== undefined,
    }));
  if (authorizeArgv) {
    params.prepareDirectShellEnv?.();
  }
  if (windows || authorizeArgv) {
    const analysis =
      authorizeArgv && params.shellArgv
        ? await analyzeArgvCommand({ argv: params.shellArgv, cwd: params.cwd, env: params.env })
        : hasShellLineContinuation(params.command)
          ? undefined
          : await analyzeWindowsShellCommand(params);
    if (!analysis?.ok) {
      return { analysisOk: false, ...emptyExecAllowlistEvaluation(), segments: [] };
    }
    const shell = authorizeArgv ? params.shellArgv : undefined;
    const transport =
      shell && analysis.segments[0]
        ? resolveShellTransportCoverage(
            analysis.segments[0],
            params.command,
            params.remotePaths ? undefined : params.cwd,
            params.platform,
          )
        : undefined;
    const shellGrant = transport?.patterns[0];
    const exact =
      shellGrant &&
      params.allowlist.find(
        (entry) =>
          entry.pattern === shellGrant.pattern && entry.argPattern === shellGrant.argPattern,
      );
    const evaluation = await evaluateExecAllowlist({
      ...params,
      analysis,
      windowsNativeArgv: windows && params.enforcePlannedArgv === true && !params.transportArgv,
      allowlist: transport ? (exact ? [exact] : []) : params.allowlist,
      autoAllowSkills: !transport && params.autoAllowSkills,
      inspectionCommand: shell ? params.command : undefined,
      shellGrant,
      allowShellBuiltins: windows,
    });
    return {
      analysisOk: true,
      ...evaluation,
      segments: analysis.segments,
      directShellArgv: shell,
      uncertainCwd: shell ? true : undefined,
      shellGrant,
      authorizationPlan:
        exact && evaluation.allowlistSatisfied && evaluation.segmentAllowlistEntries[0] === exact
          ? await planExecAuthorization({ ...params, analysis })
          : undefined,
    };
  }
  const allowlistContext = { ...params, allowShellBuiltins: true };
  const authorizationPlan = await planShellAuthorization({
    ...params,
    matchesPreparedPayload(wrapper, child) {
      if (!usesRemotePosixPaths(params) || child.resolution?.unverifiedWrapper) {
        return false;
      }
      const shell = preparedShellIdentity(
        wrapper,
        params.preparedPatterns,
        params.cwd,
        params.platform,
      );
      const argv = child.resolution?.effectiveArgv ?? child.argv;
      const target = argv[0];
      return Boolean(
        shell &&
        target &&
        child.firstExpansion === undefined &&
        !isShellWrapperExecutable(target) &&
        remoteTrustPath(target, undefined, params, argv, true, shell),
      );
    },
  });
  if (!authorizationPlan.ok) {
    return {
      analysisOk: false,
      uncertainCwd: true,
      ...emptyExecAllowlistEvaluation(),
      segments: Array.isArray(authorizationPlan.inspection) ? authorizationPlan.inspection : [],
      authorizationPlan,
    };
  }
  return evaluateAuthorizationPlan({
    plan: authorizationPlan,
    context: allowlistContext,
  });
}
