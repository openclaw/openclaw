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

function renderWindowsQuotedArgv(
  argv: readonly string[],
  nativeShell: boolean,
):
  | { ok: true; rendered: string }
  | {
      ok: false;
      reason: string;
    } {
  const parts: string[] = [];
  for (const [index, token] of argv.entries()) {
    const result = windowsEscapeArg(token);
    if (!result.ok) {
      return { ok: false, reason: `unsafe windows token: ${token}` };
    }
    parts.push(
      nativeShell && index > 0
        ? `"${token
            .replace(/(\\*)"/g, (_match, slashes: string) => slashes + slashes + '\\"')
            .replace(/\\+$/g, (slashes) => slashes + slashes)}"`
        : result.escaped,
    );
  }
  if (nativeShell) {
    parts.splice(1, 0, "--%");
  }
  return { ok: true, rendered: parts.join(" ") };
}

export function resolvePlannedSegmentArgv(
  segment: ExecCommandSegment,
  options?: { safeBin?: boolean; allowlist?: boolean },
): string[] | null {
  if (segment.resolution?.policyBlocked === true) {
    return null;
  }
  const outer =
    options?.allowlist && segment.resolution?.unverifiedWrapper?.resolvedRealPath
      ? segment.resolution.unverifiedWrapper
      : undefined;
  const baseArgv =
    !outer && segment.resolution?.effectiveArgv && segment.resolution.effectiveArgv.length > 0
      ? segment.resolution.effectiveArgv
      : segment.argv;
  if (baseArgv.length === 0) {
    return null;
  }
  const argv = [...baseArgv];
  if (options?.allowlist && segment.forwardedExecutable) {
    argv[segment.forwardedExecutable.argvIndex] = segment.forwardedExecutable.path;
  }
  const execution = outer ?? segment.resolution?.execution;
  const realPath = execution?.resolvedRealPath;
  const lookupPath = execution?.resolvedPath;
  const resolvedExecutable =
    (options?.safeBin || (execution && isShellApplet(execution))) &&
    realPath &&
    lookupPath &&
    path.basename(realPath) !== path.basename(lookupPath)
      ? lookupPath
      : (realPath ?? lookupPath ?? "");
  if (resolvedExecutable) {
    argv[0] = resolvedExecutable;
  }
  return argv;
}

export function buildEnforcedShellCommand(params: {
  command: string;
  segments: ExecCommandSegment[];
  platform?: string | null;
  preserveLauncher?: boolean;
}): { ok: boolean; command?: string; reason?: string; nativeShell?: boolean } {
  if (params.platform !== "win32") {
    return { ok: false, reason: "unsupported platform" };
  }

  let nativeShell = false;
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
      nativeShell = Boolean(
        segment.resolution?.execution.resolvedRealPath &&
        /^(?:bash|sh)\.exe$/i.test(path.win32.basename(argv[0] ?? "")),
      );
      if (nativeShell && params.preserveLauncher && segment.resolution?.wrapperChain?.length) {
        const offset = segment.argv.length - argv.length;
        const inner = segment.resolution.effectiveArgv;
        if (offset <= 0 || !inner?.every((word, i) => word === segment.argv[offset + i])) {
          return { ok: false, reason: "cannot preserve the approved Windows launcher" };
        }
        return renderWindowsQuotedArgv([...segment.argv.slice(0, offset), ...argv], true);
      }
      return renderWindowsQuotedArgv(argv, nativeShell);
    },
  });
  if (!rebuilt.ok) {
    return { ok: false, reason: rebuilt.reason };
  }
  if (rebuilt.segmentCount !== params.segments.length) {
    return { ok: false, reason: "segment count mismatch" };
  }
  return {
    ok: true,
    ...(nativeShell ? { nativeShell: true } : {}),
    command: nativeShell
      ? `$PSNativeCommandArgumentPassing='Legacy'; ${rebuilt.command}`
      : rebuilt.command,
  };
}
