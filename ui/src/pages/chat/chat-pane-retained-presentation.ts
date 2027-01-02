import type { ProgressCard, ProgressCardGetParams } from "@openclaw/gateway-protocol";
import { createDeferredCore } from "../../../../src/shared/deferred.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { claimControlUiSessionSwitch } from "../../app/interaction-timing.ts";
import { capturePlacementStartupConnection } from "../../app/session-placement-startup.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { SessionProgressCardRefreshAction } from "../../components/session-progress-card.ts";
import { t } from "../../i18n/index.ts";
import { boardProviderCacheKey } from "../../lib/board/provider.ts";
import { focusComposerInput, selectComposerInput } from "../../lib/composer-input.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { sessionPullRequestsForGateway } from "../../lib/session-pull-requests.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { runSessionNavigationIntent } from "../../lib/sessions/navigation-handoff.ts";
import { sessionNavigationTarget } from "../../lib/sessions/route-navigation.ts";
import { resolveUiSelectedSessionAgentId } from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { storeChatComposerMemoryFallback } from "./chat-composer-memory-fallback.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  createDetailsOutputsBinding,
  projectDetailsOutputs,
  type DetailsOutputsBinding,
} from "./chat-details-outputs-binding.ts";
import { refreshChatBranches, retireChatBranchRequests } from "./chat-history-branches.ts";
import {
  chatHistoryRequests,
  getAcceptedChatHistorySession,
  getChatHistoryLoadState,
  isInitialChatHistoryUnavailable,
  setChatError,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { QUEUED_EDIT_RETENTION_CHANGE_EVENT } from "./chat-page-retained-sessions.ts";
import { ChatPaneActiveResources } from "./chat-pane-active-resources.ts";
import { ChatPaneBoard } from "./chat-pane-board.ts";
import type { PaneSessionHandoff } from "./chat-pane-handoff-lifecycle.ts";
import { captureProgressActions } from "./chat-pane-progress-actions.ts";
import { consumePaneSessionHandoff } from "./chat-pane-shared.ts";
import { retirePullRequestRefreshes } from "./chat-pull-request-refresh.ts";
import { stopChatRealtimeTalk } from "./chat-realtime.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { cancelChatModelRecovery, refreshCurrentChatSessionList } from "./chat-session.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { invalidateImageLightbox } from "./chat-state-page.ts";
import { resumeChatMetadata } from "./chat-state-refresh.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import { publishChatWorkContext } from "./chat-work-context.ts";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import { dismissConfirmedActionPopovers } from "./components/chat-message-confirmation-view.tsx";
import {
  clearSessionWorkspacePreviews,
  getSessionWorkspace,
} from "./components/chat-session-workspace-state.ts";
import {
  dismissThreadPortals,
  isThreadPresentationFocused,
  resetTranscriptSession,
} from "./components/chat-thread-interactions.ts";
import { chatDraftForPersistence } from "./input-history.ts";
import { activeQueuedMessageEdit } from "./queued-message-edit.ts";
import { cacheChatSessionSnapshot, readChatSessionSnapshot } from "./session-message-cache.ts";

const COMPOSER_PREFILL_ATTENTION_DURATION_MS = 600;
const COMPOSER_PREFILL_ATTENTION_CLASS = "agent-chat__input--prefill-attention";

type RetainedProgressCard = {
  gatewayScope: object;
  client: ChatPageHost["client"];
  sessionKey: string;
  sessionId: ChatPageHost["currentSessionId"];
  agentId: string | undefined;
  card: ProgressCard;
  lifetime: object | undefined;
  identity: string;
};

export abstract class ChatPaneRetainedPresentation extends ChatPaneBoard {
  readonly activeSessionResources = new ChatPaneActiveResources();

  private detailsOutputsBinding?: DetailsOutputsBinding;

  protected retireDetailsOutputs(): void {
    this.detailsOutputsBinding?.stop();
    this.detailsOutputsBinding = undefined;
  }

  protected captureDetailsOutputs(): ReturnType<typeof projectDetailsOutputs> {
    const state = this.state;
    if (!state || !this.presented || !this.isConnected) {
      this.retireDetailsOutputs();
      return {};
    }
    const workspace = getSessionWorkspace(state);
    const board = this.resolveBoardView();
    const scope = gatewayPresentationScope(this.context.gateway);
    const boardReady =
      this.boardProvider !== undefined || this.boardProviderLease?.provider === board.provider;
    let binding = this.detailsOutputsBinding;
    if (
      !binding ||
      binding.state !== state ||
      binding.workspace !== workspace ||
      binding.provider !== board.provider ||
      binding.boardReady !== boardReady ||
      binding.client !== state.client ||
      binding.connected !== state.connected ||
      binding.sessionId !== state.currentSessionId ||
      binding.scope !== scope
    ) {
      binding?.stop();
      binding = this.detailsOutputsBinding = createDetailsOutputsBinding(
        {
          state: () => this.state,
          gateway: () => this.context.gateway,
          isConnected: () => this.isConnected,
          presented: () => this.presented,
          presentation: () => this.sessionPresentation,
          readBoard: () => this.resolveBoardView(),
          showDashboard: () => this.showDashboard(false),
        },
        state,
        workspace,
        board.provider,
        boardReady,
      );
    }
    return {
      ...projectDetailsOutputs(binding, workspace, board),
      retainOutputs:
        !this.sessionDetailsDeferred &&
        this.secondarySessionReadsReady(this.sessionPresentation === "mobile")
          ? binding.retain
          : undefined,
    };
  }

  override dispose(): void {
    this.retireDetailsOutputs();
    super.dispose();
  }

  readProgressCardScope() {
    const gateway = this.context.gateway;
    const { client, hello } = gateway.snapshot;
    const target = this.initialProgressCardTarget();
    return {
      deferred: this.sessionDetailsDeferred,
      store: this.progressCards,
      target,
      client,
      hello,
      options: {
        admitAutomaticRead: () => {
          const current = this.initialProgressCardTarget();
          return (
            this.isConnected &&
            !this.sessionDetailsDeferred &&
            this.context.gateway === gateway &&
            gateway.snapshot.client === client &&
            gateway.snapshot.hello === hello &&
            current?.sessionKey === target?.sessionKey &&
            current?.agentId === target?.agentId
          );
        },
      },
    };
  }

  cacheProgressCard(
    target: ProgressCardGetParams | undefined,
    card: ProgressCard | null | undefined,
  ) {
    const state = this.state;
    if (!target || card === undefined || !state || !this.ownsChatSnapshot(target)) {
      return;
    }
    const snapshot = readChatSessionSnapshot(state.chatMessagesBySession, state, target);
    if (snapshot && snapshot.progressCard !== card) {
      cacheChatSessionSnapshot(state.chatMessagesBySession, state, target, {
        ...snapshot,
        progressCard: card,
      });
    }
  }
  protected captureProgressCardRefreshAction(): SessionProgressCardRefreshAction | undefined {
    const scope = this.captureConnectionScope();
    if (!scope) {
      return undefined;
    }
    const { state } = scope;
    const sessionKey = state.sessionKey;
    const sessionId = state.currentSessionId;
    const agentId = resolveChatAgentId(state);
    return {
      state: this.progressCardSnapshot.refreshState,
      onRefresh: (card) => {
        if (
          this.isConnectionScopeCurrent(scope) &&
          state.sessionKey === sessionKey &&
          state.currentSessionId === sessionId &&
          resolveChatAgentId(state) === agentId
        ) {
          const target = this.initialProgressCardTarget();
          if (target) {
            this.progressCards.refresh(target, card);
          }
        }
      },
    };
  }

  protected captureProgressCardActions(canWrite: boolean) {
    return captureProgressActions(
      {
        state: () => this.state,
        isConnected: () => this.isConnected,
        presented: () => this.presented,
        gateway: () => this.context.gateway,
        currentCard: () => this.detailsProgressCardPresentation?.card,
        clearSaved: (card) => this.clearSavedProgressCard(card),
        openSettings: () =>
          this.context.navigate("appearance", {
            search: "?from=task-progress",
            hash: "#local.chatShowTaskProgress",
          }),
      },
      canWrite,
    );
  }

  private currentSessionArchived: boolean | undefined;
  private archiveFocusOwned = false;

  protected captureArchivePresentationFocus(): void {
    this.archiveFocusOwned = Boolean(
      this.state &&
      this.isCurrentSessionArchived(this.state) &&
      this.currentSessionArchived === false &&
      isThreadPresentationFocused(this.presentationId, this.element),
    );
  }

  protected retireArchivedPresentation(): void {
    const archived = this.state ? this.isCurrentSessionArchived(this.state) : false;
    if (archived && this.currentSessionArchived === false) {
      dismissThreadPortals(this.presentationId, this.element);
      if (this.archiveFocusOwned) {
        this.transcript.scrollElement?.focus({ preventScroll: true });
      }
    }
    this.currentSessionArchived = archived;
  }

  private retainedQueuedEdit = false;

  get hasQueuedMessageEdit(): boolean {
    return Boolean(this.state?.chatQueuedEdit);
  }

  protected syncQueuedEditRetention(): void {
    const retained = this.hasQueuedMessageEdit;
    if (retained !== this.retainedQueuedEdit) {
      this.retainedQueuedEdit = retained;
      this.element.dispatchEvent(new Event(QUEUED_EDIT_RETENTION_CHANGE_EVENT, { bubbles: true }));
    }
  }

  protected abstract syncActiveBindings(): void;
  protected abstract activateComposerPresentation(): void;

  protected reviewQueuedMessageEdit(pageState: ChatPageHost): void {
    const edit = activeQueuedMessageEdit(pageState);
    if (!edit || this.state !== pageState || !this.isConnected) {
      return;
    }
    const client = pageState.client;
    const target = sessionNavigationTarget({
      context: this.context,
      face: "chat",
      sessionKey: edit.sessionKey,
      agentId: edit.agentId,
      exactKey: true,
    });
    runSessionNavigationIntent(this.element, {
      agentId: edit.agentId,
      face: "chat",
      sessionKey: edit.sessionKey,
      commit: () => {
        if (
          this.state !== pageState ||
          pageState.client !== client ||
          this.context.gateway.snapshot.client !== client ||
          activeQueuedMessageEdit(pageState) !== edit
        ) {
          return false;
        }
        this.onFocusPane?.(this.paneId, "review-edit");
        this.context.navigate("chat", target.options);
        return true;
      },
    });
  }

  private progressPresentationSessionKey: string | undefined;
  private progressPresentationReady = false;
  private hiddenProgressCardScope: object | undefined;
  readonly progressVisibility = {
    hiddenCards: new Map<string, { lifetime: object | undefined; revision: number }>(),
  };
  private retainedProgressCard: RetainedProgressCard | undefined;

  protected get detailsProgressCardPresentation(): RetainedProgressCard | null {
    const state = this.state;
    if (
      !state ||
      !this.presented ||
      this.isCurrentSessionArchived(state) ||
      parseCatalogSessionKey(state.sessionKey)
    ) {
      this.retainedProgressCard = undefined;
      return null;
    }
    const gatewayScope = gatewayPresentationScope(this.context.gateway);
    if (this.hiddenProgressCardScope !== gatewayScope) {
      this.hiddenProgressCardScope = gatewayScope;
      this.progressVisibility.hiddenCards.clear();
    }
    const agentId = resolveUiSelectedSessionAgentId(state);
    const previous = this.retainedProgressCard;
    if (
      previous &&
      (!chatHistoryRequests(state).acceptedHistory ||
        previous.gatewayScope !== gatewayScope ||
        previous.client !== state.client ||
        previous.sessionKey !== state.sessionKey ||
        previous.sessionId !== state.currentSessionId ||
        previous.agentId !== agentId)
    ) {
      this.retainedProgressCard = undefined;
    }
    const progress = this.progressCardSnapshot;
    const card = progress.card;
    const target = this.resolveChatReadTarget();
    if (card && target && (card.markdown?.trim() || card.steps?.length)) {
      this.retainedProgressCard = {
        gatewayScope,
        client: state.client,
        sessionKey: state.sessionKey,
        sessionId: state.currentSessionId,
        agentId,
        card,
        lifetime: progress.lifetime,
        identity: JSON.stringify([target.agentId ?? null, target.sessionKey]),
      };
    } else if (!progress.loading) {
      this.retainedProgressCard = undefined;
    }
    return this.retainedProgressCard ?? null;
  }

  protected get showTaskProgress(): boolean {
    return this.state?.settings.chatShowTaskProgress !== false;
  }

  protected get detailsProgressCardError() {
    return this.progressCardSnapshot.error;
  }

  protected get progressCardPresentation() {
    const presented = this.detailsProgressCardPresentation;
    if (!this.showTaskProgress) {
      return null;
    }
    if (!presented) {
      return null;
    }
    const hidden = this.progressVisibility.hiddenCards.get(presented.identity);
    if (!hidden) {
      return presented;
    }
    if (
      hidden.lifetime
        ? hidden.lifetime === presented.lifetime
        : hidden.revision === presented.card.revision
    ) {
      return null;
    }
    this.progressVisibility.hiddenCards.delete(presented.identity);
    return presented;
  }

  protected readonly clearSavedProgressCard = (card: ProgressCard): void => {
    const target = this.initialProgressCardTarget();
    if (!target) {
      return;
    }
    void this.progressCards
      .dismiss(target, card)
      .catch(() => showToast({ severity: "error", message: t("sessionProgressCard.clearFailed") }));
  };

  protected hideProgressCard(rendered: RetainedProgressCard, card: ProgressCard): void {
    const presented = this.progressCardPresentation;
    if (
      !presented ||
      rendered.card !== card ||
      presented.gatewayScope !== rendered.gatewayScope ||
      presented.client !== rendered.client ||
      presented.identity !== rendered.identity ||
      presented.sessionId !== rendered.sessionId ||
      presented.lifetime !== rendered.lifetime ||
      presented.card.revision !== card.revision
    ) {
      return;
    }
    this.progressVisibility.hiddenCards = new Map(this.progressVisibility.hiddenCards).set(
      presented.identity,
      { lifetime: presented.lifetime, revision: card.revision },
    );
  }

  protected override initialProgressCardTarget() {
    const state = this.state;
    if (
      !state ||
      !this.presented ||
      !this.presentation.documentVisible ||
      this.isCurrentSessionArchived(state) ||
      parseCatalogSessionKey(state.sessionKey) ||
      (!this.transcriptReady && !state.currentSessionId && !getAcceptedChatHistorySession(state))
    ) {
      return undefined;
    }
    return this.resolveChatReadTarget();
  }

  protected get progressCardInitialLoading(): boolean {
    return this.showTaskProgress && this.detailsProgressCardInitialLoading;
  }

  protected get detailsProgressCardInitialLoading(): boolean {
    const state = this.state;
    if (!state) {
      return false;
    }
    if (this.progressPresentationSessionKey !== state.sessionKey) {
      this.progressPresentationSessionKey = state.sessionKey;
      this.progressPresentationReady = false;
    }
    const progress = this.progressCardSnapshot;
    if (!progress.loading || this.progressPresentationReady) {
      return false;
    }
    const phase = this.context.gateway.snapshot.phase;
    if (
      !this.isCurrentSessionArchived(state) &&
      !parseCatalogSessionKey(state.sessionKey) &&
      getChatHistoryLoadState(state).phase !== "failed"
    ) {
      if (phase === "connecting" || phase === "starting") {
        return true;
      }
      if (
        state.connected &&
        (!this.presented ||
          !this.presentation.documentVisible ||
          (!this.transcriptReady && !getAcceptedChatHistorySession(state)) ||
          (this.initialProgressCardTarget() && progress.loading && !progress.error))
      ) {
        return true;
      }
    }
    this.progressPresentationReady = true;
    return false;
  }

  protected clearComposerPrefillAttention(): void {
    if (this.composerPrefillAttentionTimer !== null) {
      window.clearTimeout(this.composerPrefillAttentionTimer);
      this.composerPrefillAttentionTimer = null;
    }
    this.composerPrefillAttentionTarget?.classList.remove(COMPOSER_PREFILL_ATTENTION_CLASS);
    this.composerPrefillAttentionTarget = null;
  }

  protected showComposerPrefillAttention(input?: HTMLElement | null): void {
    if (!input) {
      return;
    }
    this.clearComposerPrefillAttention();
    void input.offsetWidth;
    input.classList.add(COMPOSER_PREFILL_ATTENTION_CLASS);
    this.composerPrefillAttentionTarget = input;
    this.composerPrefillAttentionTimer = window.setTimeout(() => {
      if (this.composerPrefillAttentionTarget === input) {
        this.clearComposerPrefillAttention();
      }
    }, COMPOSER_PREFILL_ATTENTION_DURATION_MS);
  }

  protected confirmConversationReset(): Promise<boolean> {
    const board = this.resolveBoardView();
    const scopeKey = boardProviderCacheKey(this.resolveBoardConversation());
    const pending = this.resetConfirmation.pending;
    if (pending && pending.scopeKey !== scopeKey) {
      this.settleResetConfirmation(false);
    }
    if (!board.hasBoard) {
      return Promise.resolve(true);
    }
    if (this.resetConfirmation.pending) {
      return this.resetConfirmation.pending.promise;
    }
    const { promise, resolve } = createDeferredCore<boolean>();
    this.resetConfirmation.pending = { scopeKey, promise, resolve };
    return promise;
  }

  protected cancelResetConfirmationForSessionChange(): void {
    const pending = this.resetConfirmation.pending;
    if (pending && pending.scopeKey !== boardProviderCacheKey(this.resolveBoardConversation())) {
      this.settleResetConfirmation(false);
    }
  }

  protected settleResetConfirmation(confirmed: boolean): void {
    const pending = this.resetConfirmation.pending;
    if (!pending) {
      return;
    }
    this.resetConfirmation.pending = undefined;
    pending.resolve(confirmed);
  }

  protected renderResetConfirmation() {
    if (!this.resetConfirmation.pending) {
      return null;
    }
    return { onResolve: (confirmed: boolean) => this.settleResetConfirmation(confirmed) };
  }

  protected override activeChanged(active: boolean): void {
    if (!this.isConnected) {
      return;
    }
    this.syncActiveBindings();
    if (active) {
      this.activateComposerPresentation();
    }
    if (active && this.presented && this.state?.chatQueue.length) {
      void refreshCurrentChatSessionList(this.state).catch(() => undefined);
      void resumeStoredChatOutboxes(this.state);
    }
    this.transcriptAnnouncement?.setAttribute("aria-live", active ? "polite" : "off");
  }

  protected catchUpPresentedRun(
    state: ChatPageHost,
    row: ReturnType<typeof selectedChatSessionRow>,
  ): void {
    if (
      state.connected &&
      this.resolveChatReadTarget() &&
      (state.chatRunId ||
        row?.hasActiveRun ||
        (row?.lastRunId && row.lastRunId !== getAcceptedChatHistorySession(state)?.lastRunId))
    ) {
      void loadChatHistory(state, { deferBranches: true, reconcileBeforeSend: true });
    }
  }

  protected override presentedChanged(presented: boolean): void {
    if (!presented) {
      this.publication.binding?.sync(null);
      this.retireDetailsOutputs();
      this.retireHeaderSessionMutations();
      this.dashboardPresentationActivation = undefined;
      this.retainedProgressCard = undefined;
      this.forgetMobilePresentation();
      this.activeSessionResources.sync(null);
      if (this.state) {
        cancelChatModelRecovery(this.state);
      }
      if (this.context) {
        publishChatWorkContext(this.context, this);
      }
    }
    if (!this.isConnected) {
      return;
    }
    if (presented) {
      this.resumeTranscriptReads();
      this.consumeSessionHandoff(this.sessionKey);
      this.activateComposerPresentation();
      this.syncActiveBindings();
      const state = this.state;
      if (state) {
        this.unreadPatchGuard.beginActivation(state.sessionKey);
        resumeChatMetadata(state);
      }
      const deferredHydrationActive = this.resumeDeferredSessionHydration();
      if (state && !deferredHydrationActive) {
        const row = selectedChatSessionRow(state);
        this.markSessionRead(row);
        this.catchUpPresentedRun(state, row);
        void refreshChatBranches(state, { ifStale: true });
      }
      this.refreshSwarmRoster();
      void this.refreshSessionPullRequests();
      return;
    }
    if (this.state) {
      retireChatBranchRequests(this.state);
      retirePullRequestRefreshes(this.state);
    }
    this.swarm.hydrator?.dispose();
    this.swarm.hydrator = null;
    this.retireTranscriptReads(true);
    sessionPullRequestsForGateway(this.context.gateway).unwatch(this);
    this.syncActiveBindings();
    this.clearComposerPrefillAttention();
    this.settleResetConfirmation(false);
    this.cancelHeaderRename();
    this.retireHeaderSessionDrafts();
    dismissConfirmedActionPopovers(this.element);
    resetTranscriptSession(this.presentationId, this.element);
    const state = this.state;
    if (state) {
      stopChatRealtimeTalk(state);
      invalidateImageLightbox(state);
      state.sidebarContent = null;
      clearSessionWorkspacePreviews(state);
    }
    this.transcriptAnnouncement?.setAttribute("aria-live", "off");
  }

  public settleSessionSwitch(): void {
    const state = this.state;
    if (!state || !this.presented) {
      return;
    }
    const load = getChatHistoryLoadState(state);
    if (load.phase !== "committed" && load.phase !== "failed" && load.phase !== "in-flight") {
      return;
    }
    const timing = claimControlUiSessionSwitch();
    if (!timing) {
      return;
    }
    const settle = () => {
      const shown = getChatHistoryLoadState(state);
      const outcome =
        shown.phase === "committed" ? "ok" : shown.phase === "failed" ? shown.outcome : null;
      if (outcome) {
        timing.finish(outcome);
      } else {
        timing.cancel();
      }
    };
    if (load.phase === "in-flight") {
      void load.promise.then(settle, settle);
    } else {
      settle();
    }
  }

  public prepareForEviction(): void {
    const state = this.state;
    if (!state?.sessionKey) {
      return;
    }
    const persistResult = this.chatState.composerPersistence.persistForRouteSwitchResult();
    if (persistResult.status === "storage-failed") {
      const scope = this.chatState.composerPersistence.scopeForRouteSwitch();
      if (scope) {
        const draft = chatDraftForPersistence(state);
        storeChatComposerMemoryFallback(state, scope, {
          message: draft.chatMessage,
          mentions: draft.chatMentions,
          goalMode: state.chatGoalDraftMode,
          replyTarget: state.chatReplyTarget,
          attachments: state.chatAttachments,
          draftRetry: persistResult,
        });
      }
    }
  }

  protected takeSessionHandoff(sessionKey: string): PaneSessionHandoff | null {
    return consumePaneSessionHandoff(this.context, this.paneId, sessionKey);
  }

  protected consumeSessionHandoff(sessionKey: string): void {
    if (!this.state || !sessionKey) {
      return;
    }
    const handoff = this.takeSessionHandoff(sessionKey);
    if (handoff) {
      this.applySessionHandoff(sessionKey, handoff);
    }
  }

  protected applySessionHandoff(sessionKey: string, handoff: PaneSessionHandoff): void {
    const state = this.state;
    if (!state) {
      return;
    }
    if (handoff.composerFallbacks) {
      state.chatComposerFallbackByScope = handoff.composerFallbacks;
    }
    if (!handoff.keepComposer) {
      state.chatAttachments = [...handoff.attachments];
      state.chatGoalDraftMode = handoff.goalMode ?? null;
      state.chatReplyTarget = handoff.replyTarget ?? null;
      state.handleChatDraftChange(handoff.draft, handoff.mentions ?? []);
      state.composerDraftChanged?.();
    }
    if (handoff.editorAttachmentsIncomplete) {
      this.showIncompleteEditorRestore();
    }
    if (handoff.focus) {
      void this.awaitDomCommit().then(() => {
        if (
          this.state !== state ||
          state.sessionKey !== sessionKey ||
          !this.active ||
          !this.isConnected ||
          (!handoff.keepComposer && state.chatMessage !== handoff.draft)
        ) {
          return;
        }
        const input = getChatComposerState(this.presentationId).composerTextarea;
        focusComposerInput(input, { preventScroll: true });
        const end = state.chatMessage.length;
        selectComposerInput(input, end, end);
      });
    }
    if (handoff.dictate) {
      void this.awaitDomCommit().then(() => {
        if (
          this.state === state &&
          state.sessionKey === sessionKey &&
          this.active &&
          this.isConnected
        ) {
          getChatComposerState(this.presentationId).dictation?.startDirect();
        }
      });
    }
    if (handoff.send) {
      const submission = typeof handoff.send === "object" ? handoff.send : undefined;
      const gateway = this.context.gateway;
      const submissionIsCurrent = submission
        ? capturePlacementStartupConnection(gateway, {
            gatewayUrl: gateway.connection.gatewayUrl,
            recoveryScope: gateway.snapshot.client?.recoveryScope || undefined,
          })
        : undefined;
      const composer = getChatComposerState(this.presentationId);
      const editRevision = composer.editRevision;
      queueMicrotask(() => {
        if (this.state !== state || state.sessionKey !== sessionKey) {
          return;
        }
        const connectionIsCurrent = submissionIsCurrent ?? captureChatConnectionOwner(state);
        const sessions = state.sessions;
        const attachments = state.chatAttachments;
        const mentions = state.chatMentions;
        const goalMode = state.chatGoalDraftMode;
        const replyTarget = state.chatReplyTarget;
        const presentationOwner = this.headerOutcomeOwner;
        const isCurrent = () =>
          this.state === state &&
          state.sessionKey === sessionKey &&
          connectionIsCurrent() &&
          state.sessions === sessions &&
          (submission !== undefined ||
            (this.isConnected &&
              this.active &&
              this.ownsHeaderOutcome(presentationOwner) &&
              composer.editRevision === editRevision &&
              state.chatMessage === handoff.draft &&
              state.chatAttachments === attachments &&
              state.chatMentions === mentions &&
              state.chatGoalDraftMode === goalMode &&
              state.chatReplyTarget === replyTarget));
        if (!isCurrent()) {
          return;
        }
        const load = getChatHistoryLoadState(state);
        const ready = submission
          ? Promise.resolve()
          : load.phase === "in-flight"
            ? load.promise
            : load.phase === "idle" && isInitialChatHistoryUnavailable(state)
              ? loadChatHistory(state, { startup: true, deferBranches: true })
              : Promise.resolve();
        void ready
          .then(async () => {
            if (isCurrent()) {
              if (submission) {
                const { sendCapturedChatSessionMessage } = await retryControlUiImport(
                  () => import("./chat-pane-session-operations.runtime.ts"),
                );
                if (!isCurrent()) {
                  return undefined;
                }
                return sendCapturedChatSessionMessage({
                  state,
                  text: submission.text,
                  submittedAttachments: submission.attachments,
                });
              }
              if (!isInitialChatHistoryUnavailable(state)) {
                return state.handleSendChat();
              }
            }
            return undefined;
          })
          .catch((error: unknown) => {
            if (isCurrent()) {
              setChatError(state, formatUiError(error));
            }
          });
      });
    }
  }
}
