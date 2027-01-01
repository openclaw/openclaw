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
  pane: Pick<
    ChatPaneRuntime,
    "ownsRouteComposer" | "state" | "context" | "presentationId" | "awaitDomCommit"
  >,
): void {
  const state = pane.state;
  const { selfUser, phase, client } = pane.context.gateway.snapshot;
  const boot =
    pane.ownsRouteComposer &&
    state &&
    phase === "connected" &&
    client?.recoveryScopeReady &&
    selfUser !== undefined
      ? takeBootComposer(
          selfUser?.id ?? null,
          pane.context.gateway.connection.gatewayUrl,
          client.recoveryScope,
        )
      : null;
  if (!state || !boot) {
    return;
  }
  const composer = getChatComposerState(pane.presentationId);
  const saved = state.chatMessage.trim() ? state.chatMessage : "";
  const draft = saved && boot.text !== saved ? `${saved}\n${boot.text}` : boot.text;
  if (boot.text) {
    state.handleChatDraftChange(draft, saved ? (state.chatMentions ?? []) : []);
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
