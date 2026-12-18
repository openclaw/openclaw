import { parseDateStringTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  SessionCatalogTranscriptItem,
  SessionCatalogRouteMethods,
  SessionsCatalogReadResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { projectCatalogItemForDisplay } from "../../../../src/chat/session-catalog-display.js";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { t } from "../../i18n/index.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { downloadBlobFile } from "../../lib/download.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  lookupCatalogSession,
  parseCatalogSessionKey,
  type CatalogSessionKey,
} from "../../lib/sessions/catalog-key.ts";
import { readCatalogRoute } from "../../lib/sessions/catalog-read-method.ts";
import { releaseChatAttachmentPayloads } from "./attachment-payload-store.ts";
import { projectChatFields } from "./chat-field-projection.ts";
import { ChatPaneSharing } from "./chat-pane-sharing.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";
import { scheduleChatScroll } from "./scroll.ts";

registerChatSessionEnglish();

export function catalogMessageId(message: unknown): string | null {
  const messageId = asOptionalRecord(message)?.messageId;
  return typeof messageId === "string" && messageId ? messageId : null;
}

function isOutboundSessionShare(key: CatalogSessionKey): boolean {
  return key.catalogId === "openclaw" && key.hostId.startsWith("gateway:");
}

export abstract class ChatPaneCatalog extends ChatPaneSharing {
  protected readonly catalogAccess = projectChatFields<{
    route?: {
      catalogId: string;
      hello: ApplicationGatewaySnapshot["hello"];
      generation: number;
      methods: SessionCatalogRouteMethods;
    };
  }>({ route: undefined });

  private catalogRead:
    | { controller: AbortController; older: boolean; refresh: boolean }
    | undefined;
  private catalogReadPending = false;
  private catalogReadRefreshPending = false;

  private clearCatalogAttachments(): void {
    const preview = this.history.catalogPreviewImage;
    this.history.catalogAttachments = undefined;
    this.history.catalogPreviewImage = undefined;
    const state = this.state;
    if (preview && state?.imageLightbox?.src === `data:image/png;base64,${preview.data}`) {
      state.handleCloseImage();
    }
  }

  protected retireCatalogRead(resume = false): void {
    const read = this.catalogRead;
    if (!read) {
      if (!resume) {
        this.catalogReadPending = false;
      }
      return;
    }
    this.catalogRead = undefined;
    this.catalogReadPending = resume && !read.older;
    this.catalogReadRefreshPending = this.catalogReadPending && read.refresh;
    if (!read.older) {
      this.history.catalogLoading = false;
      if (this.state) {
        this.state.chatLoading = false;
      }
    }
    read.controller.abort();
  }

  protected resumeCatalogRead(): void {
    const key = parseCatalogSessionKey(this.state?.sessionKey);
    if (key && this.catalogReadPending) {
      void this.loadCatalogSession(key, false, false, this.catalogReadRefreshPending);
    }
  }

  protected handleCatalogGatewayEvent(event: string): void {
    if (event === "sessions.catalog.routes.changed") {
      const key = parseCatalogSessionKey(this.state?.sessionKey);
      if (key) {
        this.retireCatalogRead();
        this.catalogAccess.route = undefined;
        this.history.catalogMessages = [];
        this.clearCatalogAttachments();
        this.history.catalogHost = null;
        this.history.catalogSession = null;
        this.history.catalogCursor = undefined;
        this.catalogReadPending = true;
        this.catalogReadRefreshPending = false;
        if (this.secondarySessionReadsReady()) {
          this.resumeCatalogRead();
        }
      }
      return;
    }
    if (
      event !== "terminal.exit" ||
      this.history.catalogSession?.canContinue !== false ||
      this.catalogReadPending
    ) {
      return;
    }
    const key = parseCatalogSessionKey(this.state?.sessionKey);
    if (key) {
      void this.loadCatalogSession(key, false, !this.history.catalogLoading);
    }
  }
  protected openCatalogSession(key: CatalogSessionKey, state: ChatPageHost) {
    this.catalogLoadGeneration += 1;
    this.catalogRequestedSessionKey = this.sessionKey;
    this.history.catalogMessages = [];
    this.clearCatalogAttachments();
    this.history.catalogCursor = undefined;
    this.history.catalogSession = null;
    this.history.catalogHost = null;
    this.catalogAccess.route = undefined;
    releaseChatAttachmentPayloads(state.chatAttachments);
    this.chatState.attachmentInputProps(state).onAttachmentsChange([]);
    state.chatLoading = true;
    void this.loadCatalogSession(key, false);
  }

  protected catalogItemMessage(item: SessionCatalogTranscriptItem): Record<string, unknown> | null {
    const timestamp = parseDateStringTimestampMs(item.timestamp);
    const message = projectCatalogItemForDisplay(item);
    if (!message) {
      return null;
    }
    return {
      ...message,
      ...(timestamp == null ? {} : { timestamp }),
      ...(item.type === "userMessage"
        ? {
            senderLabel: item.sender?.label ?? t("sessionsView.user"),
            ...(item.sender
              ? {
                  __openclaw: {
                    ...asOptionalRecord(message["__openclaw"]),
                    senderIdentity: item.sender.identity,
                    senderId: item.sender.identity.id,
                    senderName: item.sender.label,
                    senderProfileAvatarUrl: item.sender.avatarUrl,
                  },
                }
              : {}),
          }
        : {}),
    };
  }

  protected prependUniqueCatalogMessages(messages: unknown[]): unknown[] {
    const seenIds = new Set(this.history.catalogMessages.map(catalogMessageId).filter(Boolean));
    const uniqueMessages = messages.filter((message) => {
      const messageId = catalogMessageId(message);
      if (!messageId || !seenIds.has(messageId)) {
        if (messageId) {
          seenIds.add(messageId);
        }
        return true;
      }
      return false;
    });
    return [...uniqueMessages, ...this.history.catalogMessages];
  }

  async pollCatalogSession(): Promise<boolean> {
    const key = parseCatalogSessionKey(this.state?.sessionKey);
    if (
      !key ||
      !this.secondarySessionReadsReady() ||
      this.catalogRead ||
      !isOutboundSessionShare(key)
    ) {
      return false;
    }
    return this.loadCatalogSession(key, false, false, true);
  }

  protected async downloadCatalogAttachment(
    file: NonNullable<SessionsCatalogReadResult["attachments"]>[number],
  ) {
    const scope = this.captureConnectionScope();
    const sessionKey = this.sessionKey;
    const key = parseCatalogSessionKey(sessionKey);
    const route = this.catalogAccess.route;
    if (
      !scope ||
      !key ||
      !route?.methods.read ||
      !this.history.catalogAttachments?.includes(file)
    ) {
      return;
    }
    const relation = this.catalogProfileRelation;
    const agentId = resolveChatAgentId(scope.state);
    // A pending download belongs to this reader and thread, including across reconnects.
    const isCurrent = () =>
      this.isConnectionScopeCurrent(scope) &&
      scope.context.gateway.snapshot.hello === route.hello &&
      this.catalogAccess.route === route &&
      this.sessionKey === sessionKey &&
      resolveChatAgentId(scope.state) === agentId &&
      JSON.stringify(this.catalogProfileRelation) === JSON.stringify(relation) &&
      this.history.catalogAttachments?.some((item) => item.digest === file.digest);
    try {
      const page = await scope.client.request<SessionsCatalogReadResult>(route.methods.read, {
        agentId,
        catalogId: key.catalogId,
        hostId: key.hostId,
        threadId: key.threadId,
        ...(relation ? { profileRelation: relation } : {}),
        ...(this.history.catalogSession?.sourceHomeId
          ? { sourceHomeId: this.history.catalogSession.sourceHomeId }
          : {}),
        limit: 1,
        downloadAttachmentDigest: file.digest,
      });
      if (!isCurrent()) {
        return;
      }
      const payload = page.downloadedAttachment;
      if (
        payload?.digest !== file.digest ||
        payload.data.length !== Math.ceil(file.sizeBytes / 3) * 4
      ) {
        throw new Error(t("chat.sessionRoute.catalogShareUnavailable"));
      }
      const bytes = Uint8Array.from(atob(payload.data), (char) => char.charCodeAt(0));
      if (bytes.byteLength !== file.sizeBytes) {
        throw new Error(t("chat.sessionRoute.catalogShareUnavailable"));
      }
      downloadBlobFile(file.name, new Blob([bytes], { type: file.mimeType }));
    } catch (error) {
      if (isCurrent()) {
        scope.state.lastError = formatUiError(error);
      }
    }
  }

  protected async loadCatalogSession(
    key: CatalogSessionKey,
    older: boolean,
    metadataOnly = false,
    refresh = false,
  ): Promise<boolean> {
    const scope = this.captureConnectionScope();
    if (!scope) {
      return false;
    }
    const { state, client } = scope;
    const snapshot = scope.context.gateway.snapshot;
    if (
      older &&
      (!this.history.catalogCursor || (isOutboundSessionShare(key) && !this.history.catalogSession))
    ) {
      return false;
    }
    this.retireCatalogRead();
    const read = { controller: new AbortController(), older, refresh };
    this.catalogRead = read;
    this.catalogReadPending = false;
    const agentId = resolveChatAgentId(state);
    const profileRelation = this.catalogProfileRelation;
    const relationKey = JSON.stringify(profileRelation);
    const requestedSessionKey = this.sessionKey;
    const isCurrent = () =>
      !read.controller.signal.aborted &&
      this.catalogRead === read &&
      JSON.stringify(this.catalogProfileRelation) === relationKey &&
      this.isConnectionScopeCurrent(scope) &&
      scope.context.gateway.snapshot.hello === snapshot.hello &&
      this.sessionKey === requestedSessionKey &&
      resolveChatAgentId(state) === agentId;
    if (!older && !metadataOnly && !refresh) {
      this.history.catalogLoading = true;
      this.history.catalogCursor = undefined;
      this.olderCursorsSeen.clear();
      this.historyReaderIntent = false;
      this.transcriptScrollTop = null;
    }
    try {
      const previous = this.catalogAccess.route;
      const route =
        previous?.catalogId === key.catalogId &&
        previous.hello === snapshot.hello &&
        previous.generation === scope.generation
          ? previous
          : await readCatalogRoute(
              client,
              snapshot,
              { catalogId: key.catalogId },
              read.controller.signal,
            );
      if (!isCurrent()) {
        return false;
      }
      if (route && route !== previous) {
        this.catalogAccess.route = {
          catalogId: key.catalogId,
          hello: snapshot.hello,
          generation: scope.generation,
          methods: route.methods,
        };
      }
      if (!route?.methods.list || !route.methods.read) {
        this.catalogAccess.route = undefined;
        this.history.catalogSession = null;
        this.history.catalogMessages = [];
        this.clearCatalogAttachments();
        state.lastError = t("chat.sessionRoute.catalogShareUnavailable");
        return false;
      }
      if (!older) {
        const lookup = await lookupCatalogSession({
          agentId,
          client,
          key,
          profileRelation,
          isCurrent,
          signal: read.controller.signal,
          listMethod: route.methods.list,
        });
        if (!lookup || !isCurrent()) {
          return false;
        }
        this.history.catalogHost = lookup.host;
        this.history.catalogSession = lookup.session;
        if (
          isOutboundSessionShare(key) &&
          (!lookup.session || !lookup.host?.connected || lookup.host.error)
        ) {
          this.history.catalogSession = null;
          this.clearCatalogAttachments();
          state.lastError = t("chat.sessionRoute.catalogShareUnavailable");
          return false;
        }
        if (lookup.session?.previewImageDigest !== this.history.catalogPreviewImage?.digest) {
          this.clearCatalogAttachments();
        }
        if (metadataOnly) {
          return true;
        }
      }
      const requestedOlderCursor = older ? this.history.catalogCursor : undefined;
      const wantImage =
        !older &&
        Boolean(this.history.catalogSession?.previewImageDigest) &&
        !this.history.catalogPreviewImage;
      const page = await client.request<SessionsCatalogReadResult>(
        route.methods.read,
        {
          agentId,
          catalogId: key.catalogId,
          hostId: key.hostId,
          threadId: key.threadId,
          ...(profileRelation ? { profileRelation } : {}),
          ...(this.history.catalogSession?.sourceHomeId
            ? { sourceHomeId: this.history.catalogSession.sourceHomeId }
            : {}),
          ...(wantImage ? { includePreviewImage: true } : {}),
          limit: 50,
          ...(older && this.history.catalogCursor ? { cursor: this.history.catalogCursor } : {}),
        },
        { signal: read.controller.signal },
      );
      if (!isCurrent()) {
        return false;
      }
      // Providers can return file metadata with an explicit preview read, then omit it on refresh.
      if (
        !older &&
        (wantImage ||
          page.attachments !== undefined ||
          !this.history.catalogSession?.previewImageDigest)
      ) {
        this.history.catalogAttachments = page.attachments;
      }
      if (wantImage) {
        this.history.catalogPreviewImage = page.previewImage;
      }
      if (requestedOlderCursor) {
        this.olderCursorsSeen.add(requestedOlderCursor);
      }
      const messages = page.items
        .toReversed()
        .map((item) => this.catalogItemMessage(item))
        .filter((message) => message !== null);
      const firstId = refresh && messages.length > 0 ? catalogMessageId(messages[0]) : undefined;
      const overlap = firstId
        ? this.history.catalogMessages.findIndex((message) => catalogMessageId(message) === firstId)
        : -1;
      const retainedTail = this.history.catalogMessages.slice(overlap);
      const retainedHistory =
        refresh &&
        overlap >= 0 &&
        messages.length >= retainedTail.length &&
        retainedTail.every((message, index) => {
          const id = catalogMessageId(message);
          return id !== null && id === catalogMessageId(messages[index]);
        });
      const nextMessages = older
        ? this.prependUniqueCatalogMessages(messages)
        : retainedHistory
          ? [...this.history.catalogMessages.slice(0, overlap), ...messages]
          : messages;
      const addedMessages = nextMessages.length > this.history.catalogMessages.length;
      const olderExhausted =
        older &&
        (!page.nextCursor ||
          page.nextCursor === requestedOlderCursor ||
          this.olderCursorsSeen.has(page.nextCursor));
      this.history.catalogMessages = nextMessages;
      if (!retainedHistory) {
        this.history.catalogCursor = olderExhausted ? undefined : page.nextCursor;
        if (refresh) {
          this.olderCursorsSeen.clear();
        }
      }
      if (older) {
        this.history.olderError = null;
      } else {
        state.lastError = null;
      }
      scheduleChatScroll(state, !older && !refresh);
      return !older || addedMessages || !olderExhausted;
    } catch (error) {
      if (isCurrent()) {
        if (older) {
          this.history.olderError = { message: formatUiError(error) };
        } else {
          this.clearCatalogAttachments();
          state.lastError = formatUiError(error);
        }
      }
      return false;
    } finally {
      if (isCurrent() && !older) {
        this.history.catalogLoading = false;
        state.chatLoading = false;
      }
      if (this.catalogRead === read) {
        this.catalogRead = undefined;
      }
    }
  }
}
