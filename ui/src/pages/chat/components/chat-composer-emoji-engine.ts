import type { StoreSetter } from "solid-js";
import { handleComposerMenuKeydown } from "../../../components/composer-menu.ts";
import type { Overlay } from "../../../components/overlay-lifecycle.ts";
import { createTextareaTokenAnchor } from "../../../components/textarea-token-anchor.ts";
import {
  composerInputHasFocus,
  focusComposerInput,
  readComposerEditor,
  selectComposerInput,
} from "../../../lib/composer-input.ts";
import { paneDomId } from "./chat-composer-dom.ts";
import type { ComposerSuggestionTarget, EmojiMenuState } from "./chat-composer-emoji-state.ts";
import {
  createSessionReferences,
  findSessionTarget,
  sessionPickEnd,
  type SessionReferenceSource,
} from "./chat-composer-session-references.ts";

function sameToken(a: ComposerSuggestionTarget | null, b: ComposerSuggestionTarget | null) {
  return a?.start === b?.start && a?.query === b?.query && a?.session === b?.session;
}

export function createComposerEmojiEngine(
  state: EmojiMenuState,
  setState: StoreSetter<EmojiMenuState>,
  emoji: typeof import("../../../lib/chat/emoji.ts"),
  sessionSource: () => SessionReferenceSource | undefined,
) {
  const resolver = new emoji.EmojiTargetResolver();
  const sessions = createSessionReferences(sessionSource, (items) => {
    setState((draft) => {
      const chosen = draft.index && draft.items[draft.index]?.id;
      draft.items = items;
      draft.index = chosen
        ? Math.max(
            0,
            items.findIndex((item) => item.id === chosen),
          )
        : 0;
    });
  });
  let inserting = false;
  let acceptedEnter = false;
  let popup: Overlay | null = null;
  let unsubscribePopup: (() => void) | undefined;
  let textarea: HTMLTextAreaElement | null = null;
  const anchor = createTextareaTokenAnchor(() => dismiss(textarea));

  function find(value: string, caret: number): ComposerSuggestionTarget | null {
    return resolver.find(value, caret) ?? findSessionTarget(value, caret);
  }

  function suggest(target: ComposerSuggestionTarget) {
    if (target.session) {
      return sessions.suggest(target.query);
    }
    sessions.reset();
    return emoji.suggestEmoji(target.query).map((name) => {
      const replacement = emoji.emojiForShortcode(name) ?? "";
      return { id: name, name: `:${name}:`, icon: replacement, replacement };
    });
  }

  function updatePresentation(target: HTMLTextAreaElement, start: number | null) {
    textarea = target;
    if (popup && start !== null) {
      anchor.updateNative(popup, target, start);
    } else {
      anchor.close();
    }
  }

  function popupRef(overlay?: Overlay) {
    unsubscribePopup?.();
    popup = overlay ?? null;
    unsubscribePopup = popup?.subscribe((open) => {
      if (!open && state.items.length) {
        dismiss(textarea);
      }
    });
    if (!popup) {
      anchor.close();
    }
  }

  function reset(draft: EmojiMenuState) {
    acceptedEnter = false;
    draft.items.length = 0;
    draft.target = null;
    draft.index = 0;
    draft.dismissed = null;
    resolver.reset();
    sessions.reset();
    anchor.close();
    textarea = null;
  }

  function close() {
    setState(reset);
  }

  function dismissDraft(draft: EmojiMenuState, target: HTMLTextAreaElement | null) {
    const token = draft.target?.session ? { ...draft.target } : undefined;
    reset(draft);
    draft.dismissed = target ? { value: target.value, caret: target.selectionStart, token } : null;
  }

  function dismiss(target: HTMLTextAreaElement | null) {
    setState((draft) => dismissDraft(draft, target));
  }

  function update(target: HTMLTextAreaElement, enabled = true) {
    setState((draft) => {
      if (
        draft.dismissed?.caret === target.selectionStart &&
        draft.dismissed.value === target.value
      ) {
        return;
      }
      const eligible =
        enabled &&
        target.isConnected &&
        composerInputHasFocus(target) &&
        !target.disabled &&
        !target.readOnly &&
        target.selectionStart === target.selectionEnd;
      const next = eligible ? find(target.value, target.selectionStart) : null;
      const dismissed = draft.dismissed?.token;
      if (
        draft.dismissed &&
        dismissed &&
        next?.session &&
        next.start === dismissed.start &&
        (next.query.startsWith(dismissed.query) || dismissed.query.startsWith(next.query))
      ) {
        if (next.query) {
          draft.dismissed.token = next;
        }
        return;
      }
      if (dismissed && target.value[dismissed.start] !== "#") {
        draft.dismissed = null;
      }
      if (sameToken(next, draft.target) && next?.end === draft.target?.end) {
        if (next) {
          updatePresentation(target, next.start);
        }
        return;
      }
      draft.dismissed = null;
      draft.target = next;
      if (next) {
        draft.items = suggest(next);
      } else {
        draft.items = [];
        sessions.reset();
      }
      draft.index = 0;
      updatePresentation(target, next?.start ?? null);
    });
  }

  function insert(
    target: HTMLTextAreaElement,
    token: ComposerSuggestionTarget,
    replacement: string,
  ) {
    if (target.disabled || target.readOnly || inserting) {
      return false;
    }
    if (
      target.maxLength >= 0 &&
      target.value.length - (token.end - token.start) + replacement.length > target.maxLength
    ) {
      return false;
    }
    focusComposerInput(target, { preventScroll: true });
    const start = target.selectionStart;
    const end = target.selectionEnd;
    inserting = true;
    close();
    selectComposerInput(target, token.start, token.end);
    const editor = readComposerEditor(target);
    if (editor) {
      editor.replace(replacement, token.start, token.end);
      inserting = false;
      return true;
    }
    let inserted = false;
    try {
      inserted = target.ownerDocument.execCommand?.("insertText", false, replacement) ?? false;
    } finally {
      inserting = false;
    }
    if (!inserted) {
      selectComposerInput(target, start, end);
    }
    return inserted;
  }

  function complete(event: InputEvent, enabled = true): boolean {
    const target = event.target;
    if (
      !enabled ||
      inserting ||
      event.isComposing ||
      event.inputType !== "insertText" ||
      event.data !== ":" ||
      !(target instanceof HTMLTextAreaElement) ||
      target.selectionStart !== target.selectionEnd ||
      !event.cancelable
    ) {
      return false;
    }
    const caret = target.selectionStart;
    const token = resolver.find(target.value, caret);
    const replacement = token && emoji.emojiForShortcode(token.query);
    if (!token || !replacement || !insert(target, { ...token, end: caret }, replacement)) {
      return false;
    }
    event.preventDefault();
    return true;
  }

  function selection(target: HTMLTextAreaElement, draft: EmojiMenuState, index = draft.index) {
    const token = find(target.value, target.selectionStart);
    const item = draft.items[index];
    if (!token || !item?.replacement || !sameToken(token, draft.target)) {
      return null;
    }
    const end = token.session
      ? sessionPickEnd(target.value, token.end, token.query, item.name)
      : token.end;
    return { token: { ...token, end }, replacement: item.replacement };
  }

  function select(target: HTMLTextAreaElement, index: number) {
    const chosen: { value: ReturnType<typeof selection> } = { value: null };
    setState((draft) => {
      chosen.value = selection(target, draft, index);
    });
    if (chosen.value) {
      insert(target, chosen.value.token, chosen.value.replacement);
    }
  }

  function handleKeydown(event: KeyboardEvent, paneId: string) {
    if (event.key === "Enter") {
      if (!event.repeat) {
        acceptedEnter = false;
      } else if (acceptedEnter) {
        event.preventDefault();
        return true;
      }
    }
    const target = event.target;
    if (
      !(target instanceof HTMLTextAreaElement) ||
      target.disabled ||
      target.readOnly ||
      target.selectionStart !== target.selectionEnd ||
      event.shiftKey ||
      event.altKey ||
      (state.target?.session && event.key === "Enter" && (event.ctrlKey || event.metaKey)) ||
      event.isComposing ||
      event.keyCode === 229
    ) {
      return false;
    }
    let handled = false;
    const chosen: { value: ReturnType<typeof selection> } = { value: null };
    setState((draft) => {
      if (!draft.items.length) {
        if (event.key === "Escape" && sessions.isPending()) {
          event.preventDefault();
          dismissDraft(draft, target);
          handled = true;
        }
        return;
      }
      handled = handleComposerMenuKeydown(event, {
        count: draft.items.length,
        index: draft.index,
        consumeEmpty: false,
        close: () => dismissDraft(draft, target),
        move: (index) => {
          draft.index = index;
          return paneDomId(paneId, `emoji-option-${index}`);
        },
        select: () => {
          chosen.value = selection(target, draft);
        },
      });
    });
    if (chosen.value) {
      insert(target, chosen.value.token, chosen.value.replacement);
    }
    if (handled) {
      acceptedEnter = event.key === "Enter";
    }
    return handled;
  }

  return {
    close,
    dismiss,
    update,
    complete,
    handleKeydown,
    handleKeyup(event: KeyboardEvent) {
      if (event.key === "Enter") {
        acceptedEnter = false;
      }
    },
    popupRef,
    dispose() {
      textarea = null;
      sessions.reset();
      popupRef();
    },
    updatePresentation,
    select,
  };
}
