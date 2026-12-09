import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { formatChatHistoryLoadError } from "./chat-history-retry.ts";
import { ChatPaneSession } from "./chat-pane-session.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";
import type { ReplyMessageStatus } from "./components/chat-reply-preview.ts";

registerChatMessageMetadataEnglish();

export abstract class ChatPaneReplyNavigation extends ChatPaneSession {
  routeMessageId?: string = undefined;
  revealedMessage: { sessionId: string; keys: ReadonlySet<string> } | undefined = undefined;
  private replyNavigationRead: AbortController | null = null;
  replyNavigationSessionKey: string | null = null;
  replyNavigationId: string | null = null;
  protected replyMessageRevision = 0;
  private replyMessageSource: unknown[] | undefined;
  private readonly replyMessages = new Map<
    string,
    { message?: unknown; status?: "missing" | "oversized" }
  >();

  private synchronizeReplyMessages(): void {
    const messages = this.state?.chatMessages;
    if (this.replyMessageSource !== messages) {
      this.replyMessageSource = messages;
      const previous = new Map(this.replyMessages);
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
      // History arrays can change without changing any reply preview. Invalidate
      // mounted rows only when the final lookup facts change, including removals.
      if (
        previous.size !== this.replyMessages.size ||
        [...this.replyMessages].some(([id, current]) => {
          const held = previous.get(id);
          return !held || held.message !== current.message || held.status !== current.status;
        })
      ) {
        this.replyMessageRevision += 1;
      }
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
      revealedMessageKeys:
        this.revealedMessage?.sessionId === this.state?.currentSessionId
          ? this.revealedMessage?.keys
          : undefined,
      read: this.readReplyMessage,
      status: this.replyMessageStatus,
      open: this.openReplyMessage,
    };
  }

  protected retireReplyMessages(clearRevealedMessage = true): void {
    // Clearing quoted bodies must invalidate cached previews before the next projection.
    if (this.replyMessages.size) {
      this.replyMessageRevision += 1;
    }
    this.replyMessages.clear();
    this.replyMessageSource = undefined;
    if (clearRevealedMessage) {
      this.revealedMessage = undefined;
    }
  }

  protected resetReplyNavigation(): void {
    this.replyNavigationRead?.abort();
    this.replyNavigationRead = null;
    this.replyNavigationSessionKey = null;
    this.replyNavigationId = null;
  }

  revealHistoryRetry(): void {
    this.transcript.scrollToOffset(0);
  }

  readonly openReplyMessage = async (messageId: string, route?: URL): Promise<void> => {
    const state = this.state;
    if (!state || parseCatalogSessionKey(state.sessionKey)) {
      return;
    }
    const currentSessionId = state.currentSessionId;
    if (!route && this.active && this.presented && currentSessionId && this.routeFace) {
      const destination = new URL(window.location.href);
      destination.searchParams.set("message", messageId);
      destination.searchParams.set("transcript", currentSessionId);
      destination.hash = "";
      this.context.replace(this.routeFace, destination);
      return;
    }
    const sessionKey = state.sessionKey;
    const sessionId = state.currentSessionId?.trim() ?? "";
    const ownsConnection = captureChatConnectionOwner(state);
    const agentId = resolveChatAgentId(state);
    this.resetReplyNavigation();
    const read = new AbortController();
    this.replyNavigationRead = read;
    const signal = AbortSignal.any([read.signal, this.transcriptReadAbortController.signal]);
    const isCurrent = () =>
      !signal.aborted &&
      this.replyNavigationRead === read &&
      this.state === state &&
      ownsConnection() &&
      resolveChatAgentId(state) === agentId &&
      areUiSessionKeysEquivalent(state.sessionKey, sessionKey) &&
      (!sessionId || state.currentSessionId === sessionId) &&
      (!route ||
        (this.active &&
          this.presented &&
          this.routeMessageId === messageId &&
          window.location.href === route.href));
    this.replyNavigationSessionKey = sessionKey;
    this.replyNavigationId = messageId;
    try {
      // Share the module download; pane retirement still releases this navigation's wait.
      const { revealOriginalMessage } = await racePromiseWithAbortSignal(
        () => retryControlUiImport(() => import("./reveal-original-message.ts"), signal),
        signal,
      );
      // A lazy module wait may span a new passage in the same entry. Exact URL
      // equality below still rejects another route, session, or navigation owner.
      if (route && window.location.hash.startsWith("#hit=")) {
        route.hash = window.location.hash;
      }
      if (isCurrent()) {
        await revealOriginalMessage(this, state, messageId, route, isCurrent, signal);
      }
    } catch (error) {
      if (isCurrent()) {
        state.lastError = formatChatHistoryLoadError(error);
      }
    } finally {
      if (this.replyNavigationRead === read) {
        this.resetReplyNavigation();
      }
    }
  };
}
