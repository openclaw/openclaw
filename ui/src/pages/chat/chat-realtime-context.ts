import { captureChatWorkContext } from "../../../../src/chat/work-context.js";
import type { ChatRealtimeState } from "./chat-realtime.ts";
import { hasPendingChatAttachmentAdmission } from "./chat-submit-guard.ts";
import type { RealtimeTalkWorkContext } from "./talk/shared.ts";

/** Capture at speech start; claim the one-shot reference only when a consult submits. */
export function captureChatRealtimeWorkContext(
  host: ChatRealtimeState,
  isCurrent: () => boolean,
): RealtimeTalkWorkContext | undefined {
  if (!isCurrent()) {
    return undefined;
  }
  const attachment = host.chatAttachments?.find((item) => item.workContext);
  const context = attachment?.workContext
    ? { ...host.getWorkContext?.(), ...attachment.workContext }
    : host.getWorkContext?.();
  if (!context) {
    return undefined;
  }
  const { client, sessionKey } = host;
  const snapshot = captureChatWorkContext(context);
  let claimed = false;
  let remainingAttachments: ChatRealtimeState["chatAttachments"];
  let accepted = false;
  let pending = 0;
  let available = true;
  return {
    take() {
      pending++;
      if (!isCurrent()) {
        return undefined;
      }
      if (!claimed) {
        claimed = true;
        if (attachment) {
          available =
            Boolean(host.chatAttachments?.includes(attachment)) &&
            !hasPendingChatAttachmentAdmission(host, attachment);
          if (available) {
            host.chatAttachments = host.chatAttachments?.filter((item) => item !== attachment);
            remainingAttachments = host.chatAttachments;
            host.composerDraftChanged?.();
          }
        }
      }
      return available ? snapshot : undefined;
    },
    settle(wasAccepted) {
      pending--;
      accepted ||= wasAccepted;
      // End Talk retires capture/submission, but a refused handoff still belongs
      // to the unchanged composer even after that voice session has ended.
      if (
        pending ||
        accepted ||
        !remainingAttachments ||
        !attachment ||
        host.client !== client ||
        host.sessionKey !== sessionKey
      ) {
        return;
      }
      // A newer attachment wins; a late failure never replaces it or another session's draft.
      if (
        host.chatAttachments === remainingAttachments &&
        !host.chatAttachments.some((item) => item.workContext)
      ) {
        host.chatAttachments = [...(host.chatAttachments ?? []), attachment];
        host.composerDraftChanged?.();
      }
      remainingAttachments = undefined;
      claimed = false;
    },
  };
}
