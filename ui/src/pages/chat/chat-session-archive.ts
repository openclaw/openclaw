import { releaseChatAttachmentPayloads } from "./attachment-payload-store.ts";
import type { ChatPageHost } from "./chat-state-host.ts";

export function setSelectedChatSessionArchived(state: ChatPageHost, archived: boolean): void {
  state.selectedChatSessionArchived = archived;
  if (archived) {
    releaseChatAttachmentPayloads(state.chatAttachments);
    state.chatMessage = "";
    state.chatMentions = [];
    state.chatGoalDraftMode = null;
    state.chatReplyTarget = null;
    state.chatAttachments = [];
    state.composerDraftChanged?.("replace");
  }
}
