import { loadCliSessionPromptContext, matchesCliSessionBinding } from "./session-history.js";
import type { PreparedCliRunContext } from "./types.js";
export async function resolveCheckpointResume(
  context: PreparedCliRunContext,
  sameResume: boolean,
  cliSessionIdToUse?: string,
) {
  const params = context.params;
  const binding = params.cliSessionBinding;
  const retryFromCheckpoint =
    sameResume &&
    context.resumeContext &&
    params.forkCliSessionOnResume &&
    binding &&
    matchesCliSessionBinding(binding, cliSessionIdToUse) &&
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
