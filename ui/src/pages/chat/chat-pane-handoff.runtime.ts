import { formatUiError } from "../../lib/format-error.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  getChatHistoryLoadState,
  isInitialChatHistoryUnavailable,
  setChatError,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { PaneSessionHandoff } from "./chat-pane-handoff-lifecycle.ts";

export function sendDraftSessionHandoff(draft: string): NonNullable<PaneSessionHandoff["send"]> {
  return async (state, sendDraft, capturePresentation) => {
    await Promise.resolve();
    const presentationIsCurrent = capturePresentation();
    const connectionIsCurrent = captureChatConnectionOwner(state);
    const sessions = state.sessions;
    const attachments = state.chatAttachments;
    const mentions = state.chatMentions;
    const goalMode = state.chatGoalDraftMode;
    const replyTarget = state.chatReplyTarget;
    const isCurrent = () =>
      presentationIsCurrent() &&
      connectionIsCurrent() &&
      state.sessions === sessions &&
      state.chatMessage === draft &&
      state.chatAttachments === attachments &&
      state.chatMentions === mentions &&
      state.chatGoalDraftMode === goalMode &&
      state.chatReplyTarget === replyTarget;
    if (!isCurrent()) {
      return;
    }
    const load = getChatHistoryLoadState(state);
    const ready =
      load.phase === "in-flight"
        ? load.promise
        : load.phase === "idle" && isInitialChatHistoryUnavailable(state)
          ? loadChatHistory(state, { startup: true, deferBranches: true })
          : Promise.resolve();
    try {
      await ready;
      if (isCurrent() && !isInitialChatHistoryUnavailable(state)) {
        await sendDraft();
      }
    } catch (error: unknown) {
      if (isCurrent()) {
        setChatError(state, formatUiError(error));
      }
    }
  };
}
