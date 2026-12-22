import { resolveCliSessionId } from "./cli-run-recovery.js";
import { loadCliSessionPromptContext } from "./session-history.js";
import type { PreparedCliRunContext } from "./types.js";
export async function resolveCheckpointResume(
  context: PreparedCliRunContext,
  useResume: boolean,
  cliSessionIdToUse?: string,
) {
  const params = context.params;
  // Recovery reuses preparation. Only the same native resume receives this handoff.
  const sameResume =
    useResume && cliSessionIdToUse === resolveCliSessionId(context.reusableCliSession);
  const binding = params.cliSessionBinding;
  const retryFromCheckpoint =
    sameResume &&
    context.resumeContext &&
    params.forkCliSessionOnResume &&
    binding &&
    binding.sessionId === cliSessionIdToUse &&
    !binding.forkNextResume &&
    binding.resumeCheckpointId &&
    params.cliSessionResumeAt === binding.resumeCheckpointId;
  const resumeContext = retryFromCheckpoint
    ? (
        await loadCliSessionPromptContext({
          ...params,
          nativeSessionId: cliSessionIdToUse,
          checkpointNoticeOnly: true,
        })
      ).resumeContext
    : sameResume && !params.forkCliSessionOnResume
      ? context.resumeContext
      : undefined;
  return resumeContext;
}
