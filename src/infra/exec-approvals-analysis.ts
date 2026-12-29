import path from "node:path";
import type { ExecCommandSegment } from "./exec-command-analysis-types.js";
import { isShellApplet } from "./exec-command-resolution.js";
import { rebuildWindowsShellCommandFromSource, windowsEscapeArg } from "./windows-shell-command.js";

export { analyzeArgvCommand } from "./exec-argv-analysis.js";

export {
  matchAllowlist,
  buildCwdBoundHashedArgPattern,
  resolveApprovalAuditTrustPath,
  resolveCommandResolutionFromArgv,
  resolveExecutionTargetCandidatePath,
  resolveExecutionTargetResolution,
  resolveExecutionTargetTrustPath,
  resolvePolicyTargetCandidatePath,
  resolvePolicyTargetResolution,
  resolvePolicyTargetTrustPath,
  resolveExecutableTrustPath,
  type ExecutableResolution,
} from "./exec-command-resolution.js";

export { isWindowsPlatform } from "./windows-shell-command.js";
export type {
  ExecCommandAnalysis,
  ExecCommandSegment,
  ShellChainOperator,
} from "./exec-command-analysis-types.js";

function renderWindowsQuotedArgv(argv: readonly string[]):
  | { ok: true; rendered: string }
  | {
      ok: false;
      reason: string;
    } {
  const parts: string[] = [];
  for (const token of argv) {
    const result = windowsEscapeArg(token);
    if (!result.ok) {
      return { ok: false, reason: `unsafe windows token: ${token}` };
    }
    parts.push(result.escaped);
  }
  return { ok: true, rendered: parts.join(" ") };
}

export function resolvePlannedSegmentArgv(
  segment: ExecCommandSegment,
  options?: { safeBin?: boolean },
): string[] | null {
  if (segment.resolution?.policyBlocked === true) {
    return null;
  }
  const baseArgv =
    segment.resolution?.effectiveArgv && segment.resolution.effectiveArgv.length > 0
      ? segment.resolution.effectiveArgv
      : segment.argv;
  if (baseArgv.length === 0) {
    return null;
  }
  const argv = [...baseArgv];
  const dispatch = segment.resolution?.dispatch;
  const execution = segment.resolution?.execution;
  const realPath = execution?.resolvedRealPath?.trim();
  const lookupPath = execution?.resolvedPath?.trim();
  const resolvedExecutable =
    (dispatch || options?.safeBin || (execution && isShellApplet(execution))) &&
    realPath &&
    lookupPath &&
    path.basename(realPath) !== path.basename(lookupPath)
      ? lookupPath
      : (realPath ?? lookupPath ?? "");
  if (resolvedExecutable) {
    argv[0] = resolvedExecutable;
  }
  if (!dispatch) {
    return argv;
  }
  const prefix: string[] = [];
  for (const [index, launcher] of dispatch.entries()) {
    const invoked = launcher.resolvedPath;
    const target = launcher.resolvedRealPath;
    const child = dispatch[index + 1]?.argv ?? baseArgv;
    const offset = launcher.argv.length - child.length;
    if (
      !invoked ||
      !target ||
      offset < 1 ||
      !child.every((arg, i) => launcher.argv[offset + i] === arg)
    ) {
      return null;
    }
    prefix.push(
      path.basename(target) === path.basename(invoked) ? target : invoked,
      ...launcher.argv.slice(1, offset),
    );
  }
  return [...prefix, ...argv];
}

export function buildEnforcedShellCommand(params: {
  command: string;
  segments: ExecCommandSegment[];
  platform?: string | null;
}): { ok: boolean; command?: string; reason?: string } {
  if (params.platform !== "win32") {
    return { ok: false, reason: "unsupported platform" };
  }

  const rebuilt = rebuildWindowsShellCommandFromSource({
    command: params.command,
    renderSegment: (_raw, segmentIndex) => {
      const segment = params.segments[segmentIndex];
      if (!segment) {
        return { ok: false, reason: "segment mapping failed" };
      }
      const argv = resolvePlannedSegmentArgv(segment);
      if (!argv) {
        return { ok: false, reason: "segment execution plan unavailable" };
      }
      return renderWindowsQuotedArgv(argv);
    },
  });
  if (!rebuilt.ok) {
    return { ok: false, reason: rebuilt.reason };
  }
  if (rebuilt.segmentCount !== params.segments.length) {
    return { ok: false, reason: "segment count mismatch" };
  }
  return { ok: true, command: rebuilt.command };
}
