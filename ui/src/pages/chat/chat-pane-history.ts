import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import {
  COMMAND_PALETTE_TARGET_EVENT,
  type CommandPaletteTargetDetail,
} from "../../components/command-palette-contract.ts";
import { t } from "../../i18n/index.ts";
import {
  nativeHistoryMessageSourceIdentity,
  oldestNativeHistoryMessage,
} from "../../lib/chat/history-message-identity.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import {
  scopedAgentParamsForSession,
  visibleSessionMatches,
} from "../../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  parseAgentSessionKey,
} from "../../lib/sessions/session-key.ts";
import { replaceChatAttachmentsFromEditor } from "./attachment-payload-store.ts";
import {
  hasAutomationActivity,
  loadAutomationProjection,
} from "./chat-automation-projection-loader.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { rewindChatHistory, switchChatHistoryBranch } from "./chat-history-actions.ts";
import { hasVisibleOlderHistoryPage } from "./chat-history-page-visibility.ts";
import {
  fetchStagedOlderHistoryPage,
  chatHistoryOlderSelector,
  isStagedOlderHistoryPageCurrent,
  loadOlderChatHistoryPage,
  type StagedOlderHistoryPage,
} from "./chat-history-request.ts";
import { formatChatHistoryLoadError, isRetryableChatReadError } from "./chat-history-retry.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import {
  chatHistoryRequests,
  getChatHistoryLoadState,
  retireChatHistoryRead,
} from "./chat-history-state.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { loadChatHistory, resumePendingChatHistoryLoad } from "./chat-history.ts";
import {
  CHAT_HISTORY_PREFETCH_EDGE_PX,
  CHAT_HISTORY_INTENT_IDLE_MS,
  preparePaneSessionHandoff,
} from "./chat-pane-shared.ts";
import { ChatPaneSnapshotHydration } from "./chat-pane-snapshot-hydration.ts";
import { TranscriptHistoryInput } from "./chat-scroll-input.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { refreshPageChat } from "./chat-state-refresh.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";
import {
  captureChatSessionScrollPosition,
  readTranscriptViewport,
} from "./components/chat-transcript-scroll-events.ts";
import { persistChatComposerState } from "./composer-draft-storage.ts";
import { saveChatSessionScrollPosition } from "./scroll.ts";
import { resetToolStream } from "./tool-stream-state.ts";

export abstract class ChatPaneHistory extends ChatPaneSnapshotHydration {
  private quietRun?: {
    runId: string;
    historyVersion: number;
    streamLength: number;
    startup: ChatState["chatRunStartup"];
    readAfter: number;
  };
  private activeOlderLoad: Promise<boolean> | null = null;
  private activeOlderRead: AbortController | null = null;
  private historyViewportFillAttempted = false;
  private readonly historyInput = new TranscriptHistoryInput();
  // Staged prefetch: after a consumed older page, the next page is fetched in
  // the background and parked here, so the following boundary crossing
  // prepends without a visible round trip. One slot per pane; the claim is
  // validated at consume time. Catalog sessions stay reactive: their opaque
  // cursor loads apply directly to pane state and cannot be parked.
  // Viewport resets replace the owner; ordinary loads keep an in-flight prefetch joinable.
  private stagedOlder: {
    controller: AbortController;
    page: StagedOlderHistoryPage | null;
    load: Promise<void> | null;
  } = { controller: new AbortController(), page: null, load: null };

  private retireOlderMessagesReads(interrupted = false): void {
    this.olderLoadGeneration += 1;
    this.activeOlderLoad = null;
    this.activeOlderRead?.abort();
    this.activeOlderRead = null;
    this.stagedOlder.controller.abort();
    this.stagedOlder = { controller: new AbortController(), page: null, load: null };
    if (this.history.loadingOlder) {
      if (interrupted) {
        this.history.olderError = {
          message: t("chat.thread.earlierInterrupted"),
          retryMessage: true,
        };
      }
      // A cancelled viewport fill remains eligible after reveal. Do not reset
      // scroll anchors, consumed cursors, or the reader's navigation intent.
      this.historyViewportFillAttempted = false;
      this.history.loadingOlder = false;
    }
  }

  protected retireTranscriptReads(resume = false): void {
    if (this.state) {
      retireChatHistoryRead(this.state, resume);
    }
    this.retireCatalogRead(resume);
    this.retireOlderMessagesReads();
  }

  protected resumeTranscriptReads(): void {
    this.resumeCatalogRead();
    const state = this.state;
    const load = state && getChatHistoryLoadState(state);
    if (
      state &&
      load?.phase === "failed" &&
      load.retryable &&
      chatHistoryRequests(state).subscriptionError
    ) {
      // An approval upgrade can fail while its weaker base subscription remains.
      void syncSelectedSessionMessageSubscription(state, { force: true });
    }
    const resumed = state && resumePendingChatHistoryLoad(state);
    if (state && resumed) {
      this.deferSessionHydrationUntilTranscript(
        state.sessionKey,
        resumed.then(() => getChatHistoryLoadState(state).phase === "committed"),
      );
    }
    if (
      load?.phase === "committed" &&
      this.routeMessageId &&
      !this.history.olderError &&
      document.visibilityState !== "hidden"
    ) {
      // Visibility interruptions keep the route; real errors still require manual Retry.
      void this.openReplyMessage(this.routeMessageId, new URL(window.location.href));
    }
  }

  async checkQuietRunHistory(): Promise<void> {
    const state = this.state;
    if (
      !state?.chatRunId ||
      !this.secondarySessionReadsReady() ||
      parseCatalogSessionKey(state.sessionKey)
    ) {
      this.quietRun = undefined;
      return;
    }
    const load = getChatHistoryLoadState(state);
    if (load.phase !== "committed" && !(load.phase === "failed" && load.retryable)) {
      this.quietRun = undefined;
      return;
    }
    const { chatRunId: runId, chatRunStartup: startup } = state;
    const { historyVersion } = chatHistoryRequests(state);
    const streamLength = state.chatStream?.length ?? 0;
    const previous = this.quietRun;
    const now = performance.now();
    if (
      previous?.runId !== runId ||
      previous.historyVersion !== historyVersion ||
      previous.streamLength !== streamLength ||
      previous.startup !== startup
    ) {
      this.quietRun = { runId, historyVersion, streamLength, startup, readAfter: now + 30_000 };
      return;
    }
    if (now < previous.readAfter || !state.client) {
      return;
    }
    const { sessionKey, client } = state;
    const agentId = resolveChatAgentId(state);
    const ownsConnection = captureChatConnectionOwner(state);
    previous.readAfter = Infinity;
    const result = await this.context.sessions
      .describe(
        { key: sessionKey, agentId },
        { client, refresh: true, timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
      )
      .catch(() => undefined);
    if (this.quietRun !== previous) {
      return;
    }
    previous.readAfter = performance.now() + 30_000;
    if (
      result?.session?.activeRunIds?.includes(runId) ||
      this.state !== state ||
      !ownsConnection() ||
      state.sessionKey !== sessionKey ||
      resolveChatAgentId(state) !== agentId ||
      state.chatRunId !== runId ||
      state.chatRunStartup !== startup ||
      (state.chatStream?.length ?? 0) !== streamLength ||
      getChatHistoryLoadState(state) !== load ||
      !this.secondarySessionReadsReady()
    ) {
      return;
    }
    void loadChatHistory(state, { deferBranches: true });
  }

  protected readonly refreshHistory = (options?: { replaceSession?: boolean }) => {
    const state = this.state;
    if (!state) {
      return undefined;
    }
    const catalogKey = parseCatalogSessionKey(state.sessionKey);
    if (catalogKey) {
      void this.loadCatalogSession(catalogKey, false);
      return undefined;
    }
    if (options?.replaceSession || !state.chatRunId) {
      resetToolStream(state, { preserveStreamSegments: state.chatRunId !== null });
    }
    this.reconcileWaitingApprovalSnapshot();
    if (chatHistoryRequests(state).subscriptionError) {
      void syncSelectedSessionMessageSubscription(state, { force: true });
    }
    const historyLoad = getChatHistoryLoadState(state);
    const startup = historyLoad.phase === "failed" && historyLoad.startup;
    const historyRead = loadChatHistory(state, { startup, supersedeInFlight: true });
    void refreshPageChat(state, {
      historyLoad: historyRead,
      awaitHistory: true,
      scheduleScroll: false,
      startup,
    });
    return historyRead;
  };

  protected hasOlderMessages(): boolean {
    const state = this.state;
    if (!state) {
      return false;
    }
    if (parseCatalogSessionKey(state.sessionKey)) {
      return Boolean(this.history.catalogCursor && !this.history.catalogLoading);
    }
    return chatHistoryOlderSelector(state) !== null && !state.chatLoading;
  }

  protected resetOlderMessagesViewport(): void {
    this.retireOlderMessagesReads();
    this.historyViewportFillAttempted = false;
    this.resetReplyNavigation();
    this.historyReaderIntent = false;
    this.historyAutoLoadBlocked = false;
    this.history.olderError = null;
    this.historyInput.reset();
    if (this.historyIntentTimer !== null) {
      window.clearTimeout(this.historyIntentTimer);
      this.historyIntentTimer = null;
    }
    this.transcriptScrollTop = null;
    this.olderCursorsSeen.clear();
  }

  protected reconcileHistoryAfterRender(): void {
    this.evaluateHistoryEdge();
    if (this.conversationPresented) {
      // A query can precede the first history page, a reconnect, or a pane reveal.
      void getTranscriptState(this.presentationId).search.resumeEarlierHistory?.();
    }
  }

  /**
   * The one older-history trigger. Every transcript offset publication and pane commit runs it,
   * whichever writer moved the offset (native input, reader-anchor correction, virtual-core), so
   * a reader who reached the edge loads history regardless of which write landed last.
   */
  protected evaluateHistoryEdge(): void {
    const catalogSession = Boolean(this.state && parseCatalogSessionKey(this.state.sessionKey));
    const historyLoading = catalogSession ? this.history.catalogLoading : this.state?.chatLoading;
    if (historyLoading) {
      this.historyReaderIntent = false;
      if (this.history.loadingOlder || this.stagedOlder.load || this.stagedOlder.page) {
        this.retireOlderMessagesReads(true);
      }
    }
    const root = this.transcript.scrollElement;
    if (
      !root ||
      !this.presented ||
      !this.visuallyPresented ||
      document.visibilityState === "hidden" ||
      !this.state?.connected ||
      !this.hasOlderMessages() ||
      !this.transcript.isPositionSettled ||
      this.history.loadingOlder ||
      this.historyAutoLoadBlocked
    ) {
      return;
    }
    this.transcriptScrollTop ??= root.scrollTop;
    const readerIntent = this.historyReaderIntent;
    if (readerIntent) {
      // Fire well before the wall: a page fetch takes long enough that a short
      // margin guarantees the reader hits the top before the prepend lands.
      if (root.scrollTop > CHAT_HISTORY_PREFETCH_EDGE_PX) {
        return;
      }
    } else {
      // One page may fill a short boot window; further paging and the
      // prefetch margin belong to reader intent, even if it stays short.
      if (
        this.historyViewportFillAttempted ||
        // The scroll owner's observed offset also covers restored/programmatic positions.
        // A native clamp back to zero re-enters the ordinary viewport-fill path.
        (this.transcript.observedScrollTop ?? 0) >= 1 ||
        (!catalogSession &&
          chatHistoryRequests(this.state).compactOpeningSessionKey === this.state.sessionKey &&
          this.transcript.hasMessageRows) ||
        root.clientHeight <= 0 ||
        root.scrollHeight > root.clientHeight
      ) {
        return;
      }
      this.historyViewportFillAttempted = true;
    }
    this.historyReaderIntent = false;
    void this.loadOlderMessages(readerIntent);
  }

  /**
   * Reader direction is the only history intent: one upward gesture arms one load, and a
   * downward reader movement withdraws it. Continuous input (a wheel stream, smooth-scroll
   * frames) is one gesture until it idles, so it cannot chain loads; a failed request also
   * stays disarmed until the next gesture, preventing request loops.
   */
  private recordReaderDirection(upward: boolean): void {
    if (!upward) {
      this.historyReaderIntent = false;
    } else if (this.consumeHistoryIntent()) {
      this.historyAutoLoadBlocked = false;
      this.historyReaderIntent = true;
    }
  }

  protected handleTranscriptScroll(event: Event): void {
    const root =
      event.currentTarget instanceof HTMLElement
        ? event.currentTarget
        : event.target instanceof HTMLElement
          ? event.target
          : null;
    const previousScrollTop = this.transcriptScrollTop;
    const viewport = root ? readTranscriptViewport(root) : null;
    if (viewport) {
      this.transcriptScrollTop = viewport.scrollTop;
      const renderedSessionKey = this.transcript.renderedSessionKey;
      const stateSessionKey = this.state?.sessionKey;
      if (
        renderedSessionKey &&
        stateSessionKey &&
        areUiSessionKeysEquivalent(renderedSessionKey, stateSessionKey)
      ) {
        saveChatSessionScrollPosition(
          this.paneId,
          renderedSessionKey,
          captureChatSessionScrollPosition(viewport),
        );
      }
    }
    // Movement the transcript did not write is the reader's (scrollbar drags have no input
    // event); initial placement is not. A shrinking scroll range can move the native offset
    // to its new end; that is not upward intent.
    if (
      viewport !== null &&
      previousScrollTop !== null &&
      viewport.scrollTop !== previousScrollTop &&
      this.transcript.isPositionSettled &&
      !this.history.loadingOlder &&
      !this.transcript.isProgrammaticScroll &&
      !this.transcript.isMaintenanceScroll
    ) {
      this.recordReaderDirection(
        viewport.scrollTop < previousScrollTop &&
          viewport.scrollTop < viewport.scrollHeight - viewport.clientHeight,
      );
    }
    this.evaluateHistoryEdge();
    this.state?.handleChatScroll(event);
  }

  protected consumeHistoryIntent(): boolean {
    const consumed = this.historyIntentTimer !== null;
    window.clearTimeout(this.historyIntentTimer ?? undefined);
    this.historyIntentTimer = window.setTimeout(() => {
      this.historyIntentTimer = null;
    }, CHAT_HISTORY_INTENT_IDLE_MS);
    return !consumed;
  }

  protected handleTranscriptHistoryIntent(event: Event): void {
    const root = this.transcript.scrollElement;
    if (!root || !this.historyInput.isUpward(event, root)) {
      return;
    }
    // Initial placement may not emit a scroll; native input establishes the jump's origin.
    this.transcriptScrollTop = root.scrollTop;
    if (root.scrollTop <= CHAT_HISTORY_PREFETCH_EDGE_PX) {
      this.transcript.cancelScroll();
    }
    // Home or PageUp from far below still states intent: the native scroll that follows
    // reaches the edge through whichever writer lands last.
    this.recordReaderDirection(true);
    this.evaluateHistoryEdge();
  }

  protected readonly searchEarlier = () => this.loadOlderMessages(false);

  protected readonly showEarlier = () => {
    const messageId = this.routeMessageId;
    if (messageId && this.history.olderError?.retryMessage) {
      const route = new URL(window.location.href);
      if (
        route.searchParams.get("message") === messageId &&
        route.searchParams.get("transcript") === this.state?.currentSessionId
      ) {
        void this.openReplyMessage(messageId, route);
        return;
      }
    }
    void this.loadOlderMessages();
  };

  protected async loadOlderMessages(readerIntent = true): Promise<boolean> {
    if (this.activeOlderLoad) {
      return this.activeOlderLoad;
    }
    const load = (async () => {
      // A sparse or overlapping page is cursor progress, not a visible result.
      // A trimmed cache needs a boundary probe before its one boot-fill page.
      // Reader actions may cross three pages, then yield so a long hidden
      // interval cannot monopolize the connection.
      const pagination = this.state?.chatHistoryPagination;
      const limit = readerIntent ? 3 : pagination?.hasMore && pagination.needsBoundary ? 2 : 1;
      for (let page = 0; page < limit; page += 1) {
        const loaded = await this.performOlderMessagesLoad(readerIntent);
        if (loaded !== "empty") {
          return loaded;
        }
      }
      return true;
    })();
    this.activeOlderLoad = load;
    try {
      return await load;
    } finally {
      if (this.activeOlderLoad === load) {
        this.activeOlderLoad = null;
      }
    }
  }

  private async performOlderMessagesLoad(readerIntent: boolean): Promise<boolean | "empty"> {
    const state = this.state;
    const catalogKey = state ? parseCatalogSessionKey(state.sessionKey) : null;
    if (!state || this.history.loadingOlder || !this.hasOlderMessages()) {
      return false;
    }
    const generation = ++this.olderLoadGeneration;
    const ownsConnection = captureChatConnectionOwner(state);
    const sessionKey = state.sessionKey;
    const agentId = resolveChatAgentId(state);
    const isCurrent = () =>
      generation === this.olderLoadGeneration &&
      this.state === state &&
      ownsConnection() &&
      state.sessionKey === sessionKey &&
      resolveChatAgentId(state) === agentId;
    this.history.olderError = null;
    const read = new AbortController();
    this.activeOlderRead = read;
    // A staged page applies without ever entering the loading state, so the
    // boundary shows no shimmer flash for an instant prepend.
    let prepended = false;
    let visible = true;
    try {
      if (catalogKey) {
        const count = this.history.catalogMessages.length;
        this.history.loadingOlder = true;
        prepended = await this.loadCatalogSession(catalogKey, true);
        const page = this.history.catalogMessages.slice(
          0,
          this.history.catalogMessages.length - count,
        );
        if (readerIntent) {
          const projector = page.some(hasAutomationActivity)
            ? await loadAutomationProjection()
            : undefined;
          if (!isCurrent()) {
            return false;
          }
          visible = hasVisibleOlderHistoryPage(state, this.paneId, page, projector);
        }
      } else {
        let result = this.takeStagedOlderPage(state);
        if (!result && this.stagedOlder.load) {
          // Join the in-flight prefetch instead of issuing a duplicate request.
          this.history.loadingOlder = true;
          await this.stagedOlder.load;
          if (!isCurrent()) {
            return false;
          }
          result = this.takeStagedOlderPage(state);
        }
        const pagination = state.chatHistoryPagination;
        if (!pagination.hasMore) {
          return false;
        }
        const expectedSessionId = state.currentSessionId?.trim() ?? "";
        const selector = chatHistoryOlderSelector(state);
        if (!selector) {
          return false;
        }
        const boundary =
          "messageId" in selector
            ? nativeHistoryMessageSourceIdentity(oldestNativeHistoryMessage(state.chatMessages))
            : undefined;
        const requestedCursor = pagination.olderCursor;
        if (!result) {
          this.history.loadingOlder = true;
          result = (await loadOlderChatHistoryPage(state, selector, read.signal)) ?? null;
        }
        if (!isCurrent()) {
          return false;
        }
        if (!result) {
          // A same-session refresh may supersede the request without changing
          // the pane. Preserve the cursor and make that interrupted action retryable.
          this.history.olderError = {
            message: t("chat.thread.earlierInterrupted"),
            retryMessage: true,
          };
          return false;
        }
        const { applyOlderHistoryPage } = await import("./chat-older-history-page.ts");
        if (!isCurrent()) {
          return false;
        }
        const applied = await applyOlderHistoryPage({
          state,
          paneId: this.paneId,
          result,
          expectedSessionId,
          boundary,
          requestedCursor,
          totalMessages: pagination.totalMessages,
          readerIntent,
          isCurrent,
          clearStaged: () => {
            this.stagedOlder.controller.abort();
            this.stagedOlder = { controller: new AbortController(), page: null, load: null };
          },
        });
        if (!applied || !isCurrent()) {
          return false;
        }
        ({ prepended, visible } = applied);
        if (applied.stage) {
          this.stageNextOlderPage(state);
        }
      }
    } catch (error) {
      if (isCurrent()) {
        this.history.olderError = {
          message: formatChatHistoryLoadError(error),
          retryMessage:
            isRetryableChatReadError(error, "chat.history") ||
            (error instanceof GatewayRequestError && error.gatewayCode === "UNAVAILABLE"),
        };
        // Loading-row removal can emit a layout scroll. Align the tracker so it
        // cannot masquerade as renewed user intent and consume the manual retry.
        this.transcriptScrollTop = this.transcript.scrollElement?.scrollTop ?? null;
      }
    } finally {
      if (this.activeOlderRead === read) {
        this.activeOlderRead = null;
      }
      if (generation === this.olderLoadGeneration) {
        if (!prepended || !this.hasOlderMessages()) {
          this.historyAutoLoadBlocked = this.hasOlderMessages();
        }
        this.history.loadingOlder = false;
      }
    }
    return prepended && !visible && this.hasOlderMessages() ? "empty" : prepended;
  }

  private stageNextOlderPage(state: ChatState): void {
    if (this.stagedOlder.page || this.stagedOlder.load) {
      return;
    }
    const pagination = state.chatHistoryPagination;
    const cursor = pagination.hasMore && pagination.olderCursor;
    if (!cursor) {
      return;
    }
    const owner = this.stagedOlder;
    // One async closure keeps the bookkeeping inside the awaited promise, so a
    // joiner resuming from this load always observes the staged page and the
    // cleared in-flight slot together. The owner guard keeps a stale
    // finally (fetch outliving a viewport reset) off a successor's slot.
    this.stagedOlder.load = (async () => {
      try {
        const staged = await fetchStagedOlderHistoryPage(state, cursor, owner.controller.signal);
        if (staged && owner === this.stagedOlder && this.state === state) {
          this.stagedOlder.page = staged;
        }
      } catch {
        // Prefetch is best-effort: the reactive path owns retries, error
        // surfacing, and the blocked-until-intent machinery.
      } finally {
        if (owner === this.stagedOlder) {
          this.stagedOlder.load = null;
        }
      }
    })();
  }

  // Single-consume: an invalid staged page is discarded rather than retried so
  // stale prefetches can never shadow the reactive path's fresh cursor.
  private takeStagedOlderPage(state: ChatState): ChatHistoryResult | null {
    const staged = this.stagedOlder.page;
    if (!staged) {
      return null;
    }
    this.stagedOlder.page = null;
    return isStagedOlderHistoryPageCurrent(state, staged) ? staged.result : null;
  }

  protected async rewindToMessage(entryId: string): Promise<boolean> {
    const state = this.state;
    if (!state) {
      return false;
    }
    const result = await rewindChatHistory(state, entryId, this.chatState.attachmentReads);
    return Boolean(result);
  }

  protected async forkFromMessage(entryId: string): Promise<void> {
    const scope = this.captureConnectionScope();
    if (!scope) {
      return;
    }
    const state = scope.state;
    const sourceKey = state.sessionKey;
    const agentParams = scopedAgentParamsForSession(state, sourceKey);
    try {
      const result = await state.sessions.forkAtMessage(sourceKey, entryId, agentParams);
      const editorText = result.editorText ?? "";
      if (
        !this.ownsHeaderOutcomeScope(scope) ||
        !visibleSessionMatches(state, sourceKey, agentParams.agentId)
      ) {
        return;
      }
      if (this.onPaneSessionChange?.(this.paneId, result.sessionKey) === false) {
        return;
      }
      persistChatComposerState(state, result.sessionKey, {
        agentId: parseAgentSessionKey(result.sessionKey)?.agentId,
        draft: editorText,
        mentions: [],
        replyTarget: null,
      });
      preparePaneSessionHandoff(this.context, this.paneId, result.sessionKey, {
        attachments: replaceChatAttachmentsFromEditor([], result.editorAttachments),
        draft: editorText,
      });
    } catch (error) {
      if (
        !this.ownsHeaderOutcomeScope(scope) ||
        !visibleSessionMatches(state, sourceKey, agentParams.agentId)
      ) {
        return;
      }
      state.lastError = formatUiError(error);
      state.chatError = state.lastError;
    }
  }

  protected async switchToBranch(leafEntryId: string): Promise<void> {
    const state = this.state;
    if (!state) {
      return;
    }
    await switchChatHistoryBranch(state, leafEntryId);
  }

  protected readonly handleCommandPaletteSlashCommand = (command: string) => {
    const state = this.state;
    if (!state) {
      return;
    }
    state.handleChatDraftChange(command.endsWith(" ") ? command : `${command} `);
  };

  protected announceCommandPaletteTarget(
    onSlashCommand: CommandPaletteTargetDetail["onSlashCommand"],
  ) {
    this.element.dispatchEvent(
      new CustomEvent<CommandPaletteTargetDetail>(COMMAND_PALETTE_TARGET_EVENT, {
        bubbles: true,
        composed: true,
        detail: {
          owner: this.element,
          onSlashCommand,
        },
      }),
    );
  }
}
