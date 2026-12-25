import { escapeChatMarkdownText } from "@openclaw/normalization-core/markdown-escape";
import { Portal, render } from "@solidjs/web";
import { sessionParticipationBlocked } from "../../../app/operator-access.ts";
import { selectedRenderedMathParts } from "../../../components/markdown-math-element.ts";
import { t } from "../../../i18n/index.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import type { ChatSelectionSource } from "../../../lib/chat/chat-types.ts";
import { formatUiError, UserFacingError } from "../../../lib/format-error.ts";
import {
  KEYBOARD_SHORTCUT_COMBOS,
  matchesShortcutCombo,
} from "../../../lib/keyboard-shortcut-contract.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { readSessionMethodScopeAccess } from "../../../lib/session-method-access.ts";
import { showToast } from "../../../lib/toast.ts";
import { ownedChatPaneSessionKey } from "../chat-page-navigation.ts";
import { chatQuoteContent } from "./chat-comment-anchor.ts";
import {
  CHAT_BUBBLE_SELECTOR,
  type ChatSelectionPopupActions,
  registerChatSelectionPopup,
  removeChatSelectionPopup,
} from "./chat-selection-popup.tsx";

registerChatMessageMetadataEnglish();

function homeQuoteAction(actions: ChatSelectionPopupActions, source: HTMLElement) {
  const context = actions.applicationContext;
  const target = context?.assistantDock?.resolveHomePageSelection?.(source);
  if (!context || !target) {
    return undefined;
  }
  const { session, sourceKey, sessionKey, agentId } = target;
  const key = ownedChatPaneSessionKey(context, sessionKey, agentId);
  const homePane = () =>
    target.pane(key) ?? (key !== sessionKey ? target.pane(sessionKey) : undefined);
  const access = readSessionMethodScopeAccess(context.gateway.snapshot.hello?.auth, {
    method: "chat.send",
    sessionScope: true,
    session,
  });
  if (
    homePane() ||
    session?.archived ||
    session?.providerReview ||
    (session && sessionParticipationBlocked(session)) ||
    session?.sendDisabledReason ||
    (!access.allowed && (session || access.cause !== "session-not-owned"))
  ) {
    return undefined;
  }
  return (selection: ChatSelectionSource) => {
    const { client } = context.gateway.snapshot;
    target.open((ready) => {
      void ready
        .then(async () => {
          await context.routeOutlet?.settlePresentation();
          const pane = homePane();
          await pane?.updateComplete;
          await pane?.composerRestored;
          if (
            pane?.composerElement?.disabled !== false ||
            context.gateway.snapshot.client !== client ||
            homePane() !== pane ||
            !pane.stageSelectionComment?.({ ...selection, sessionKey: sourceKey, comment: "" })
          ) {
            throw new UserFacingError(t("chat.messages.homeQuoteFailed"));
          }
        })
        .catch((error: unknown) => showToast({ severity: "error", message: formatUiError(error) }));
    });
  };
}

export function showChatSelectionToolbar(
  threadRoot: HTMLElement,
  selection: Selection,
  actions: ChatSelectionPopupActions,
) {
  const range = selection.getRangeAt(0);
  const container = range.commonAncestorContainer;
  const selectionElement = container instanceof Element ? container : container.parentElement;
  const bubble = selectionElement?.closest<HTMLElement>(CHAT_BUBBLE_SELECTOR);
  if (!bubble || !threadRoot.contains(bubble)) {
    return;
  }
  // Only Add to chat places a pin in this transcript. Other destinations accept a quote.
  const content = chatQuoteContent(bubble);
  if (!content.contains(container)) {
    return;
  }
  const canPin = Boolean(bubble.dataset.messageId || bubble.dataset.entryId);
  const addToHome = actions.onAddToHomeAgent ?? homeQuoteAction(actions, threadRoot);
  const currentRange = (text = selection.toString()) => {
    if (selection.rangeCount !== 1 || !text.trim()) {
      return null;
    }
    const current = selection.getRangeAt(0);
    return content.contains(current.commonAncestorContainer) ? current : null;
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
    prefix.selectNodeContents(content);
    prefix.setEnd(current.startContainer, current.startOffset);
    const start = prefix.toString().length;
    const parts = selectedRenderedMathParts(selection);
    const source = {
      text: parts?.join("") ?? text,
      ...(parts && {
        quoteText: parts
          .map((part, index) => (index % 2 ? part : escapeChatMarkdownText(part)))
          .join(""),
      }),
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
          {canPin && actions.onAddToChat ? (
            <button
              type="button"
              aria-label={t("chat.messages.addToChat")}
              onClick={() => activate(actions.onAddToChat)}
            >
              {t("chat.messages.addToChat")}
            </button>
          ) : undefined}
          {addToHome ? (
            <button type="button" onClick={() => activate(addToHome)}>
              {t("chat.messages.addToHomeAgent")}
            </button>
          ) : undefined}
          {actions.onAskSideChat ? (
            <button type="button" onClick={() => activate(actions.onAskSideChat)}>
              {t("chat.messages.askInSideChat")}
            </button>
          ) : undefined}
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
