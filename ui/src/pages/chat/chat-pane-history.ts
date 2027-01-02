import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { SessionsRewindResult } from "../../api/types.ts";
import {
  COMMAND_PALETTE_TARGET_EVENT,
  type CommandPaletteTargetDetail,
} from "../../components/command-palette-contract.ts";
import { t } from "../../i18n/index.ts";
import { focusComposerInput } from "../../lib/composer-input.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { scheduleLayout } from "../../lib/layout-frame.ts";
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
import {
  restoreChatEditorDraft,
  rewindChatHistory,
  switchChatHistoryBranch,
} from "./chat-history-actions.ts";
import { loadOlderHistoryPage } from "./chat-history-page-visibility.ts";
import {
  captureOlderHistoryWindow,
  chatHistoryOlderSelector,
  readOlderHistoryWindow,
  readerOlderHistoryRead,
  type OlderHistoryRead,
  type StagedOlderHistory,
  stageNextOlderPage,
} from "./chat-history-request.ts";
import { formatChatHistoryLoadError, isRetryableChatReadError } from "./chat-history-retry.ts";
import {
  chatHistoryRequests,
  getChatHistoryLoadState,
  invalidateChatInputHistory,
  retireChatHistoryRead,
} from "./chat-history-state.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { loadChatHistory, resumePendingChatHistoryLoad } from "./chat-history.ts";
import {
  CHAT_HISTORY_FIRST_EDGE_PX,
  CHAT_HISTORY_PREFETCH_SCREENS,
  CHAT_HISTORY_INTENT_IDLE_MS,
  preparePaneSessionHandoff,
} from "./chat-pane-shared.ts";
import { ChatPaneSnapshotHydration } from "./chat-pane-snapshot-hydration.ts";
import type { QuietRunProbe } from "./chat-quiet-run.runtime.ts";
import { TranscriptHistoryInput } from "./chat-scroll-input.ts";
import { refreshPageChat } from "./chat-state-refresh.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";
import {
  captureChatSessionScrollPosition,
  readTranscriptViewport,
  transcriptEndDistance,
} from "./components/chat-transcript-scroll-events.ts";
import { persistChatComposerState } from "./composer-draft-storage.ts";
import { appendPastedTextToDraft } from "./pasted-text-card.ts";
import { saveChatSessionScrollPosition } from "./scroll.ts";
import { resetToolStream } from "./tool-stream-state.ts";

const COMPACT_FILL_RELEASE_MS = 2_000;
// Most rewinds finish sooner, so a notice would only flash.
const REWIND_PROGRESS_DELAY_MS = 500;
const TRANSCRIPT_RETRY_DELAY_MS = 10_000;
const TRANSCRIPT_RETRY_MAX_DELAY_MS = 300_000;

type OlderRead = {
  controller: AbortController;
  background: boolean;
  waiters?: PromiseWithResolvers<boolean>;
  finished: PromiseWithResolvers<boolean>;
  released: boolean;
};

type KeptDraftRewind = { result: SessionsRewindResult; isCurrent: () => boolean };

export abstract class ChatPaneHistory extends ChatPaneSnapshotHydration {
  private quietRun?: QuietRunProbe;
  #activeOlder?: OlderRead;
  #transcriptRetry?: AbortController;
  #transcriptRetryDelayMs = TRANSCRIPT_RETRY_DELAY_MS;
  #keptDraftRewind?: KeptDraftRewind;
  #keptDraftOffer?: { rewind: KeptDraftRewind; controller: AbortController; signal: AbortSignal };
  #pendingRewinds = 0;
  #historyViewportFillAttempted = false;
  #olderReadByReader = false;
  readonly #historyInput = new TranscriptHistoryInput();
  private stagedOlder: StagedOlderHistory = {
    controller: new AbortController(),
    page: null,
    load: null,
  };

  #olderRead(
    state: NonNullable<typeof this.state>,
    readerIntent = true,
    compactFill = false,
  ): OlderHistoryRead {
    if (compactFill) {
      return "compact";
    }
    return readerIntent && !this.currentReplyNavigationId(state.sessionKey)
      ? readerOlderHistoryRead(state)
      : "bulk";
  }

  #registerOlderReads(state: NonNullable<typeof this.state>): void {
    chatHistoryRequests(state).retireOlderPages = () => {
      if (this.state === state) {
        this.#retireOlderMessagesReads(true);
      }
    };
  }

  #clearStagedOlder(): void {
    this.stagedOlder.controller.abort();
    this.stagedOlder = { controller: new AbortController(), page: null, load: null };
  }

  #retireOlderMessagesReads(interrupted = false): void {
    if (this.state) {
      delete chatHistoryRequests(this.state).retireOlderPages;
    }
    const active = this.#activeOlder;
    if (active && interrupted) {
      active.released = true;
    } else {
      this.#activeOlder = undefined;
    }
    active?.controller.abort();
    this.#clearStagedOlder();
    if (this.history.loadingOlder || active) {
      if (interrupted) {
        this.#interruptOlder();
      }
      this.#historyViewportFillAttempted = false;
      this.history.loadingOlder = false;
    }
  }

  #interruptOlder() {
    this.history.olderError = { message: t("chat.thread.earlierInterrupted"), retryMessage: true };
  }

  protected retireTranscriptReads(resume = false): void {
    this.#transcriptRetry?.abort();
    this.#transcriptRetryDelayMs = TRANSCRIPT_RETRY_DELAY_MS;
    if (this.state) {
      retireChatHistoryRead(this.state, resume);
    }
    this.retireCatalogRead(resume);
    this.#retireOlderMessagesReads();
  }

  protected scheduleTranscriptRetry(): void {
    this.#transcriptRetry?.abort();
    const state = this.state;
    const failedLoad = () => {
      const load = state && getChatHistoryLoadState(state);
      return load?.phase === "failed" && load.retryable ? load : undefined;
    };
    if (state && getChatHistoryLoadState(state).phase === "committed") {
      this.#transcriptRetryDelayMs = TRANSCRIPT_RETRY_DELAY_MS;
    }
    const client = state?.client;
    if (!client || !failedLoad()) {
      return;
    }
    const retry = new AbortController();
    this.#transcriptRetry = retry;
    const currentLoad = () =>
      !retry.signal.aborted &&
      this.state === state &&
      state.connected &&
      state.client === client &&
      state.chatMetadataIsPresented?.()
        ? failedLoad()
        : undefined;
    const check = async () => {
      const load = currentLoad();
      if (!load) {
        return;
      }
      const wait = await client
        .request(
          "chat.history",
          {
            sessionKey: load.sessionKey,
            ...(load.requestAgentId ? { agentId: load.requestAgentId } : {}),
            limit: 1,
          },
          { signal: retry.signal, timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
        )
        .then(
          () => false,
          (error: unknown) =>
            isRetryableChatReadError(error, "chat.history") ||
            (error instanceof GatewayRequestError && error.retryable),
        );
      if (!currentLoad()) {
        return;
      }
      if (wait) {
        this.scheduleTranscriptRetry();
        return;
      }
      this.#transcriptRetryDelayMs = Math.min(
        this.#transcriptRetryDelayMs * 2,
        TRANSCRIPT_RETRY_MAX_DELAY_MS,
      );
      this.resumeTranscriptReads();
    };
    setTimeout(() => void check(), this.#transcriptRetryDelayMs);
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
    if (options?.replaceSession) {
      invalidateChatInputHistory(state);
      state.chatRunError = null;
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
    const historyRead = loadChatHistory(state, {
      startup,
      supersedeInFlight: true,
      reconcileBeforeSend: options?.replaceSession,
    });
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
    return !state.chatLoading && chatHistoryOlderSelector(state) !== null;
  }

  protected resetOlderMessagesViewport(): void {
    this.#retireOlderMessagesReads();
    this.#historyViewportFillAttempted = false;
    this.#olderReadByReader = false;
    this.resetReplyNavigation();
    this.historyReaderIntent = false;
    this.historyAutoLoadBlocked = false;
    this.history.olderError = null;
    this.#historyInput.reset();
    if (this.historyIntentTimer !== null) {
      window.clearTimeout(this.historyIntentTimer);
      this.historyIntentTimer = null;
    }
    this.transcriptEndDistance = null;
    this.olderCursorsSeen.clear();
  }

  protected reconcileHistoryAfterRender(): void {
    scheduleLayout(this, () => {
      this.evaluateHistoryEdge();
    });
    if (this.conversationPresented) {
      void getTranscriptState(this.presentationId).search.resumeEarlierHistory?.();
    }
  }

  protected evaluateHistoryEdge(
    beforeInitialReveal = false,
    upwardInput = false,
    toStart = false,
  ): boolean | void {
    const { state, history, transcript } = this;
    if (!state) {
      return false;
    }
    if (history.catalogLoading && parseCatalogSessionKey(state.sessionKey)) {
      this.historyReaderIntent = false;
      if (history.loadingOlder || this.stagedOlder.load || this.stagedOlder.page) {
        this.#retireOlderMessagesReads(true);
      }
    }
    const readerIntent = this.historyReaderIntent;
    if (!beforeInitialReveal && !readerIntent && this.#historyViewportFillAttempted) {
      return;
    }
    const opening = chatHistoryRequests(state);
    const compact =
      !readerIntent &&
      opening.compactOpeningSessionKey === state.sessionKey &&
      transcript.hasMessageRows;
    const background = compact && (opening.compactOpeningMs ?? 0) >= COMPACT_FILL_RELEASE_MS;
    if (beforeInitialReveal && (!compact || this.#historyViewportFillAttempted)) {
      return compact && !background && history.loadingOlder;
    }
    const root = transcript.scrollElement;
    if (
      !root ||
      !this.presented ||
      !this.visuallyPresented ||
      document.visibilityState === "hidden" ||
      !state.connected ||
      !this.hasOlderMessages() ||
      (!beforeInitialReveal && !transcript.isPositionSettled) ||
      history.loadingOlder ||
      this.historyAutoLoadBlocked
    ) {
      return;
    }
    this.transcriptEndDistance ??= transcriptEndDistance(readTranscriptViewport(root));
    if (readerIntent) {
      const reach = this.#olderReadByReader
        ? CHAT_HISTORY_PREFETCH_SCREENS * root.clientHeight
        : CHAT_HISTORY_FIRST_EDGE_PX;
      if (!toStart && transcript.startDistance > reach) {
        if (upwardInput && !this.#activeOlder && !parseCatalogSessionKey(state.sessionKey)) {
          this.#registerOlderReads(state);
          stageNextOlderPage(state, this.stagedOlder, this.#olderRead(state));
        }
        return;
      }
      this.#olderReadByReader = true;
    } else {
      if (root.clientHeight <= 0 || root.scrollHeight > root.clientHeight) {
        return;
      }
      this.#historyViewportFillAttempted = true;
    }
    this.historyReaderIntent = false;
    if (readerIntent) {
      this.showEarlier();
    } else if (compact) {
      void this.loadOlderMessages(false, true, background);
    } else {
      void this.loadOlderMessages(false);
    }
    return !background;
  }

  #recordReaderDirection(upward: boolean, continued = false): void {
    if (!upward) {
      this.historyReaderIntent = false;
    } else if (this.consumeHistoryIntent() || continued) {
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
    const previousDistance = this.transcriptEndDistance;
    const viewport = root ? readTranscriptViewport(root) : null;
    const distance = viewport && transcriptEndDistance(viewport);
    if (viewport) {
      this.transcriptEndDistance = distance;
      const renderedSessionKey = this.transcript.renderedSessionKey;
      const stateSessionKey = this.state?.sessionKey;
      if (
        renderedSessionKey &&
        stateSessionKey &&
        areUiSessionKeysEquivalent(renderedSessionKey, stateSessionKey)
      ) {
        saveChatSessionScrollPosition(this.paneId, renderedSessionKey, {
          ...captureChatSessionScrollPosition(viewport),
          ...this.transcript.readingRow,
        });
      }
    }
    if (
      distance !== null &&
      previousDistance !== null &&
      distance !== previousDistance &&
      this.transcript.isPositionSettled &&
      !this.history.loadingOlder &&
      !this.transcript.isProgrammaticScroll
    ) {
      const upward = distance > previousDistance;
      const continued = this.transcript.continuesReading;
      if (
        !upward ||
        continued ||
        this.historyReaderIntent ||
        root?.ownerDocument.getSelection()?.isCollapsed !== false
      ) {
        this.#recordReaderDirection(upward, continued && !this.historyAutoLoadBlocked);
      }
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
    if (!root || !this.#historyInput.isUpward(event, root)) {
      return;
    }
    if (this.historyIntentTimer === null) {
      this.transcriptEndDistance = transcriptEndDistance(readTranscriptViewport(root));
    }
    this.#recordReaderDirection(true);
    this.evaluateHistoryEdge(false, true);
  }

  protected requestHistoryStart(): void {
    this.#recordReaderDirection(true);
    this.evaluateHistoryEdge(false, true, true);
  }

  protected readonly searchEarlier = () => {
    if (this.#activeOlder) {
      this.#activeOlder.background = false;
    }
    return this.loadOlderMessages(false);
  };

  protected readonly showEarlier = () => {
    const messageId = this.routeMessageId;
    if (
      messageId &&
      this.history.olderError?.retryMessage &&
      !(this.#activeOlder?.released && this.replyNavigationId === messageId)
    ) {
      const route = new URL(window.location.href);
      if (
        route.searchParams.get("message") === messageId &&
        route.searchParams.get("transcript") === this.state?.currentSessionId
      ) {
        void this.openReplyMessage(messageId, route);
        return;
      }
    }
    void this.loadOlderMessages(true);
  };

  protected loadOlderMessagesForNavigation(): Promise<boolean> {
    const read = this.#activeOlder;
    if (read && !read.controller.signal.aborted) {
      return read.finished.promise;
    }
    const loading = this.loadOlderMessages();
    return this.#activeOlder && this.#activeOlder !== read
      ? this.#activeOlder.finished.promise
      : loading;
  }

  protected async loadOlderMessages(
    readerIntent = true,
    compactFill = false,
    background = false,
  ): Promise<boolean> {
    const active = this.#activeOlder;
    if (active && !active.released) {
      return (active.waiters ??= Promise.withResolvers<boolean>()).promise;
    }
    const { state, history } = this;
    if (!state || history.loadingOlder || !this.hasOlderMessages()) {
      return false;
    }
    const read: OlderRead = {
      controller: new AbortController(),
      background,
      finished: Promise.withResolvers<boolean>(),
      released: false,
    };
    this.#activeOlder = read;
    active?.finished.resolve(read.finished.promise);
    active?.controller.abort();
    const { signal } = read.controller;
    const { sessionKey } = state;
    const catalogKey = parseCatalogSessionKey(sessionKey);
    const ownsConnection = captureChatConnectionOwner(state);
    const agentId = resolveChatAgentId(state);
    const isCurrent = () =>
      !signal.aborted &&
      this.state === state &&
      ownsConnection() &&
      state.sessionKey === sessionKey &&
      resolveChatAgentId(state) === agentId;
    let release: ReturnType<typeof setTimeout> | undefined;
    let waitError: { message: string; retryMessage: boolean } | undefined;
    let prepended = false;
    history.olderError = null;
    try {
      if (catalogKey) {
        const count = history.catalogMessages.length;
        history.loadingOlder = true;
        const load = () => this.loadCatalogSession(catalogKey, true);
        prepended = await load();
        if (prepended && readerIntent) {
          const { revealCatalogPage } = await loadOlderHistoryPage();
          prepended = await revealCatalogPage(state, this.paneId, history, count, isCurrent, load);
        }
      } else {
        const window = captureOlderHistoryWindow(state);
        if (!window.selector) {
          return false;
        }
        this.#registerOlderReads(state);
        const staged = this.stagedOlder;
        const olderRead = () => this.#olderRead(state, readerIntent, compactFill);
        history.loadingOlder = !staged.page?.isCurrent();
        let first;
        if (history.loadingOlder && !staged.load) {
          if (compactFill) {
            release = setTimeout(() => {
              if (!isCurrent()) {
                return;
              }
              read.released = true;
              history.loadingOlder = false;
              if (read.waiters && !read.background) {
                waitError = { message: t("chat.historyRequestTimedOut"), retryMessage: true };
                history.olderError = waitError;
                read.waiters.resolve(false);
              }
            }, COMPACT_FILL_RELEASE_MS);
          }
          first = await readOlderHistoryWindow(window, signal, olderRead());
          if (!first) {
            return false;
          }
        }
        const { prependNativeHistoryPage } = await loadOlderHistoryPage();
        prepended = await prependNativeHistoryPage(this, state, staged, read, window, first, {
          readerIntent,
          olderRead,
          isCurrent,
          clearStaged: () => this.#clearStagedOlder(),
        });
      }
      return prepended;
    } catch (error) {
      prepended = false;
      if (isCurrent()) {
        history.olderError = {
          message: formatChatHistoryLoadError(error),
          retryMessage:
            isRetryableChatReadError(error, "chat.history") ||
            (error instanceof GatewayRequestError && error.gatewayCode === "UNAVAILABLE"),
        };
        const root = this.transcript.scrollElement;
        this.transcriptEndDistance = root && transcriptEndDistance(readTranscriptViewport(root));
      }
      return false;
    } finally {
      clearTimeout(release);
      read.waiters?.resolve(prepended);
      read.finished.resolve(prepended);
      if (this.#activeOlder === read) {
        this.#activeOlder = undefined;
        if (waitError && history.olderError === waitError) {
          history.olderError = null;
        }
        const more = this.hasOlderMessages();
        if (!prepended || !more) {
          this.historyAutoLoadBlocked = more;
        }
        history.loadingOlder = false;
      }
    }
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
    const { client, sessionKey } = state;
    const { agentId } = scopedAgentParamsForSession(state, sessionKey);
    const settled = new AbortController();
    const progressSignal = AbortSignal.any([
      this.headerSessionDraftAbortController.signal,
      settled.signal,
    ]);
    const progress = setTimeout(
      () =>
        showToast({
          message: t("chat.rewindInProgress"),
          dedupeKey: this.#rewindToastKey,
          severity: "progress",
          durationMs: null,
          dismissible: false,
          signal: progressSignal,
        }),
      REWIND_PROGRESS_DELAY_MS,
    );
    this.#pendingRewinds += 1;
    const settle = () => {
      if (!settled.signal.aborted) {
        clearTimeout(progress);
        settled.abort();
        this.#pendingRewinds -= 1;
      }
    };
    try {
      const result = await rewindChatHistory(
        state,
        entryId,
        this.chatState.attachmentReads,
        () => this.showIncompleteEditorRestore(),
        (kept) => {
          settle();
          this.#keptDraftRewind = {
            result: kept,
            isCurrent: () =>
              this.state === state &&
              state.client === client &&
              visibleSessionMatches(state, sessionKey, agentId),
          };
          this.offerKeptDraftRewind();
        },
      );
      if (result) {
        this.#keptDraftRewind = undefined;
      }
      return Boolean(result);
    } finally {
      settle();
      this.offerKeptDraftRewind();
    }
  }

  // Split chats can each have a rewind notice, so one must not replace another's.
  get #rewindToastKey(): string {
    return `chat-rewind:${this.presentationId}`;
  }

  // Leaving the chat hides the offer without losing it. A newer rewind decides whether it returns.
  protected offerKeptDraftRewind(): void {
    const rewind = this.#keptDraftRewind;
    const offered = rewind?.isCurrent() && this.presented && this.#pendingRewinds === 0;
    const shown = this.#keptDraftOffer;
    if (offered && shown && shown.rewind === rewind && !shown.signal.aborted) {
      return;
    }
    shown?.controller.abort();
    this.#keptDraftOffer = undefined;
    if (!rewind || !offered) {
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([
      this.headerSessionDraftAbortController.signal,
      controller.signal,
    ]);
    this.#keptDraftOffer = { rewind, controller, signal };
    showToast({
      message: t("chat.rewindDraftKept"),
      dedupeKey: this.#rewindToastKey,
      severity: "info",
      actionLabel: t("chat.rewindAddToDraft"),
      durationMs: null,
      signal,
      onAction: () => this.addRewindToDraft(rewind),
      onDismiss: (reason) => {
        if (reason === "dismiss" && !signal.aborted && this.#keptDraftRewind === rewind) {
          this.#keptDraftRewind = undefined;
        }
      },
    });
  }

  private addRewindToDraft(rewind: KeptDraftRewind): void {
    const state = this.state;
    if (!state || this.#keptDraftRewind !== rewind || !rewind.isCurrent()) {
      return;
    }
    this.#keptDraftRewind = undefined;
    const { draft, attachments, editorAttachmentsIncomplete } = restoreChatEditorDraft(
      rewind.result,
    );
    this.chatState
      .attachmentInputProps(state)
      .onAttachmentsChange([...state.chatAttachments, ...attachments]);
    if (draft) {
      state.handleChatDraftChange(
        appendPastedTextToDraft(state.chatMessage, draft),
        state.chatMentions,
      );
    }
    state.composerDraftChanged?.();
    if (editorAttachmentsIncomplete) {
      this.showIncompleteEditorRestore();
    }
    focusComposerInput(getChatComposerState(this.presentationId).composerTextarea);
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
