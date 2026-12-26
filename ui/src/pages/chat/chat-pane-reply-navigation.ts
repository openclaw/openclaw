import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { ChatPaneSession } from "./chat-pane-session.ts";
import type { ReplyMessageStatus } from "./components/chat-reply-preview.ts";

registerChatMessageMetadataEnglish();

export abstract class ChatPaneReplyNavigation extends ChatPaneSession {
  routeMessageId?: string = undefined;
  revealedMessage: { sessionId: string; keys: ReadonlySet<string> } | undefined = undefined;
  private activeReplyNavigation: symbol | null = null;
  replyNavigationSessionKey: string | null = null;
  replyNavigationId: string | null = null;
  protected replyMessageRevision = 0;
  private replyMessageSource: unknown[] | undefined;
  private replyMessages?: Map<string, { message?: unknown; status?: "missing" | "oversized" }>;

  protected abstract loadOlderMessagesForNavigation(): Promise<boolean>;

  private synchronizeReplyMessages(): void {
    const messages = this.state?.chatMessages;
    if (this.replyMessageSource !== messages) {
      this.replyMessageSource = messages;
      this.replyMessages = undefined;
      this.replyMessageRevision += 1;
    }
  }

  private currentReplyMessage(messageId: string) {
    this.synchronizeReplyMessages();
    if (!this.replyMessages) {
      this.replyMessages = new Map();
      for (const message of this.replyMessageSource ?? []) {
        const meta = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
        const result = asOptionalRecord(meta?.replyToMessage);
        if (!result) {
          continue;
        }
        const target = normalizeMessage(message).replyTarget;
        if (target?.kind !== "id") {
          continue;
        }
        this.replyMessages.set(
          target.id,
          result.ok && result.message
            ? { message: result.message }
            : { status: result.unavailableReason === "oversized" ? "oversized" : "missing" },
        );
      }
    }
    return this.replyMessages.get(messageId);
  }

  protected readonly readReplyMessage = (messageId: string): unknown =>
    this.currentReplyMessage(messageId)?.message;

  protected readonly replyMessageStatus = (messageId: string): ReplyMessageStatus | undefined => {
    const cached = this.currentReplyMessage(messageId);
    return cached?.message ? undefined : (cached?.status ?? "pending");
  };

  protected currentReplyNavigationId(sessionKey: string): string | null {
    return this.replyNavigationSessionKey &&
      areUiSessionKeysEquivalent(this.replyNavigationSessionKey, sessionKey)
      ? this.replyNavigationId
      : null;
  }

  protected currentReplyMessageAccess(sessionKey: string) {
    this.synchronizeReplyMessages();
    return {
      revision: this.replyMessageRevision,
      navigationId: this.currentReplyNavigationId(sessionKey),
      revealedMessageKeys:
        this.revealedMessage?.sessionId === this.state?.currentSessionId
          ? this.revealedMessage?.keys
          : undefined,
      read: this.readReplyMessage,
      status: this.replyMessageStatus,
      open: this.openReplyMessage,
    };
  }

  protected retireReplyMessages(): void {
    this.replyMessages = undefined;
    this.replyMessageSource = undefined;
    this.revealedMessage = undefined;
  }

  protected resetReplyNavigation(): void {
    this.activeReplyNavigation = null;
    this.replyNavigationSessionKey = null;
    this.replyNavigationId = null;
  }

  revealHistoryRetry(): void {
    this.transcript.scrollToOffset(0, ({ scrollTop }) => {
      this.transcriptScrollTop = scrollTop;
    });
  }

  readonly openReplyMessage = async (messageId: string, route?: URL): Promise<void> => {
    const state = this.state;
    if (!state || parseCatalogSessionKey(state.sessionKey)) {
      return;
    }
    const { sessionKey, currentSessionId } = state;
    if (!route && this.active && this.presented && currentSessionId && this.routeFace) {
      const destination = new URL(window.location.href);
      destination.searchParams.set("message", messageId);
      destination.searchParams.set("transcript", currentSessionId);
      destination.hash = "";
      this.context.replace(this.routeFace, destination);
      return;
    }
    const navigation = Symbol("message-navigation");
    this.activeReplyNavigation = navigation;
    this.replyNavigationSessionKey = sessionKey;
    this.replyNavigationId = messageId;
    const current = () =>
      this.activeReplyNavigation === navigation &&
      this.state === state &&
      areUiSessionKeysEquivalent(state.sessionKey, sessionKey) &&
      state.currentSessionId === currentSessionId;
    try {
      const { revealOriginalMessage } = await retryControlUiImport(
        () => import("./reveal-original-message.ts"),
      );
      await revealOriginalMessage(this, state, messageId, route, current, () =>
        this.loadOlderMessagesForNavigation(),
      );
    } finally {
      if (this.activeReplyNavigation === navigation) {
        this.resetReplyNavigation();
      }
    }
  };
}
