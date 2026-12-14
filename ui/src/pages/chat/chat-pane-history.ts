import {
  COMMAND_PALETTE_TARGET_EVENT,
  type CommandPaletteTargetDetail,
} from "../../components/command-palette-contract.ts";
import { t } from "../../i18n/index.ts";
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
import { showToast } from "../../lib/toast.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { rewindChatHistory, switchChatHistoryBranch } from "./chat-history-actions.ts";
import { chatHistoryPageSelector, loadChatHistoryPageRuntime } from "./chat-history-request.ts";
import {
  chatHistoryRequests,
  getChatHistoryLoadState,
  retireChatHistoryRead,
} from "./chat-history-state.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import {
  loadChatHistory,
  restoreChatHistoryBookmark,
  resumePendingChatHistoryLoad,
} from "./chat-history.ts";
import { ChatPaneHistoryPackets } from "./chat-pane-history-packets.ts";
import {
  CHAT_HISTORY_PREFETCH_EDGE_PX,
  CHAT_HISTORY_INTENT_IDLE_MS,
  preparePaneSessionHandoff,
} from "./chat-pane-shared.ts";
import { saveChatTranscriptReadingPosition } from "./chat-pane-transcript-residency.ts";
import type { QuietRunProbe } from "./chat-quiet-run.runtime.ts";
import { TranscriptHistoryInput } from "./chat-scroll-input.ts";
import { refreshPageChat } from "./chat-state-refresh.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";
import type { TranscriptNativeScroll } from "./components/chat-transcript-scroll-events.ts";
import { persistChatComposerState } from "./composer-draft-storage.ts";
import { getChatSessionProjection, publishChatSessionProjection } from "./history-merge.ts";
import type { ChatReadingBookmark } from "./scroll.ts";
import { resetToolStream } from "./tool-stream-state.ts";

export abstract class ChatPaneHistory extends ChatPaneHistoryPackets {
  private quietRun?: QuietRunProbe;
  protected bindTranscriptViewport(pageState: NonNullable<ChatPaneHistory["state"]>): void {
    // Task tabs can precede main chat in DOM order; viewport reads and commands
    // must resolve through the same transcript owner.
    pageState.chatIsProgrammaticScroll = () => this.transcript.isProgrammaticScroll;
    pageState.chatIsMaintenanceScroll = () => this.transcript.isMaintenanceScroll;
    pageState.chatIsTranscriptFiltered = () =>
      Boolean(getTranscriptState(this.presentationId).search.snapshot.query.trim());
    pageState.chatScrollElement = () => this.transcript.scrollElement;
    pageState.chatScrollToEnd = (options) => this.transcript.scrollToEnd(options);
    pageState.chatCancelScroll = () => this.transcript.cancelScroll();
    pageState.transcriptMessagesRetired = (messages) =>
      this.retireTranscriptMessageSources(messages);
    pageState.readTranscriptReaderSnapshot = () => this.readTranscriptReaderSnapshot();
    pageState.beforeHistoryTailRestore = () => this.retireTranscriptReads();
  }

  private activeOlderLoad: Promise<boolean> | null = null;
  private activeOlderRead: AbortController | null = null;
  private activeNewerRead: AbortController | null = null;
  private historyViewportFillAttempted = false;
  private readonly historyInput = new TranscriptHistoryInput();
  private retireOlderMessagesReads(interrupted = false, keep?: "newer"): void {
    this.activeOlderLoad = null;
    this.activeOlderRead?.abort();
    this.activeOlderRead = null;
    if (this.stagedHistory.direction !== keep || !keep) {
      this.stagedHistory.controller.abort();
      this.stagedHistory = { controller: new AbortController(), page: null, load: null };
    }
    if (this.history.loadingOlder) {
      if (interrupted) {
        this.history.olderError = {
          message: t("chat.thread.earlierInterrupted"),
          retryMessage: true,
        };
      }
      this.historyViewportFillAttempted = false;
      this.history.loadingOlder = false;
    }
  }

  protected restoreTranscriptBookmark(
    bookmark: ChatReadingBookmark,
    isCurrent: () => boolean,
  ): Promise<boolean | undefined> {
    const state = this.state;
    return state
      ? restoreChatHistoryBookmark(
          state,
          bookmark,
          () => this.state === state && isCurrent(),
          this.transcriptReadAbortController.signal,
        )
      : Promise.resolve(false);
  }

  protected retireTranscriptReads(resume = false): void {
    // Around/bookmark downloads share pane lifetime, never speculative direction.
    this.transcriptReadAbortController.abort();
    this.transcriptReadAbortController = new AbortController();
    this.activeNewerRead?.abort();
    this.activeNewerRead = null;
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
    const probe = (this.quietRun ??= {});
    const key = state.sessionKey;
    const { checkQuietRunHistory } = await import("./chat-quiet-run.runtime.ts");
    await checkQuietRunHistory(
      probe,
      state,
      this.context.sessions,
      () =>
        this.quietRun === probe &&
        this.state === state &&
        state.sessionKey === key &&
        this.secondarySessionReadsReady(),
    );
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
    return chatHistoryPageSelector(state, "older") !== null && !state.chatLoading;
  }

  protected async loadNewerMessages(): Promise<boolean> {
    const state = this.state;
    if (!state?.chatHistoryPagination.hasNewer || this.activeNewerRead || state.chatLoading) {
      return false;
    }
    this.retireOlderMessagesReads(false, "newer");
    // Direction reversal retires older intent; boot autofill must not
    // cancel the accepted newer navigation when its window remains short.
    this.historyReaderIntent = false;
    this.historyViewportFillAttempted = true;
    const read = new AbortController();
    this.activeNewerRead = read;
    const ownsConnection = captureChatConnectionOwner(state);
    const sessionKey = state.sessionKey;
    const sessionId = state.currentSessionId;
    const agentId = resolveChatAgentId(state);
    const isCurrent = () =>
      !read.signal.aborted &&
      this.state === state &&
      ownsConnection() &&
      state.sessionKey === sessionKey &&
      state.currentSessionId === sessionId &&
      resolveChatAgentId(state) === agentId;
    try {
      return await this.loadNativeHistoryPackets(state, "newer", true, read.signal, isCurrent);
    } finally {
      if (this.activeNewerRead === read) {
        this.activeNewerRead = null;
      }
    }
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
    this.olderCursorsSeen.clear();
  }

  private hasCompactOpening(): boolean {
    const state = this.state;
    return Boolean(
      state &&
      chatHistoryRequests(state).compactOpeningSessionKey === state.sessionKey &&
      this.transcript.hasMessageRows,
    );
  }

  protected reconcileHistoryAfterRender(): void {
    this.evaluateHistoryEdge();
    if (this.conversationPresented) {
      void getTranscriptState(this.presentationId).search.resumeEarlierHistory?.();
    }
  }

  protected evaluateHistoryEdge(
    beforeInitialReveal = false,
    viewport: TranscriptNativeScroll["viewport"] | null = this.transcript.scrollElement,
  ): boolean | void {
    if (beforeInitialReveal) {
      if (this.historyReaderIntent || !this.hasCompactOpening()) {
        return false;
      }
      if (this.historyViewportFillAttempted) {
        return this.history.loadingOlder;
      }
    }
    const catalogSession = Boolean(this.state && parseCatalogSessionKey(this.state.sessionKey));
    const historyLoading = catalogSession ? this.history.catalogLoading : this.state?.chatLoading;
    if (historyLoading) {
      this.historyReaderIntent = false;
      if (this.history.loadingOlder || this.stagedHistory.load || this.stagedHistory.page) {
        this.retireOlderMessagesReads(true);
      }
    }
    const root = viewport;
    if (
      !root ||
      !this.presented ||
      !this.visuallyPresented ||
      document.visibilityState === "hidden" ||
      !this.state?.connected ||
      !this.hasOlderMessages() ||
      (!beforeInitialReveal && !this.transcript.isPositionSettled) ||
      this.history.loadingOlder ||
      this.historyAutoLoadBlocked
    ) {
      return;
    }
    const readerIntent = this.historyReaderIntent;
    if (readerIntent) {
      if (root.scrollTop > CHAT_HISTORY_PREFETCH_EDGE_PX) {
        return;
      }
    } else {
      if (
        this.state.chatHistoryPagination.recoveryMessageId ||
        this.historyViewportFillAttempted ||
        (this.transcript.observedScrollTop ?? 0) >= 1 ||
        root.clientHeight <= 0 ||
        root.scrollHeight > root.clientHeight
      ) {
        return;
      }
      this.historyViewportFillAttempted = true;
    }
    this.historyReaderIntent = false;
    if (!readerIntent && (beforeInitialReveal || this.hasCompactOpening())) {
      void this.loadOlderMessages(false, true);
    } else {
      void this.loadOlderMessages(readerIntent);
    }
    return true;
  }

  private recordReaderDirection(upward: boolean): void {
    if (!upward) {
      this.historyReaderIntent = false;
    } else if (this.hasOlderMessages() && this.consumeHistoryIntent()) {
      this.historyAutoLoadBlocked = false;
      this.historyReaderIntent = true;
    }
  }

  protected handleTranscriptScroll(scroll: TranscriptNativeScroll): void {
    const { viewport, delta, programmatic, maintenance } = scroll;
    const renderedSessionKey = this.transcript.renderedSessionKey;
    const stateSessionKey = this.state?.sessionKey;
    if (
      renderedSessionKey &&
      stateSessionKey &&
      areUiSessionKeysEquivalent(renderedSessionKey, stateSessionKey)
    ) {
      saveChatTranscriptReadingPosition(
        this.paneId,
        renderedSessionKey,
        this.state,
        this.transcript,
        viewport,
      );
    }
    // Movement is the immutable root-delivery fact, before composer/layout subscribers
    // can remap the viewport. A shrinking range landing at its end is not upward intent.
    if (
      this.presented &&
      this.visuallyPresented &&
      this.transcript.isPositionSettled &&
      !this.history.loadingOlder &&
      !programmatic &&
      !maintenance &&
      delta !== 0
    ) {
      this.recordReaderDirection(
        delta < 0 && viewport.scrollTop < viewport.scrollHeight - viewport.clientHeight,
      );
      if (
        delta > 0 &&
        this.state?.chatHistoryPagination.hasNewer &&
        viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <=
          CHAT_HISTORY_PREFETCH_EDGE_PX
      ) {
        void this.loadNewerMessages();
      }
    }
    this.evaluateHistoryEdge(false, viewport);
    this.state?.handleChatScroll(scroll);
    if (this.state) {
      publishChatSessionProjection(this.state, getChatSessionProjection(this.state));
    }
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
    const direction = this.historyInput.readDirection(event, root);
    if (!root || !this.presented || !this.visuallyPresented || direction === 0) {
      return;
    }
    if (direction > 0) {
      this.recordReaderDirection(false);
      // A downward gesture may have just captured the end. Only accepted newer
      // navigation retires that owner, including a clamped short-window return.
      if (
        this.state?.chatHistoryPagination.hasNewer &&
        root.scrollHeight - root.clientHeight - root.scrollTop <= CHAT_HISTORY_PREFETCH_EDGE_PX
      ) {
        this.transcript.cancelScroll();
        if (this.transcript.isPositionSettled) {
          void this.loadNewerMessages();
        }
      }
      return;
    }
    if (root.scrollTop <= CHAT_HISTORY_PREFETCH_EDGE_PX) {
      this.transcript.cancelScroll();
    }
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

  protected async loadOlderMessages(readerIntent = true, compactFill = false): Promise<boolean> {
    if (this.activeOlderLoad) {
      return this.activeOlderLoad;
    }
    this.activeNewerRead?.abort();
    this.activeNewerRead = null;
    if (this.stagedHistory.direction === "newer") {
      this.stagedHistory.controller.abort();
      this.stagedHistory = { controller: new AbortController(), page: null, load: null };
    }
    const load = (async () => {
      const pagination = this.state?.chatHistoryPagination;
      const limit = readerIntent ? 3 : pagination?.hasMore && pagination.needsBoundary ? 2 : 1;
      for (let page = 0; page < limit; page += 1) {
        const loaded = await this.performOlderMessagesLoad(readerIntent, compactFill);
        if (loaded !== "empty" || !parseCatalogSessionKey(this.state?.sessionKey ?? "")) {
          return loaded !== false;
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

  private async performOlderMessagesLoad(
    readerIntent: boolean,
    compactFill: boolean,
  ): Promise<boolean | "empty"> {
    const state = this.state;
    const catalogKey = state ? parseCatalogSessionKey(state.sessionKey) : null;
    if (!state || this.history.loadingOlder || !this.hasOlderMessages()) {
      return false;
    }
    const read = new AbortController();
    this.activeOlderRead = read;
    const ownsConnection = captureChatConnectionOwner(state);
    const sessionKey = state.sessionKey;
    const agentId = resolveChatAgentId(state);
    const isCurrent = () =>
      !read.signal.aborted &&
      this.activeOlderRead === read &&
      this.state === state &&
      ownsConnection() &&
      state.sessionKey === sessionKey &&
      resolveChatAgentId(state) === agentId;
    this.history.olderError = null;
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
          const { catalogPageVisibility } = await loadChatHistoryPageRuntime();
          const projected = await catalogPageVisibility(state, this.paneId, page, isCurrent);
          if (projected === undefined) {
            return false;
          }
          visible = projected;
        }
      } else {
        prepended = await this.loadNativeHistoryPackets(
          state,
          "older",
          readerIntent,
          read.signal,
          isCurrent,
          compactFill,
        );
      }
    } catch (error) {
      if (isCurrent()) {
        this.recordHistoryPacketFailure(state, "older", error);
      }
    } finally {
      if (this.activeOlderRead === read) {
        this.activeOlderRead = null;
        if (!prepended || !this.hasOlderMessages()) {
          this.historyAutoLoadBlocked = this.hasOlderMessages();
        }
        this.history.loadingOlder = false;
      }
    }
    return prepended && !visible && this.hasOlderMessages() ? "empty" : prepended;
  }

  protected showIncompleteEditorRestore(): void {
    const changed = new AbortController();
    showToast({
      message: t("chat.outboxRecoveryAttachmentMissing"),
      anchor: this.composerShell ?? this.element,
      severity: "warning",
      durationMs: null,
      signal: AbortSignal.any([this.headerSessionDraftAbortController.signal, changed.signal]),
      onDismiss: this.chatState.composerDraft.subscribe(() => changed.abort()),
    });
  }

  protected async rewindToMessage(entryId: string): Promise<boolean> {
    const state = this.state;
    if (!state) {
      return false;
    }
    const result = await rewindChatHistory(state, entryId, this.chatState.attachmentReads, () =>
      this.showIncompleteEditorRestore(),
    );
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
    const isCurrent = () =>
      this.ownsHeaderOutcomeScope(scope) &&
      visibleSessionMatches(state, sourceKey, agentParams.agentId);
    try {
      const result = await state.sessions.forkAtMessage(sourceKey, entryId, agentParams);
      const { restoreChatEditorDraft } = await import("./chat-history-actions.runtime.ts");
      if (!isCurrent()) {
        return;
      }
      if (this.onPaneSessionChange?.(this.paneId, result.sessionKey) === false) {
        return;
      }
      const draft = restoreChatEditorDraft(result);
      persistChatComposerState(state, result.sessionKey, {
        agentId: parseAgentSessionKey(result.sessionKey)?.agentId,
        draft: draft.draft,
        mentions: [],
        replyTarget: null,
      });
      preparePaneSessionHandoff(this.context, this.paneId, result.sessionKey, draft);
    } catch (error) {
      if (!isCurrent()) {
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
