import { bootComposerElement, takeBootComposer } from "../../app/boot-composer.ts";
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
    "ownsRouteComposer" | "state" | "presentationId" | "awaitDomCommit" | "context"
  >,
): void {
  const state = pane.state;
  if (!pane.ownsRouteComposer || !state || !bootComposerElement()) {
    return;
  }
  const { context } = pane;
  const account = context.offlineSessionDefaults ? "cached" : context.bootDraftAccount;
  if (account === "pending") {
    return;
  }
  const composer = getChatComposerState(pane.presentationId);
  const existing = state.chatMessage.trim() ? state.chatMessage : "";
  const { sessionKey } = state;
  const revision = context.gateway.connectionRevision;
  const current = () =>
    pane.ownsRouteComposer &&
    pane.state === state &&
    state.sessionKey === sessionKey &&
    context.gateway.connectionRevision === revision;
  const boot = takeBootComposer(
    account === "cached" && !existing
      ? (field) => {
          if (!current() || state.chatMessage !== field.value) {
            return false;
          }
          const queued = composer.presentation.queuedSubmit;
          if (!queued?.account || queued.draft !== field.value) {
            field.removeAttribute("data-submit-queued");
          }
          queueComposerSubmit(composer, null);
          return true;
        }
      : undefined,
  );
  if (!boot || account === "changed") {
    return;
  }
  const saved = existing === boot.previous ? "" : existing;
  const draft = saved && boot.text !== saved ? `${saved}\n${boot.text}` : boot.text;
  if (boot.text || (existing && existing === boot.previous)) {
    state.handleChatDraftChange(draft, saved ? (state.chatMentions ?? []) : []);
    if (boot.submit && !saved && (account === "matched" || account === "cached")) {
      queueComposerSubmit(composer, {
        draft,
        account: () => (current() ? context.bootDraftAccount : "changed"),
      });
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
