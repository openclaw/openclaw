import { Portal, render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { t } from "../../../i18n/index.ts";
import type { ChatSelectionSource } from "../../../lib/chat/chat-types.ts";
import {
  clearCompositionEnd,
  isComposingKeyboardEvent,
  recordCompositionEnd,
} from "../../../lib/ime.ts";
import {
  KEYBOARD_SHORTCUT_COMBOS,
  matchesShortcutCombo,
} from "../../../lib/keyboard-shortcut-contract.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { resolveChatCommentAnchor } from "./chat-comment-anchor.ts";
import {
  mountChatSelectionPopup,
  positionChatSelectionPopup,
} from "./chat-selection-popup-view.tsx";
import { isChatSelectionPopupElement, removeChatSelectionPopup } from "./chat-selection-popup.tsx";

export function showChatAnnotationEditor(options: {
  paneId: string;
  anchorRect: DOMRect;
  anchorElement?: HTMLElement;
  selectionAnchor?: { selection: ChatSelectionSource; bubbles?: Iterable<HTMLElement> };
  comment: string;
  expanded?: boolean;
  sideChat?: boolean;
  readSignal?: AbortSignal;
  onSave: (comment: string) => boolean | void | Promise<boolean>;
  onDelete?: () => void;
  onCancel?: () => void;
}) {
  if (options.readSignal?.aborted) {
    return undefined;
  }
  removeChatSelectionPopup();
  const [sending, setSending] = createSignal(false);
  const actionLabel = () =>
    !options.sideChat
      ? t("chat.messages.saveAnnotation")
      : sending()
        ? t("chat.runControls.sendMessage")
        : t("chat.rail.show");
  let popup!: HTMLDivElement;
  let input!: HTMLTextAreaElement;
  let confirm!: HTMLButtonElement;
  let remove!: HTMLButtonElement;
  let cancelButton!: HTMLButtonElement;
  let saveButton!: HTMLButtonElement;
  const cancel = () => {
    removeChatSelectionPopup();
    options.onCancel?.();
  };
  const save = async () => {
    if (saveButton.disabled) {
      return;
    }
    if (options.readSignal?.aborted) {
      removeChatSelectionPopup();
      return;
    }
    const result = options.onSave(input.value);
    if (result instanceof Promise) {
      saveButton.disabled = true;
      input.readOnly = true;
      try {
        if (!(await result) || signal.aborted) {
          return;
        }
      } finally {
        saveButton.disabled = false;
        input.readOnly = false;
      }
    }
    if (result !== false) {
      removeChatSelectionPopup();
    }
  };
  const position = () =>
    positionChatSelectionPopup(
      popup,
      options.anchorElement?.getClientRects()[0] ?? options.anchorRect,
    );
  const resizeInput = () => {
    const scrollTop = input.scrollTop;
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
    input.scrollTop = scrollTop;
    position();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.target === input &&
      !isComposingKeyboardEvent(event) &&
      (matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.sendMessage, event) ||
        matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.modifiedEnter, event))
    ) {
      event.preventDefault();
      void save();
    }
    if (event.key === "Tab") {
      const focusable = [input, confirm, remove, cancelButton, saveButton].filter(
        (element) => element.getClientRects().length > 0,
      );
      const first = focusable[0];
      const last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
  };
  const dispose = render(
    () => (
      <Portal mount={document.body}>
        <div
          ref={(element) => {
            popup = element;
          }}
          class={[
            "chat-annotation-editor",
            { "chat-annotation-editor--expanded": options.expanded },
          ]}
          role="dialog"
          aria-label={t("chat.messages.annotationEditor")}
          onKeyDown={onKeyDown}
        >
          <textarea
            ref={(element) => {
              input = element;
            }}
            defaultValue={options.comment}
            rows={1}
            placeholder={t("chat.messages.annotationComment")}
            aria-label={t("chat.messages.annotationComment")}
            onInput={() => {
              if (options.sideChat) {
                setSending(Boolean(input.value.trim()));
              }
              resizeInput();
            }}
            onCompositionEnd={recordCompositionEnd}
            onKeyUp={clearCompositionEnd}
            onBlur={clearCompositionEnd}
          />
          <button
            ref={(element) => {
              confirm = element;
            }}
            type="button"
            class="btn primary chat-annotation-editor__confirm"
            aria-label={actionLabel()}
            title={options.sideChat ? actionLabel() : undefined}
            onClick={() => void save()}
          >
            <Icon name={sending() ? "arrowUp" : "cornerDownLeft"} />
          </button>
          <div class="chat-annotation-editor__controls">
            <button
              ref={(element) => {
                remove = element;
              }}
              type="button"
              class="oc-icon-button chat-annotation-editor__delete"
              aria-label={t("chat.messages.deleteAnnotation")}
              title={t("chat.messages.deleteAnnotation")}
              onClick={() => {
                removeChatSelectionPopup();
                if (!options.readSignal?.aborted) {
                  (options.onDelete ?? options.onCancel)?.();
                }
              }}
            >
              <Icon name="trash" />
            </button>
            <button
              ref={(element) => {
                cancelButton = element;
              }}
              type="button"
              class="btn"
              aria-label={t("common.cancel")}
              onClick={cancel}
            >
              {t("common.cancel")}
            </button>
            <button
              ref={(element) => {
                saveButton = element;
              }}
              type="button"
              class="btn primary"
              aria-label={t("common.save")}
              onClick={() => void save()}
            >
              {t("common.save")}
            </button>
          </div>
        </div>
      </Portal>
    ),
    document.createElement("div"),
  );
  const originalComment = options.comment;
  const signal = mountChatSelectionPopup(
    popup,
    resizeInput,
    options.paneId,
    dispose,
    options.onCancel,
    () => input.value === originalComment,
  );
  if (options.anchorElement) {
    const observer = new MutationObserver(position);
    observer.observe(options.anchorElement, { attributes: true });
    listen(signal, "abort", () => observer.disconnect(), { once: true });
  }
  const anchor = options.selectionAnchor;
  const sourceRange = anchor?.bubbles
    ? resolveChatCommentAnchor(anchor.bubbles, anchor.selection)?.range
    : undefined;
  if (sourceRange && typeof Highlight !== "undefined") {
    CSS.highlights.set("openclaw-comment", new Highlight(sourceRange));
    listen(signal, "abort", () => CSS.highlights.delete("openclaw-comment"), {
      once: true,
    });
  }
  const abort = () => removeChatSelectionPopup();
  if (options.readSignal) {
    const stopRead = listen(options.readSignal, "abort", abort, { once: true });
    listen(signal, "abort", stopRead, { once: true });
  }
  input.focus({ preventScroll: true });
  input.setSelectionRange(input.value.length, input.value.length);
  return isChatSelectionPopupElement(popup);
}
