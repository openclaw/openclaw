import { takeBootComposer } from "../../app/boot-composer.ts";
import {
  composerInputHasFocus,
  focusComposerInput,
  readComposerEditor,
  selectComposerInput,
} from "../../lib/composer-input.ts";
import type { ChatPaneRuntime } from "./chat-pane-render.ts";
import { getChatComposerState, queueComposerSubmit } from "./components/chat-composer-state.ts";

export function adoptBootComposer(
  pane: Pick<ChatPaneRuntime, "ownsRouteComposer" | "state" | "presentationId" | "awaitDomCommit">,
): void {
  const state = pane.state;
  const boot = pane.ownsRouteComposer && state ? takeBootComposer() : null;
  if (!state || !boot) {
    return;
  }
  const composer = getChatComposerState(pane.presentationId);
  const saved = state.chatMessage.trim() ? state.chatMessage : "";
  const continuesSaved = Boolean(saved) && boot.restoredText.startsWith(saved);
  const draft = saved && !continuesSaved ? `${saved}\n${boot.text}` : boot.text;
  if (boot.text) {
    const mentions = continuesSaved ? undefined : saved ? (state.chatMentions ?? []) : [];
    state.handleChatDraftChange(draft, mentions);
    if (boot.submit && !saved) {
      queueComposerSubmit(composer, draft);
    }
  }
  if (!boot.focused) {
    return;
  }
  const textarea = composer.composerTextarea;
  if (!textarea?.isConnected) {
    composer.restoreComposerFocus = true;
    return;
  }
  focusComposerInput(textarea, { preventScroll: true });
  const offset = draft.length - boot.text.length;
  const [start, end, direction] = boot.selection;
  void pane.awaitDomCommit().then(() => {
    if (textarea.value === draft && composerInputHasFocus(textarea)) {
      selectComposerInput(textarea, start + offset, end + offset, direction);
      if (!saved) {
        const scroll = readComposerEditor(textarea)?.scrollElement ?? textarea;
        [scroll.scrollLeft, scroll.scrollTop] = boot.scroll;
      }
    }
  });
}
