import type { SessionsDiffResult } from "../../packages/gateway-protocol/src/index.js";
import type { SessionDiffBaseline } from "../config/sessions/types.js";
import type { DiffReadTiming } from "../infra/diff-read-timing.js";
import { runGitReadOperation } from "../infra/git-read-cache.js";
import type { GitCheckoutDiffInput } from "../infra/git-read-operations.js";
import { resolveGatewaySessionDiffCwd } from "./session-diff-local-checkout.js";

export async function loadCheckoutDiff(
  params: GitCheckoutDiffInput & { sessionKey: string; poll?: boolean },
  diffTiming?: DiffReadTiming,
): Promise<SessionsDiffResult> {
  const { sessionKey, poll, ...input } = params;
  const diff = await runGitReadOperation({ type: "checkout.diff", input }, { diffTiming, poll });
  return { ...diff, sessionKey };
}

export async function captureSessionDiffBaseline(params: {
  cwd: string;
  sessionId: string;
}): Promise<SessionDiffBaseline | undefined> {
  const cwd = await resolveGatewaySessionDiffCwd(params.cwd);
  if (!cwd) {
    return undefined;
  }
  const baseline = await runGitReadOperation({
    type: "checkout.baseline",
    input: { cwd },
  });
  return baseline ? { ...baseline, sessionId: params.sessionId } : undefined;
}
