import { isPendingIMessageApprovalPoll } from "./approval-polls.js";
import { isPendingIMessageApprovalReactionPrompt } from "./approval-reaction-poll-targets.js";
import { normalizeIMessageMessageGuidForLookup } from "./message-resource-db.js";

export async function assertNotIMessageApprovalPrompt(
  action: string,
  messageId: string,
): Promise<void> {
  const guid = normalizeIMessageMessageGuidForLookup(messageId);
  const [reactionPrompt, poll] = await Promise.all([
    isPendingIMessageApprovalReactionPrompt(guid),
    isPendingIMessageApprovalPoll(guid),
  ]);
  if (reactionPrompt || poll) {
    throw new Error(
      `iMessage ${action} cannot target an approval prompt. An approver must answer it.`,
    );
  }
}
