import type { SessionsDiffResult } from "../../packages/gateway-protocol/src/index.js";
import type { SessionDiffBaseline } from "../config/sessions/types.js";
import type { DiffReadTiming } from "../infra/diff-read-timing.js";
import { runGitReadOperation } from "../infra/git-read-cache.js";
import type { GitCheckoutComparison, GitCheckoutDiffInput } from "../infra/git-read-operations.js";

export async function loadCheckoutDiff(
  params: GitCheckoutDiffInput & { sessionKey: string; poll?: boolean },
  diffTiming?: DiffReadTiming,
): Promise<SessionsDiffResult> {
  const { sessionKey, poll, ...input } = params;
  const diff = await runGitReadOperation({ type: "checkout.diff", input }, { diffTiming, poll });
  return { ...diff, sessionKey };
}

export async function captureSessionDiffBaseline({
  sessionId,
  ...input
}: GitCheckoutComparison & { sessionId: string }): Promise<SessionDiffBaseline | undefined> {
  const baseline = await runGitReadOperation({ type: "checkout.baseline", input });
  return baseline ? { ...baseline, sessionId } : undefined;
}
