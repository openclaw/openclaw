import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import {
  analyzeArgvCommand,
  evaluateExecAllowlist,
  evaluateShellAllowlistWithAuthorization,
  hasNodeCommandAllowAlwaysMarker,
  resolveAllowAlwaysPatternCoverage,
  resolvePlannedSegmentArgv,
  type ExecAllowlistAnalysis,
  type ExecApprovalsResolved,
  type ExecCommandSegment,
  type ExecSegmentSatisfiedBy,
  type ExecSecurity,
  type SkillBinTrustEntry,
} from "../infra/exec-approvals.js";
import type { ExecAuthorizationPlan } from "../infra/exec-authorization-plan.js";
import { buildAuthorizedShellCommandFromPlan } from "../infra/exec-authorization-render.js";
import {
  isCwdBoundHashedArgPattern,
  isPosixScriptShell,
  isTrustedSystemExecutable,
} from "../infra/exec-command-resolution.js";
import { resolveExecSafeBinRuntimePolicy } from "../infra/exec-safe-bin-runtime-policy.js";
import {
  hasPosixShellStartupBeforeInlineCommand,
  normalizeExecutableToken,
  POSIX_PARSEABLE_SHELL_WRAPPERS,
  POSIX_SHELL_WRAPPERS,
  resolveShellWrapperTransportArgv,
} from "../infra/exec-wrapper-resolution.js";
import {
  POSIX_INLINE_COMMAND_FLAGS,
  resolveInlineCommandMatch,
} from "../infra/shell-inline-command.js";
import { formatExecCommand } from "../infra/system-run-command.js";
import { unwrapArgvForMutableOperand } from "../infra/system-run-mutable-file-operand.js";
import { isLiteralWindowsDispatch } from "../infra/windows-shell-command.js";
import type { RunResult } from "./invoke-types.js";

type SystemRunAllowlistAnalysis = ExecAllowlistAnalysis & {
  allowlistAuthorizationSatisfied: boolean;
};

export function selectSystemRunShell(argv: string[], inspected?: string[]) {
  const shell =
    resolveShellWrapperTransportArgv(argv) ??
    (inspected &&
      isPosixScriptShell(inspected[0] ?? "") &&
      resolveShellWrapperTransportArgv(inspected));
  if (!shell) {
    return null;
  }
  const index = argv.length - shell.length;
  if (index < 0 || !shell.every((token, offset) => argv[index + offset] === token)) {
    return null;
  }
  return {
    shell,
    index,
    startup: hasPosixShellStartupBeforeInlineCommand(shell),
    ordinary:
      shell.length === 3 &&
      (shell[1] === "-c" ||
        (shell[1] === "-lc" && normalizeExecutableToken(shell[0] ?? "") === "sh")),
  };
}

export async function evaluateSystemRunAllowlist(params: {
  shellCommand: string | null;
  argv: string[];
  approvals: ExecApprovalsResolved;
  security: ExecSecurity;
  delegated?: boolean;
  safeBins: Awaited<ReturnType<typeof resolveExecSafeBinRuntimePolicy>>["safeBins"];
  safeBinProfiles: Awaited<ReturnType<typeof resolveExecSafeBinRuntimePolicy>>["safeBinProfiles"];
  trustedSafeBinDirs: Awaited<
    ReturnType<typeof resolveExecSafeBinRuntimePolicy>
  >["trustedSafeBinDirs"];
  cwd: string | undefined;
  env: Record<string, string> | undefined;
  skillBins: SkillBinTrustEntry[];
  autoAllowSkills: boolean;
}): Promise<SystemRunAllowlistAnalysis> {
  const context = {
    allowlist: params.approvals.allowlist,
    safeBins: params.safeBins,
    safeBinProfiles: params.safeBinProfiles,
    cwd: params.cwd,
    trustedSafeBinDirs: params.trustedSafeBinDirs,
    skillBins: params.skillBins,
    autoAllowSkills: params.autoAllowSkills,
  };
  let evaluation: ExecAllowlistAnalysis;
  if (params.shellCommand) {
    const shellCommand = params.shellCommand;
    const shellArgv = selectSystemRunShell(params.argv)?.shell;
    evaluation = await evaluateShellAllowlistWithAuthorization({
      ...context,
      command: shellCommand,
      shellArgv: shellArgv ?? params.argv,
      transportArgv: params.argv,
      enforcePlannedArgv: params.delegated,
      renderTransport:
        process.platform !== "win32" &&
        params.security === "allowlist" &&
        shellArgv &&
        POSIX_PARSEABLE_SHELL_WRAPPERS.has(normalizeExecutableToken(shellArgv[0] ?? ""))
          ? (analysis) => renderShellArgv(params.argv, shellCommand, analysis)
          : undefined,
      env: params.env,
      platform: process.platform,
    });
  } else {
    const analysis = await analyzeArgvCommand({
      argv: params.argv,
      cwd: params.cwd,
      env: params.env,
    });
    evaluation = {
      ...(await evaluateExecAllowlist({
        ...context,
        directNode: true,
        env: params.env,
        analysis,
        enforcePlannedArgv: params.security === "allowlist",
      })),
      analysisOk: analysis.ok,
      segments: analysis.segments,
    };
    for (const [index, match] of evaluation.segmentAllowlistEntries.entries()) {
      if (!isCwdBoundHashedArgPattern(match?.argPattern)) {
        continue;
      }
      const selected = evaluation.allowlistMatches;
      const dispatch = analysis.segments[index]?.resolution?.dispatch;
      const launcher = dispatch?.length === 1 ? dispatch[0] : undefined;
      let scope: "child" | "saved-invocation" = "child";
      if (
        process.platform !== "win32" &&
        analysis.segments.length === 1 &&
        launcher &&
        selected.length === 2 &&
        match?.source === "allow-always" &&
        hasNodeCommandAllowAlwaysMarker({
          allowlist: context.allowlist,
          commandText: formatExecCommand(params.argv),
        }) &&
        !(await isTrustedSystemExecutable(launcher.rawExecutable, launcher))
      ) {
        const coverage = await resolveAllowAlwaysPatternCoverage({
          segments: analysis.segments,
          cwd: params.cwd,
          env: params.env,
          platform: process.platform,
        });
        const [wrapper, child] = coverage.patterns;
        if (
          coverage.complete &&
          coverage.patterns.length === 2 &&
          wrapper &&
          child &&
          child.pattern === match.pattern &&
          child.argPattern === match.argPattern &&
          wrapper.pattern === launcher.resolvedRealPath
        ) {
          const saved = context.allowlist.find(
            (rule) =>
              rule.source === "allow-always" &&
              rule.pattern === wrapper.pattern &&
              rule.argPattern === wrapper.argPattern,
          );
          if (saved) {
            selected[0] = { ...saved, resolvedPath: wrapper.pattern };
            scope = "saved-invocation";
          }
        }
      }
      (evaluation.cwdBoundSegments ??= new Map()).set(index, scope);
    }
  }
  return {
    ...evaluation,
    allowlistSatisfied:
      params.security === "allowlist" && evaluation.analysisOk && evaluation.allowlistSatisfied,
    allowlistAuthorizationSatisfied: evaluation.analysisOk && evaluation.allowlistSatisfied,
  };
}

export async function resolvePlannedAllowlistArgv(params: {
  security: ExecSecurity;
  delegated?: boolean;
  shellCommand: string | null;
  policy: {
    approvedByAsk: boolean;
    analysisOk: boolean;
    allowlistSatisfied: boolean;
  };
  segments: ExecCommandSegment[];
  segmentSatisfiedBy: ExecSegmentSatisfiedBy[];
}): Promise<string[] | undefined | null> {
  if (
    params.security !== "allowlist" ||
    params.policy.approvedByAsk ||
    params.shellCommand ||
    !params.policy.analysisOk ||
    !params.policy.allowlistSatisfied ||
    params.segments.length !== 1
  ) {
    return undefined;
  }
  const segment = expectDefined(params.segments[0], "segments entry at 0");
  const plannedAllowlistArgv = resolvePlannedSegmentArgv(segment, {
    safeBin: params.segmentSatisfiedBy[0] === "safeBins",
  });
  if (!plannedAllowlistArgv?.length) {
    return null;
  }
  const execution = segment.resolution?.execution;
  const dispatch = segment.resolution?.dispatch;
  const target = dispatch ? execution?.resolvedRealPath : plannedAllowlistArgv[0];
  if (
    !execution?.resolvedPath ||
    !target ||
    process.platform === "win32" ||
    execution.resolvedPath === target
  ) {
    return plannedAllowlistArgv;
  }
  const shell = isPosixScriptShell(execution.rawExecutable) || isPosixScriptShell(target);
  if (shell && path.basename(execution.resolvedPath) !== path.basename(target)) {
    if (!(await isTrustedSystemExecutable(execution.rawExecutable, execution, !dispatch))) {
      return null;
    }
    if (!dispatch && selectSystemRunShell(segment.resolution?.effectiveArgv ?? segment.argv)) {
      plannedAllowlistArgv[0] = execution.resolvedPath;
    }
  } else if (!shell && params.delegated && !dispatch && execution.resolvedRealPath === target) {
    plannedAllowlistArgv[0] = execution.resolvedPath;
  }
  return plannedAllowlistArgv;
}

export function resolveWindowsLiteralSegment(params: {
  isWindows: boolean;
  security: ExecSecurity;
  policy: { approvedByAsk: boolean };
  shellCommand: string | null;
  segments: ExecCommandSegment[];
  argv: string[];
}) {
  const segment = params.segments[0];
  return params.isWindows &&
    (params.security === "allowlist" || params.policy.approvedByAsk) &&
    params.shellCommand &&
    segment &&
    params.segments.length === 1 &&
    isLiteralWindowsDispatch(params.shellCommand, segment, params.argv)
    ? segment
    : undefined;
}

export async function resolveSystemRunExecArgv(params: {
  exactCommand?: ExecApprovalsResolved["allowlist"][number];
  retainWindowsShell?: boolean;
  plannedAllowlistArgv: string[] | undefined;
  argv: string[];
  security: ExecSecurity;
  isWindows: boolean;
  policy: {
    approvedByAsk: boolean;
    analysisOk: boolean;
    allowlistSatisfied: boolean;
  };
  shellCommand: string | null;
  segments: ExecCommandSegment[];
  segmentSatisfiedBy: ExecSegmentSatisfiedBy[];
  authorizationPlan: ExecAuthorizationPlan | undefined;
}): Promise<string[] | null> {
  const execArgv = params.plannedAllowlistArgv ?? params.argv;
  const segment = resolveWindowsLiteralSegment(params);
  if (segment) {
    return resolvePlannedSegmentArgv(segment);
  }
  if (params.exactCommand || params.retainWindowsShell) {
    return params.argv;
  }
  if (
    params.security !== "allowlist" ||
    params.policy.approvedByAsk ||
    !params.shellCommand ||
    !params.policy.analysisOk ||
    !params.policy.allowlistSatisfied
  ) {
    return execArgv;
  }
  const transportArgv = selectSystemRunShell(params.argv)?.shell;
  const executable = normalizeExecutableToken(transportArgv?.[0] ?? "");
  const parseableTransport =
    transportArgv && POSIX_PARSEABLE_SHELL_WRAPPERS.has(executable) ? transportArgv : null;
  if (POSIX_SHELL_WRAPPERS.has(executable) && !parseableTransport) {
    return null;
  }
  if (params.isWindows) {
    return params.segments.length === 1
      ? resolvePlannedSegmentArgv(expectDefined(params.segments[0], "segments entry at 0"))
      : execArgv;
  }
  return parseableTransport ? renderShellArgv(params.argv, params.shellCommand, params) : execArgv;
}

function renderShellArgv(
  argv: string[],
  command: string,
  params: Pick<ExecAllowlistAnalysis, "authorizationPlan" | "segmentSatisfiedBy">,
) {
  if (!params.segmentSatisfiedBy.some((entry) => entry === "safeBins" || entry === "inlineChain")) {
    return argv;
  }
  if (!params.authorizationPlan) {
    return null;
  }
  const rebuilt = buildAuthorizedShellCommandFromPlan({
    plan: params.authorizationPlan,
    mode: "safeBins",
    segmentSatisfiedBy: params.segmentSatisfiedBy,
  });
  if (!rebuilt.ok || !rebuilt.command) {
    return null;
  }
  return replacePosixShellInlineCommand({
    argv,
    oldCommand: command,
    nextCommand: rebuilt.command,
  });
}

export function resolvePosixShellPayload(argv: string[]) {
  const selection = selectSystemRunShell(argv, unwrapArgvForMutableOperand(argv).argv);
  if (!selection) {
    return null;
  }
  const match = resolveInlineCommandMatch(selection.shell, POSIX_INLINE_COMMAND_FLAGS, {
    allowCombinedC: true,
  });
  if (match.valueTokenIndex === null || match.command === null) {
    return null;
  }
  return {
    index: selection.index + match.valueTokenIndex,
    command: match.command,
    fish: normalizeExecutableToken(selection.shell[0] ?? "") === "fish",
  };
}

export function replacePosixShellInlineCommand(params: {
  argv: string[];
  oldCommand: string;
  nextCommand: string;
}): string[] | null {
  const payload = resolvePosixShellPayload(params.argv);
  if (payload?.command !== params.oldCommand) {
    return null;
  }
  const token = params.argv[payload.index]?.trimEnd();
  if (!token?.endsWith(params.oldCommand)) {
    return null;
  }
  const rewritten = [...params.argv];
  rewritten[payload.index] =
    token.slice(0, token.length - params.oldCommand.length) + params.nextCommand;
  return rewritten;
}

export function applyOutputTruncation(result: RunResult): void {
  if (!result.truncated) {
    return;
  }
  const suffix = "... (truncated)";
  if (result.stderr.trim().length > 0) {
    result.stderr = `${result.stderr}\n${suffix}`;
  } else {
    result.stdout = `${result.stdout}\n${suffix}`;
  }
}
