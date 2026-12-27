import type { FollowupRun } from "./queue/types.js";
import { resolveReplyToolPolicyCeilingOrigin } from "./reply-operation-run-state.js";

export function buildReplyMediaContextParams(
  { run, originatingAccountId }: FollowupRun,
  sessionKey: string | undefined,
  cfg: FollowupRun["run"]["config"],
) {
  return {
    cfg,
    agentId: run.agentId,
    sessionKey: run.runtimePolicySessionKey ?? sessionKey,
    workspaceDir: run.workspaceDir,
    mediaNormalizationOwner: run.mediaNormalizationOwner,
    messageProvider: run.messageProvider,
    accountId: originatingAccountId ?? run.agentAccountId,
    requesterOrigin: run.requesterOrigin,
    toolPolicyCeilingOrigin: resolveReplyToolPolicyCeilingOrigin(run),
    requesterSenderId: run.senderId,
    requesterSenderName: run.senderName,
    requesterSenderUsername: run.senderUsername,
    requesterSenderE164: run.senderE164,
  };
}
