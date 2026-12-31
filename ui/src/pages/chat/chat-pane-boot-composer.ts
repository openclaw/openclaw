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
  const account = context.bootDraftAccount;
  const composer = getChatComposerState(pane.presentationId);
  const pending = account === "pending";
  const preview = composer.presentation.bootDraft;
  const textarea = composer.composerTextarea;
  const releasePreview = () => {
    if (context.bootDraftAccount !== "matched") {
      composer.composerComposing = false;
    }
    composer.updatePresentation((view) => {
      view.bootDraft = undefined;
    });
  };
  const boot = takeBootComposer(
    state.sessionKey,
    pending || account === "held" || account === "waiting",
    pending && !composer.editRevision ? { textarea, release: releasePreview } : undefined,
  );
  if (!boot || account === "changed" || (composer.editRevision && !preview)) {
    return;
  }
  const text = preview?.value ?? boot.text;
  const saved = !pending && state.chatMessage.trim() ? state.chatMessage : "";
  const draft = saved && text !== saved ? `${saved}\n${text}` : text;
  if (pending) {
    composer.updatePresentation((view) => {
      view.bootDraft = { key: state.sessionKey, value: text };
    });
  } else if (text) {
    state.handleChatDraftChange(draft, saved ? (state.chatMentions ?? []) : []);
    if (boot.submit && !composer.editRevision && !saved && account === "matched") {
      const { sessionKey } = state;
      const { connectionRevision } = context.gateway;
      const { hello } = context.gateway.snapshot;
      queueComposerSubmit(
        composer,
        draft,
        () =>
          pane.ownsRouteComposer &&
          pane.state === state &&
          state.sessionKey === sessionKey &&
          context.gateway.connectionRevision === connectionRevision &&
          context.gateway.snapshot.hello === hello &&
          context.bootDraftAccount === "matched",
      );
    }
  }
  if (preview || !boot.focused) {
    return;
  }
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
