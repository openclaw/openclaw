import { builtinCommandUsesFollowingText } from "../../../../src/auto-reply/command-following-text.js";
import { invitedSessionAccess } from "../../app/operator-access.ts";
import type { ChatAttachment, ChatReplyTarget } from "../../lib/chat/chat-types.ts";
import type { SlashCommandDef } from "../../lib/chat/commands.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import type { ChatInputRecall } from "./input-history.ts";
import { isPastedTextAttachment } from "./pasted-text-card.ts";

export function resolveCommandDraftPolicy(
  host: ChatHost,
  command: SlashCommandDef,
  args: string,
  attachments: ChatAttachment[],
  replyTarget: ChatReplyTarget | null,
  recall: ChatInputRecall | undefined,
) {
  const session = host.sessionsResult?.sessions.find((row) =>
    visibleSessionMatches(host, row.key, row.agentId ?? host.sessionsResultAgentId ?? undefined),
  );
  if (
    command.source !== "native" ||
    command.key === "new" ||
    builtinCommandUsesFollowingText(command.key, args) ||
    invitedSessionAccess(session) === "send"
  ) {
    return undefined;
  }
  return {
    foldedAttachments: attachments.filter((attachment) => !isPastedTextAttachment(attachment)),
    replyBelongsToDraft:
      recall !== undefined &&
      recall.index >= 0 &&
      replyTarget?.messageId === recall.replyTarget?.messageId &&
      replyTarget?.sourceMessageId === recall.replyTarget?.sourceMessageId,
  };
}
