import { Portal, render } from "@solidjs/web";
import { formatFencedCodeBlock } from "../../../../../src/shared/markdown-code.ts";
import { selectedRenderedMathParts } from "../../../components/markdown-math-element.ts";
import { t } from "../../../i18n/index.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { escapeChatSelectionText } from "../../../lib/chat/chat-selection-quote.ts";
import type { ChatSelectionSource } from "../../../lib/chat/chat-types.ts";
import {
  KEYBOARD_SHORTCUT_COMBOS,
  matchesShortcutCombo,
} from "../../../lib/keyboard-shortcut-contract.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import {
  type ChatSelectionPopupActions,
  registerChatSelectionPopup,
  removeChatSelectionPopup,
} from "./chat-selection-popup.tsx";

registerChatMessageMetadataEnglish();

export function showChatSelectionToolbar(
  threadRoot: HTMLElement,
  selection: Selection,
  actions: ChatSelectionPopupActions,
) {
  const range = selection.getRangeAt(0);
  const container = range.commonAncestorContainer;
  const selectionElement = container instanceof Element ? container : container.parentElement;
  const bubble = selectionElement?.closest<HTMLElement>(".chat-bubble");
  // A cross-message range has no single source message.
  if (!bubble || !threadRoot.contains(bubble)) {
    return;
  }
  const currentRange = (text = selection.toString()) => {
    if (selection.rangeCount !== 1 || !text.trim()) {
      return null;
    }
    const current = selection.getRangeAt(0);
    return bubble.contains(current.commonAncestorContainer) ? current : null;
  };
  const anchor = range.getBoundingClientRect();
  let popup!: HTMLDivElement;
  const activate = (action?: (source: ChatSelectionSource, anchor: DOMRect) => void) => {
    const text = selection.toString();
    const current = currentRange(text);
    removeChatSelectionPopup();
    if (!current) {
      return;
    }
    const prefix = current.cloneRange();
    prefix.selectNodeContents(bubble);
    prefix.setEnd(current.startContainer, current.startOffset);
    const start = prefix.toString().length;
    const parts = selectedRenderedMathParts(selection);
    const ancestor = current.commonAncestorContainer;
    const element = ancestor instanceof Element ? ancestor : ancestor.parentElement;
    const quoteText = element?.closest("pre")
      ? formatFencedCodeBlock(text)
      : parts?.map((part, index) => (index % 2 ? part : escapeChatSelectionText(part))).join("");
    const source = {
      text: parts?.join("") ?? text,
      ...(quoteText !== undefined && { quoteText }),
      start,
      end: start + current.toString().length,
      ...(bubble.dataset.messageId ? { messageId: bubble.dataset.messageId } : {}),
      ...(bubble.dataset.entryId ? { entryId: bubble.dataset.entryId } : {}),
    };
    const rect = current.getBoundingClientRect();
    selection.removeAllRanges();
    action?.(source, rect);
  };
  const dispose = render(
    () => (
      <Portal mount={document.body}>
        <div
          ref={(element) => {
            popup = element;
          }}
          class="chat-selection-popup"
          role="toolbar"
          aria-label={t("chat.messages.selectionActions")}
          onPointerDown={(pointerEvent) => pointerEvent.preventDefault()}
        >
          {actions.onAddToChat ? (
            <button
              type="button"
              aria-label={t("chat.messages.addToChat")}
              onClick={() => activate(actions.onAddToChat)}
            >
              {t("chat.messages.addToChat")}
            </button>
          ) : undefined}
          {actions.onAddToHomeAgent ? (
            <button type="button" onClick={() => activate(actions.onAddToHomeAgent)}>
              {t("chat.messages.addToHomeAgent")}
            </button>
          ) : (
            <button type="button" onClick={() => activate(actions.onAskSideChat)}>
              {t("chat.messages.askInSideChat")}
            </button>
          )}
          <button
            type="button"
            aria-label={t("chat.messages.askInNewSession")}
            onClick={() => activate((source) => actions.onAskNewSession(source))}
          >
            {t("chat.messages.newSessionOption")}
          </button>
        </div>
      </Portal>
    ),
    document.createElement("div"),
  );
  const signal = mountChatSelectionPopup(
    popup,
    () => positionChatSelectionPopup(popup, anchor),
    actions.paneId,
    dispose,
  );
  listen(
    document,
    "selectionchange",
    () => {
      if (!currentRange()) {
        removeChatSelectionPopup();
      }
    },
    { signal },
  );
}

export function positionChatSelectionPopup(popup: HTMLElement, anchor: DOMRect) {
  const viewport = window.visualViewport;
  const minLeft = (viewport?.offsetLeft ?? 0) + 8;
  const minTop = (viewport?.offsetTop ?? 0) + 8;
  const right = minLeft + (viewport?.width ?? window.innerWidth) - 16;
  const bottom = minTop + (viewport?.height ?? window.innerHeight) - 16;
  popup.style.maxWidth = `${right - minLeft}px`;
  popup.style.maxHeight = `${bottom - minTop}px`;
  const bounds = popup.getBoundingClientRect();
  const left = anchor.left + anchor.width / 2 - bounds.width / 2;
  const above = anchor.top - bounds.height - 8;
  const below = anchor.bottom + 8;
  const growDown =
    popup.classList.contains("chat-annotation-editor") && below + bounds.height <= bottom;
  const top = growDown || above < minTop ? below : above;
  popup.style.left = `${Math.max(minLeft, Math.min(left, right - bounds.width))}px`;
  popup.style.top = `${Math.max(minTop, Math.min(top, bottom - bounds.height))}px`;
}

export function mountChatSelectionPopup(
  popup: HTMLDivElement,
  layout: () => void,
  paneId: string,
  dispose: () => void,
  onEscape?: () => void,
  // A layout-driven transcript scroll must not dismiss in-progress input. The
  // annotation editor supplies its own policy; the selection toolbar keeps the
  // default scroll dismissal.
  shouldDismissOnScroll: () => boolean = () => true,
) {
  const signal = registerChatSelectionPopup(popup, paneId, dispose);
  layout();
  listen(
    document,
    "pointerdown",
    (event) => {
      if (!(event.target instanceof Node) || !popup.contains(event.target)) {
        removeChatSelectionPopup();
      }
    },
    { capture: true, signal },
  );
  listen(
    document,
    "keydown",
    (event) => {
      if (matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.escape, event)) {
        event.preventDefault();
        event.stopPropagation();
        removeChatSelectionPopup();
        onEscape?.();
      }
    },
    { signal },
  );
  listen(
    document,
    "scroll",
    (event) => {
      if (!(event.target instanceof Node) || !popup.contains(event.target)) {
        if (shouldDismissOnScroll()) {
          removeChatSelectionPopup();
        }
      }
    },
    { capture: true, passive: true, signal },
  );
  listen(window, "resize", layout, { signal });
  if (window.visualViewport) {
    listen(window.visualViewport, "resize", layout, { signal });
  }
  return signal;
}
