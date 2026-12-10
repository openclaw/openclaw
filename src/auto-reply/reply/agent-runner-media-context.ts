import type { FollowupRun } from "./queue/types.js";

export function buildReplyMediaContextParams(
  { run, originatingAccountId, originatingChatType }: FollowupRun,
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
    groupId: run.groupId,
    chatType: originatingChatType,
    groupChannel: run.groupChannel,
    groupSpace: run.groupSpace,
    requesterSenderId: run.senderId,
    requesterSenderName: run.senderName,
    requesterSenderUsername: run.senderUsername,
    requesterSenderE164: run.senderE164,
  };
}
