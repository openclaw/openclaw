import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { ChatPaneSession } from "./chat-pane-session.ts";
import type { ReplyMessageStatus } from "./components/chat-reply-preview.ts";

registerChatMessageMetadataEnglish();

export abstract class ChatPaneReplyNavigation extends ChatPaneSession {
  routeMessageId?: string = undefined;
  routeQuickChatRunId?: string = undefined;
  private quickChatReplyRead:
    | { runId: string; current: () => boolean; abort: AbortController }
    | undefined;
  revealedMessage: { sessionId: string; keys: ReadonlySet<string> } | undefined = undefined;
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
    this.quickChatReplyRead?.abort.abort();
    this.quickChatReplyRead = undefined;
    this.replyMessages.clear();
    this.replyMessageSource = undefined;
    this.revealedMessage = undefined;
  }

  protected resetReplyNavigation(): void {
    this.activeReplyNavigation = null;
    this.replyNavigationSessionKey = null;
    this.replyNavigationId = null;
  }

  protected async openQuickChatReply(runId: string): Promise<void> {
    const state = this.state;
    if (!state?.connected || !state.client || !state.currentSessionId) {
      return;
    }
    if (this.quickChatReplyRead?.runId === runId && this.quickChatReplyRead.current()) {
      return;
    }
    this.quickChatReplyRead?.abort.abort();
    const { client, sessionKey, currentSessionId, assistantAgentId } = state;
    const ownsConnection = captureChatConnectionOwner(state);
    const read = {
      runId,
      abort: new AbortController(),
      current: (): boolean =>
        this.quickChatReplyRead === read &&
        this.state === state &&
        ownsConnection() &&
        state.sessionKey === sessionKey &&
        state.currentSessionId === currentSessionId &&
        state.assistantAgentId === assistantAgentId,
    };
    this.quickChatReplyRead = read;
    const previousDetail = state.sidebarContent;
    const ownsDetail = () => read.current() && state.sidebarContent === previousDetail;
    try {
      while (read.current()) {
        const result = asOptionalRecord(
          await client.request<unknown>(
            "agent.wait",
            {
              runId,
              timeoutMs: 10_000,
            },
            { signal: read.abort.signal },
          ),
        );
        if (!ownsDetail()) {
          return;
        }
        if (result?.runId !== runId) {
          throw new Error("The Gateway returned a different run.");
        }
        if (result.status === "timeout" || result.status === "pending") {
          if (result.status === "pending") {
            await new Promise((resolve) => window.setTimeout(resolve, 1_000));
          }
          continue;
        }
        const replies = Array.isArray(result.payloads) ? result.payloads : [];
        const detached = replies.flatMap((raw) => {
          const reply = asOptionalRecord(raw);
          const question = asOptionalRecord(reply?.btw)?.question;
          return typeof question === "string" && typeof reply?.text === "string"
            ? [`> ${question.replaceAll("\n", "\n> ")}\n\n${reply.text}`]
            : [];
        });
        if (detached.length > 0) {
          state.handleOpenSidebar({ kind: "markdown", content: detached.join("\n\n") });
        } else if (result.status === "error") {
          throw new Error(formatUiError(result.error));
        }
        return;
      }
    } catch (error) {
      if (ownsDetail()) {
        state.handleOpenSidebar({ kind: "unavailable", message: formatUiError(error) });
      }
    }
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
        this.loadOlderMessages(),
      );
    } finally {
      if (this.activeReplyNavigation === navigation) {
        this.resetReplyNavigation();
      }
    }
  };
}
