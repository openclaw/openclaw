import { formatUiError } from "../../lib/format-error.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  getChatHistoryLoadState,
  isInitialChatHistoryUnavailable,
  setChatError,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { PaneSessionHandoff } from "./chat-pane-handoff-lifecycle.ts";
import { getChatComposerState } from "./components/chat-composer-state.ts";

export function sendDraftSessionHandoff(
  sessionKey: string,
  draft: string,
): NonNullable<PaneSessionHandoff["send"]> {
  return async (state, pane) => {
    const composer = getChatComposerState(pane.presentationId);
    const editRevision = composer.editRevision;
    await Promise.resolve();
    const presentationOwner = pane.headerOutcomeOwner;
    const connectionIsCurrent = captureChatConnectionOwner(state);
    const sessions = state.sessions;
    const attachments = state.chatAttachments;
    const mentions = state.chatMentions;
    const goalMode = state.chatGoalDraftMode;
    const replyTarget = state.chatReplyTarget;
    const isCurrent = () =>
      pane.state === state &&
      state.sessionKey === sessionKey &&
      pane.isConnected &&
      pane.active &&
      pane.ownsHeaderOutcome(presentationOwner) &&
      composer.editRevision === editRevision &&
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
        await pane.state?.handleSendChat();
      }
    } catch (error: unknown) {
      if (isCurrent()) {
        setChatError(state, formatUiError(error));
      }
    }
  };
}
