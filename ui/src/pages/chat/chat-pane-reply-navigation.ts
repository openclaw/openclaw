import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import {
  SESSION_MESSAGE_PARAM,
  SESSION_TRANSCRIPT_PARAM,
} from "../../lib/sessions/route-navigation.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { ChatPaneSession } from "./chat-pane-session.ts";
import { persistedMessageEntryId } from "./chat-thread-items.ts";
import type { ReplyMessageStatus } from "./components/chat-reply-preview.ts";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";

registerChatMessageMetadataEnglish();

export abstract class ChatPaneReplyNavigation extends ChatPaneSession {
  routeMessageId?: string = undefined;
  private activeReplyNavigation: symbol | null = null;
  replyNavigationSessionKey: string | null = null;
  replyNavigationId: string | null = null;
  protected replyMessageRevision = 0;
  private replyMessageSource: unknown[] | undefined;
  private readonly replyMessages = new Map<
    string,
    { message?: unknown; status?: "missing" | "oversized" }
  >();

  protected abstract loadOlderMessages(): Promise<boolean>;

  private synchronizeReplyMessages(): void {
    const messages = this.state?.chatMessages;
    if (this.replyMessageSource !== messages) {
      this.replyMessageSource = messages;
      this.replyMessages.clear();
      for (const message of messages ?? []) {
        const target = normalizeMessage(message).replyTarget;
        const meta = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
        const result = asOptionalRecord(meta?.replyToMessage);
        if (target?.kind !== "id" || !result) {
          continue;
        }
        this.replyMessages.set(
          target.id,
          result.ok && result.message
            ? { message: result.message }
            : { status: result.unavailableReason === "oversized" ? "oversized" : "missing" },
        );
      }
      this.replyMessageRevision += 1;
    }
  }

  private currentReplyMessage(messageId: string) {
    this.synchronizeReplyMessages();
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
      read: this.readReplyMessage,
      status: this.replyMessageStatus,
      open: this.openReplyMessage,
    };
  }

  protected retireReplyMessages(): void {
    this.replyMessages.clear();
    this.replyMessageSource = undefined;
  }

  protected resetReplyNavigation(): void {
    this.activeReplyNavigation = null;
    this.replyNavigationSessionKey = null;
    this.replyNavigationId = null;
  }

  async openRouteMessage(messageId: string): Promise<void> {
    const source = new URL(window.location.href);
    const ownsRoute = () =>
      this.routeMessageId === messageId &&
      this.active &&
      this.presented &&
      window.location.href === source.href;
    if (source.searchParams.get(SESSION_MESSAGE_PARAM) !== messageId || !ownsRoute()) {
      return;
    }
    const search = getTranscriptState(this.presentationId).search;
    if (search.snapshot.open) {
      search.close();
    }
    const transcriptId = source.searchParams.get(SESSION_TRANSCRIPT_PARAM);
    if (this.state && transcriptId && transcriptId !== this.state.currentSessionId) {
      this.state.lastError = t("chat.messages.originalUnavailable");
    } else {
      await this.openReplyMessage(messageId, ownsRoute);
    }
    if (ownsRoute()) {
      // A second activation of the same link is a new reader action.
      source.searchParams.delete(SESSION_TRANSCRIPT_PARAM);
      source.searchParams.delete(SESSION_MESSAGE_PARAM);
      this.context.replace("chat", source);
    }
  }

  protected readonly openReplyMessage = async (
    messageId: string,
    ownsRoute?: () => boolean,
  ): Promise<void> => {
    const state = this.state;
    if (!state || parseCatalogSessionKey(state.sessionKey)) {
      return;
    }
    const sessionKey = state.sessionKey;
    const sessionId = state.currentSessionId?.trim() ?? "";
    const navigation = Symbol("reply-navigation");
    const isCurrent = () =>
      this.activeReplyNavigation === navigation &&
      (!ownsRoute || ownsRoute()) &&
      this.state === state &&
      areUiSessionKeysEquivalent(state.sessionKey, sessionKey) &&
      (!sessionId || state.currentSessionId === sessionId);
    this.activeReplyNavigation = navigation;
    this.replyNavigationSessionKey = sessionKey;
    this.replyNavigationId = messageId;
    try {
      while (
        !state.chatMessages.some((message) => persistedMessageEntryId(message) === messageId)
      ) {
        if (!isCurrent()) {
          return;
        }
        if (!state.chatHistoryPagination.hasMore) {
          state.lastError = t("chat.messages.originalUnavailable");
          return;
        }
        const loaded = await this.loadOlderMessages();
        if (!isCurrent()) {
          return;
        }
        if (!loaded) {
          // A route can start at the tail, far from the failed older-page control.
          if ((ownsRoute || !state.chatHistoryPagination.hasMore) && !state.lastError) {
            state.lastError = t("chat.messages.originalUnavailable");
          }
          return;
        }
      }
      if (!isCurrent()) {
        return;
      }
      await this.awaitDomCommit();
      if (isCurrent()) {
        this.transcript.revealMessage(messageId);
      }
    } finally {
      if (this.activeReplyNavigation === navigation) {
        this.resetReplyNavigation();
      }
    }
  };
}
