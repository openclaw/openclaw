import type { ExecAutoReviewHost } from "../infra/exec-auto-review.js";

export async function reviewExecRequestWithConfiguredModel(params: {
  cfg?: import("../config/types.openclaw.js").OpenClawConfig;
  agentId?: string;
  reviewer?: unknown;
  input: import("../infra/exec-auto-review.js").ExecAutoReviewInput;
}): Promise<import("../infra/exec-auto-review.js").ExecAutoReviewDecision> {
  const { createModelExecAutoReviewer } = await import("../agents/exec-auto-reviewer.js");
  const reviewer = createModelExecAutoReviewer({
    cfg: params.cfg,
    agentId: params.agentId,
    reviewer: params.reviewer as
      | import("../agents/exec-auto-reviewer.js").ExecReviewerConfig
      | undefined,
  });
  return reviewer(params.input);
}

export async function buildExecAutoReviewInputForShellCommand(params: {
  command: string;
  cwd?: string | null;
  host: import("../infra/exec-auto-review.js").ExecAutoReviewHost;
  envKeys?: readonly string[];
  agent?: {
    id?: string | null;
    sessionKey?: string | null;
  };
}): Promise<import("../infra/exec-auto-review.js").ExecAutoReviewInput | undefined> {
  const [
    { evaluateShellAllowlistWithAuthorization },
    { detectUnsafeExecControlShellCommand },
    { detectInlineEvalInSegments },
    { isBlockedShellWrapperCommand },
  ] = await Promise.all([
    import("../infra/exec-approvals.js"),
    import("../infra/exec-control-command-guard.js"),
    import("../infra/command-analysis/risks.js"),
    import("../infra/exec-wrapper-resolution.js"),
  ]);
  const command = params.command.trim();
  const host: ExecAutoReviewHost = params.host;
  if (!command) {
    return undefined;
  }
  const allowlistEval = await evaluateShellAllowlistWithAuthorization({
    command,
    allowlist: [],
    safeBins: new Set<string>(),
    cwd: params.cwd ?? undefined,
    platform: process.platform,
  });
  const [segment] = allowlistEval.segments;
  const boundSingleCommand =
    allowlistEval.analysisOk &&
    allowlistEval.segments.length === 1 &&
    segment !== undefined &&
    segment.raw.trim() === command;
  if (!boundSingleCommand) {
    return undefined;
  }
  if (
    segment.resolution?.policyBlocked === true ||
    isBlockedShellWrapperCommand(segment.argv, "review")
  ) {
    return undefined;
  }
  if ((await detectUnsafeExecControlShellCommand(command)) !== null) {
    return undefined;
  }
  const inlineEval = detectInlineEvalInSegments(allowlistEval.segments) !== null;
  const heredoc = segment.argv.some((token) => token.startsWith("<<"));
  return {
    command,
    argv: segment.argv,
    cwd: params.cwd ?? null,
    envKeys: params.envKeys,
    host,
    reason: inlineEval ? "strict-inline-eval" : heredoc ? "heredoc" : "approval-required",
    analysis: {
      parsed: true,
      allowlistMatched: false,
      inlineEval,
      ...(heredoc ? { heredoc } : {}),
    },
    agent: params.agent,
  };
}
