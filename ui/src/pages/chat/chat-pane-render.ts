import { merge } from "solid-js";
import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import {
  canSuggestInSession,
  hasOperatorAdminAccess,
  hasOperatorWriteAccess,
} from "../../app/operator-access.ts";
import { patchSettings } from "../../app/settings.ts";
import { readPresenceEntries, resolveCurrentSelfUser } from "../../app/user-profile.ts";
import { navigateMarkdownSession } from "../../components/markdown-session-links.ts";
import { personActivityRouting } from "../../components/person-activity-link.ts";
import { t } from "../../i18n/index.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { formatChatSelectionQuote } from "../../lib/chat/chat-selection-quote.ts";
import {
  canCallGatewayMethod,
  canPresentGatewayMethod,
  isGatewayMethodAdvertised,
} from "../../lib/gateway-methods.ts";
import {
  pickFreshestObserverDigest,
  projectSessionObserverDigest,
  resolveChatPaneObserverRunId,
} from "../../lib/observer-digest.ts";
import { hasSessionPresenceViewers } from "../../lib/presence-users.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import {
  resolveStoredUiConversationIdentity,
  resolveUiConfiguredMainKey,
  scopedSessionArtifactKey,
} from "../../lib/sessions/session-key.ts";
import { navigateToModelProvider } from "../model-providers/navigation.ts";
import { isChatBubbleMode } from "./chat-bubble-mode.ts";
import { bindChatGoalActions, chatGoalPending, submitChatGoalDraft } from "./chat-goals.ts";
import { chatHistoryOlderSelector } from "./chat-history-request.ts";
import { chatHistoryRequests, isInitialChatHistoryUnavailable } from "./chat-history-state.ts";
import { resolveChatModelSetup } from "./chat-model-setup.ts";
import { findAdvancingChatInput } from "./chat-outbox-drain.ts";
import { chatOutboxPaneBinding } from "./chat-outbox-owner.ts";
import { ChatPaneLayoutRender } from "./chat-pane-layout-render.ts";
import { synchronizeChatPanePublication, syncPublicationTasks } from "./chat-pane-publication.ts";
import { createChatPaneResourceProps } from "./chat-pane-resource-presentation.ts";
import {
  createChatPaneQueuedEditProps,
  createChatPaneSessionActionCallbacks,
  createChatPanePendingInputControls,
  readChatPaneRouteMutationAccess,
  renderChatPaneComposerControls,
} from "./chat-pane-session-controls.ts";
import {
  createSidebarFullMessageLoader,
  resolveSidebarLayoutForBoard,
} from "./chat-pane-sidebar-layout.ts";
import {
  chatSubmitState,
  createChatPaneSendActions,
  dismissChatError,
  resolveChatPaneFollowUpMode,
  waitsBehindQuestion,
} from "./chat-pane-state.ts";
import type { ChatProviderReviewOwner } from "./chat-provider-review-controller.tsx";
import { createChatQuestionActions } from "./chat-question-actions.ts";
import { parkedChatQueueRows } from "./chat-queue-pause.ts";
import { dismissRealtimeTalkError } from "./chat-realtime.ts";
import { activeChatRunStartupStatus } from "./chat-run-startup.ts";
import { canSteerSessionTurn } from "./chat-send-queue-state.ts";
import { chatSendPendingReason } from "./chat-send-support.ts";
import { readChatSessionCommands, refreshChatCommands } from "./chat-session-commands.ts";
import { readChatModelCatalogState } from "./chat-state-refresh.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import type { ChatProps } from "./chat-view.tsx";
import { sessionWorkspaceFileLinkProps } from "./components/chat-session-workspace.ts";
import type { ComposerDictationRecoveryTarget } from "./composer-dictation-recovery.ts";
import { isIncognitoComposerScope } from "./composer-persistence-state.ts";
import { QUEUED_MESSAGE_EDIT_CONFLICT_ERROR } from "./queued-message-edit.ts";
import {
  chatFailureRunId,
  hasAbortableSessionRun,
  hasDirectSessionRun,
  isChatStopping,
} from "./run-lifecycle.ts";
import { lockChatScroll, scheduleChatScroll } from "./scroll.ts";
import { resolveChatProjectionRunId } from "./tool-stream-snapshot.ts";
import { workspaceResultConflictFromPlacement } from "./workspace-conflict.ts";

registerChatSessionEnglish();

const emptyTranscriptItems: [] = [];

export class ChatPaneRuntime extends ChatPaneLayoutRender {
  private readonly resourceProps = createChatPaneResourceProps();
  private publishedQueuedEditId?: string;

  protected override syncQueuedEditRetention(): void {
    super.syncQueuedEditRetention();
    const state = this.state;
    if (state && state.chatQueuedEdit?.id !== this.publishedQueuedEditId) {
      const previous = this.publishedQueuedEditId;
      this.publishedQueuedEditId = state.chatQueuedEdit?.id;
      chatOutboxPaneBinding(state)?.owner.publishEditEligibility(state, previous);
    }
  }

  render(
    readProviderReview?: () => ChatProviderReviewOwner | undefined,
    readRealtimeTalkConversation?: ChatProps["readRealtimeTalkConversation"],
    retryTimer?: ChatProps["retryTimer"],
  ) {
    const state = this.state;
    if (!state) {
      return { layout: null, capabilityDialogs: undefined, providerReviewSource: undefined };
    }
    const selectionConnectionGeneration = this.connectionGeneration;
    const selectedSession = selectedChatSessionRow(state);
    const prTarget = this.repository.target;
    const worktreePrs =
      selectedSession?.worktree &&
      prTarget?.key === scopedSessionArtifactKey(selectedSession.key, selectedSession.agentId)
        ? prTarget.store.get(prTarget.key)
        : undefined;
    const providerPaused = Boolean(selectedSession?.providerReview);
    const childRoster = this.projectChildRoster(this.resolveChatReadTarget());
    const isHomeDock = this.inputRegion === "dock" && !this.subagentReader;
    const progressPresentation = this.progressCardPresentation;
    const cachedSessionStatePending = Boolean(this.cachedSessionStatePending());
    const cachedSession = cachedSessionStatePending ? this.cachedSessionState() : undefined;
    const selectedSessionArchived = cachedSession?.archived ?? this.isCurrentSessionArchived(state);
    const mutationAccess = readChatPaneRouteMutationAccess(
      this.context.gateway.snapshot,
      state,
      selectedSession,
    );
    const observerDigest = pickFreshestObserverDigest(
      state.observerDigest,
      projectSessionObserverDigest(
        selectedSession?.key ?? state.sessionKey,
        selectedSession?.observerDigest,
      ),
    );
    const observerRunId = resolveChatPaneObserverRunId({
      localRunId: state.chatRunId,
      session: selectedSession,
      digest: observerDigest,
    });
    const workspaceConflict = workspaceResultConflictFromPlacement(selectedSession?.placement);
    const placement = selectedSession?.placement;
    const visibleWorkspaceConflict =
      workspaceConflict &&
      this.workspaceConflicts.dismissedRefs.get(selectedSession?.key ?? state.sessionKey) !==
        workspaceConflict.stagedResultRef
        ? workspaceConflict
        : undefined;
    const board = this.resolveBoardView();
    const currentAgentId = resolveChatAgentId(state);
    const isCurrentAgent = () =>
      this.state === state &&
      this.connectionGeneration === selectionConnectionGeneration &&
      resolveChatAgentId(state) === currentAgentId;
    this.composerCapabilities?.synchronize(state, currentAgentId);
    const catalogKey = parseCatalogSessionKey(state.sessionKey);
    const catalog = catalogKey !== null;
    const selectedAgent = this.context.agents.state.agentsList?.agents.find(
      (agent) => agent.id === currentAgentId,
    );
    const onProviderSettings = (provider: string) =>
      navigateToModelProvider(this.context, currentAgentId, provider);
    const onModelSetup = (provider?: string) =>
      navigateToModelProvider(this.context, currentAgentId, provider, { connect: true });
    const { modelSetupRequired, modelUnavailableBanner, requiredReason } = resolveChatModelSetup({
      activeSession: selectedSession,
      chatModelCatalog: state.chatModelCatalog,
      modelOverrides: state.sessions.state.modelOverrides,
      sessionKey: state.sessionKey,
      sessionsResult: state.sessionsResult,
      catalog,
      connected: state.connected,
      selectedAgent,
      modelCatalogState: readChatModelCatalogState(state),
      modelAuthStatusResult: state.modelAuthStatusResult,
      onSetup: onModelSetup,
      onOpenModels: (provider) =>
        provider ? onProviderSettings(provider) : this.context.navigate("model-providers"),
    });
    const placementStartup = this.context.placementStartup.get(state.sessionKey);
    const pendingReason = chatSendPendingReason(state, state.sessionKey, placementStartup !== null);
    const runActive = hasDirectSessionRun(state);
    const sessionParticipationBlocked = this.sessionParticipationTracker.resolve({
      catalog,
      listLoading: state.sessionsLoading,
      sessionKey: `${currentAgentId ?? ""}\0${state.sessionKey}`,
      session: cachedSession ?? selectedSession,
    });
    const gatewaySnapshot = this.context.gateway.snapshot;
    const mainKey = resolveUiConfiguredMainKey({
      agentsList: this.context.agents.state.agentsList,
      hello: gatewaySnapshot.hello,
    });
    const placementComposer = this.placementComposerPresentation(
      selectedSession,
      placementStartup !== null,
    );
    const multiIdentity = this.hasMultipleIdentities();
    const catalogReason = this.catalogComposerReason(catalogKey);
    const gatewayScope = gatewayPresentationScope(this.context.gateway);
    const selfUser = resolveCurrentSelfUser({
      snapshotUser:
        gatewaySnapshot.selfUser === undefined
          ? (gatewayScope.displayUser ?? undefined)
          : gatewaySnapshot.selfUser,
      presenceEntries: readPresenceEntries(this.presence.snapshot),
      presenceInstanceId: gatewaySnapshot.client?.instanceId,
    });
    const selfProfileId = selfUser?.identity?.type === "profile" ? selfUser.identity.id : null;
    const userPresentation = {
      userId:
        selfProfileId ??
        (gatewaySnapshot.selfUser === null
          ? null
          : (this.context.sessions.presentation.profileId ?? null)),
      ownerChannelSenders: selfUser?.ownerChannelSenders,
      userName: selfUser?.name ?? state.userName,
      userAvatar: selfUser?.avatarUrl ?? state.userAvatar,
      channelAvatar: selectedSession ?? undefined,
    };
    const projectionRunId = resolveChatProjectionRunId({
      localRunId: state.chatRunId,
      activeRunIds: selectedSession?.activeRunIds,
      queue: state.chatQueue,
    });
    const historyHasMore = catalogKey
      ? Boolean(this.history.catalogCursor)
      : chatHistoryOlderSelector(state) !== null;
    const canAbortRun =
      Boolean(state.chatRunId) || (cachedSession?.runActive ?? hasAbortableSessionRun(state));
    const sessionActionCallbacks = createChatPaneSessionActionCallbacks({
      getSnapshot: () => this.context.gateway.snapshot,
      state,
      sessionParticipationBlocked,
      onDenied: (reason) => this.publishHeaderError(reason, undefined, true),
      onRewind: (entryId) => this.rewindToMessage(entryId),
      onFork: (entryId) => this.forkFromMessage(entryId),
    });
    const setReply = (target: ChatProps["replyTarget"]) => {
      state.chatReplyTarget = target;
      state.composerDraftChanged?.();
    };
    const composerControls = catalogKey
      ? undefined
      : renderChatPaneComposerControls({
          state,
          selectedSession,
          cachedSessionStatePending,
          agentDefaultModel: selectedAgent?.model?.primary,
          modelAccess: mutationAccess.model,
          effortAccess: mutationAccess.effort,
          contextWindowAccess: mutationAccess.contextWindow,
          permissionAccess: mutationAccess.permission,
          canSelectFull: hasOperatorAdminAccess(gatewaySnapshot.hello?.auth ?? null),
          onModelSetup,
          onProviderSettings,
          navigate: this.context.navigate,
        });
    const messages = catalog ? this.history.catalogMessages : state.chatMessages;
    const publicationScope = this.captureConnectionScope();
    const readPublicationRow = () => {
      const row = selectedChatSessionRow(state);
      return (
        row && {
          ...row,
          agentId: row.agentId ?? resolveChatAgentId(state) ?? undefined,
          archived: this.isCurrentSessionArchived(state),
        }
      );
    };
    const publicationPresentation = {
      publications: this.context.sessions.githubPublication,
      gatewaySnapshot,
      isScopeCurrent: publicationScope
        ? () => this.isConnectionScopeCurrent(publicationScope)
        : undefined,
      isPresented: () => this.presented && !this.sessionDetailsDeferred,
      participationBlocked: sessionParticipationBlocked,
    };
    const publicationRunActive = hasAbortableSessionRun(state);
    const runEnded = this.publicationRunActive && !publicationRunActive;
    this.publicationRunActive = publicationRunActive;
    synchronizeChatPanePublication({
      ...publicationPresentation,
      holder: this.publication,
      readRow: readPublicationRow,
      runActive: publicationRunActive,
      workspaceConflict: Boolean(workspaceConflict),
    });
    const readTaskRows = () => this.swarm.hydrator?.rows ?? [];
    syncPublicationTasks(this.publicationTasks, readTaskRows, publicationPresentation, runEnded);
    const sessionDisabledBanner = this.sessionDisabledBanner({
      catalogDisabledReason: catalogReason?.text ?? null,
      onModelSetup: modelSetupRequired ? onModelSetup : undefined,
      selectedSessionArchived,
      selectedSessionId: selectedSession?.sessionId?.trim() || undefined,
      selectedSession,
      parentSessionTitle: this.displayedParentSession(selectedSession)?.title,
      sessionKey: state.sessionKey,
      unarchiveAccess: mutationAccess.unarchive,
      cached: cachedSession?.unarchiveAllowed === true,
    });
    const initialHistoryUnavailable = !catalogKey && isInitialChatHistoryUnavailable(state);
    const catalogCanContinue = this.history.catalogSession?.canContinue === true;
    const hasWriteScope = hasOperatorWriteAccess(gatewaySnapshot.hello?.auth ?? null);
    const suggestionViewer = canSuggestInSession(gatewaySnapshot, selectedSession, {
      multiIdentity,
      archived: selectedSessionArchived,
    });
    const route = this.catalogAccess.route;
    const composerAccess = catalogKey
      ? route &&
        route.catalogId === catalogKey.catalogId &&
        route.hello === gatewaySnapshot.hello &&
        route.generation === this.connectionGeneration
        ? Boolean(route.methods.continue)
        : hasWriteScope
      : hasWriteScope || mutationAccess.composeScope.allowed || suggestionViewer;
    const nativeConversation = !catalog && !suggestionViewer;
    const dictationSessionKey = state.sessionKey;
    const dictationSessionId = state.currentSessionId || selectedSession?.sessionId;
    const dictationScope = resolveStoredUiConversationIdentity(state, dictationSessionKey);
    const dictationEligible = () =>
      this.state === state &&
      this.active &&
      this.presented &&
      state.sessionKey === dictationSessionKey &&
      (state.currentSessionId || selectedChatSessionRow(state)?.sessionId) === dictationSessionId &&
      !isIncognitoComposerScope(state, dictationScope);
    const persistence = this.chatState.composerPersistence;
    const dictationRecovery: ComposerDictationRecoveryTarget | undefined =
      nativeConversation &&
      dictationSessionId &&
      !selectedSession?.incognito &&
      !selectedSessionArchived &&
      state.client?.auth?.recoveryScope &&
      state.client.recoveryScopeReady &&
      isGatewayMethodAdvertised(gatewaySnapshot, "talk.dictation.recovery") === true &&
      dictationEligible()
        ? persistence.dictationRecovery(dictationSessionId, dictationEligible)
        : undefined;
    const disabledReason = nativeConversation
      ? (selectedSession?.sendDisabledReason ??
        (sessionParticipationBlocked ? t("chat.sessionSharing.readOnlyNotice") : null))
      : null;
    const queueAvailable =
      sessionDisabledBanner?.kind !== "composer-replacement" &&
      (catalog
        ? catalogCanContinue
        : !disabledReason && !(selectedSessionArchived || placementComposer.blocksSend));
    const available = queueAvailable && !providerPaused;
    const canWriteProgressCard = state.connected && !sessionParticipationBlocked && hasWriteScope;
    const typingEnabled =
      multiIdentity &&
      composerAccess &&
      !catalog &&
      isGatewayMethodAdvertised(gatewaySnapshot, "session.typing") === true &&
      hasSessionPresenceViewers(
        this.presence.snapshot,
        gatewaySnapshot.selfUser,
        gatewaySnapshot.client?.instanceId,
        state.sessionKey,
      );
    const blockingComposerReason =
      catalogReason?.text ??
      (!composerAccess ? t("chat.sessionSharing.scopeReadOnlyNotice") : null) ??
      disabledReason ??
      placementComposer.busyMessage ??
      (placementComposer.state.kind === "failed" && !placementComposer.state.recoveryAction
        ? (placementComposer.failedUnavailableMessage ?? null)
        : null);
    const offlinePendingReason = state.connected ? null : pendingReason;
    const composerAvailability = {
      canCompose: composerAccess && available,
      canSend: composerAccess && available,
      modelRequiredReason: catalog || suggestionViewer ? undefined : requiredReason,
      disabledReason: blockingComposerReason ?? offlinePendingReason,
      disabledReasonExpandable: blockingComposerReason === null && offlinePendingReason !== null,
      disabledReasonTone:
        !composerAccess ||
        disabledReason ||
        placementComposer.busyMessage ||
        (sessionParticipationBlocked && !suggestionViewer)
          ? ("info" as const)
          : ("danger" as const),
      disabledReasonBusy: placementComposer.busyMessage !== null,
      disabledBanner:
        sessionDisabledBanner ?? placementComposer.disabledBanner ?? modelUnavailableBanner,
      ...chatSubmitState(state, initialHistoryUnavailable, nativeConversation, selectedSession),
    };
    const mentionsUnsupported = !nativeConversation || selectedSession?.incognito || !selfProfileId;
    const conversationAttention = this.projectConversationAttention(
      state,
      currentAgentId,
      !catalogKey && !sessionParticipationBlocked,
    );
    const detailsProgressRefresh =
      canWriteProgressCard &&
      composerAvailability.canSend &&
      nativeConversation &&
      this.detailsProgressCardPresentation
        ? this.captureProgressCardRefreshAction()
        : undefined;
    const pendingControls = createChatPanePendingInputControls(
      mutationAccess,
      cachedSession ?? selectedSession,
      { nativeConversation, participationBlocked: sessionParticipationBlocked },
    );
    const mode = resolveChatPaneFollowUpMode(
      state,
      selectedSession,
      this.context.runtimeConfig.state,
    );
    const activeRunIds = selectedSession?.activeRunIds;
    const steersPastQuestion =
      pendingControls.canSteerNow &&
      waitsBehindQuestion(
        mode,
        conversationAttention.gatewayQuestionPrompts,
        projectionRunId ?? (activeRunIds?.length === 1 ? activeRunIds[0] : undefined),
      );
    state.chatFollowUpMode =
      state.connected && !pendingControls.canSteerNow && mode === "steer" ? "followup" : mode;
    const queuedEdit = createChatPaneQueuedEditProps(
      state,
      sessionParticipationBlocked || !composerAccess || !queueAvailable,
      nativeConversation && mutationAccess.composeScope.allowed && composerAvailability.canSend,
      providerPaused,
    );
    const props: ChatProps = {
      ...pendingControls,
      applicationContext: this.context,
      registerBrowserAnnotationFocus: this.registerBrowserAnnotationFocus,
      transcript: this.transcript,
      // Cached rows awaiting their first history commit are a restored frame: paint them now.
      // A new session's own first turn is not restored; it keeps its arrival motion.
      restoring:
        Boolean(cachedSession) ||
        (!catalogKey &&
          !state.chatSubmissions?.readInitial(
            state.sessionKey,
            state.client,
            state.currentSessionId,
          ) &&
          state.chatMessages.length > 0 &&
          !chatHistoryRequests(state).acceptedHistory),
      onTranscriptAnnouncementRef: this.registerTranscriptAnnouncement,
      onComposerShellRef: this.registerComposerShell,
      onComposerFloatRef: this.registerComposerFloat,
      onActivityPillsLayout: this.onActivityPillsLayout,
      onScrollPortRef: this.mobileScrollFades.register,
      paneId: this.presentationId,
      ownsComposer: this.active && this.presented,
      sessionKey: state.sessionKey,
      announceTranscript: this.active && this.presented,
      showThinking: state.settings.chatShowThinking,
      showToolCalls: state.settings.chatShowToolCalls,
      persistCommentary: state.settings.chatPersistCommentary !== false,
      loading: catalogKey
        ? this.history.catalogLoading
        : (!state.connected && !state.currentSessionId) ||
          state.chatLoading ||
          (!runActive && pendingReason !== null && placementStartup === null),
      routeLoadingSkeleton: this.routeLoadingSkeleton && initialHistoryUnavailable,
      sending: state.chatSending || this.collaboration.addOperation !== undefined,
      placementStartup: placementStartup ?? placementComposer.startup,
      guestWelcome: this.context.guestWelcome,
      onNewSideChat: this.sideChatBehindAction(),
      onRetrySessionPlacementStartup: placementStartup?.retryable
        ? this.retrySessionPlacementStartup
        : undefined,
      onDiscardSessionPlacementStartup: placementStartup?.initialTurn
        ? this.discardSessionPlacementStartup
        : undefined,
      canAbort: !sessionParticipationBlocked && canAbortRun,
      stopping: isChatStopping(state),
      onCancelScheduledRetry: !canAbortRun && retryTimer?.runId ? retryTimer.cancel : undefined,
      runActive,
      runStatus: state.chatRunStatus,
      startupStatus: activeChatRunStartupStatus(state.chatRunStartup),
      environmentStartStatus:
        placement?.state === "provisioning" ? placement.startStatus : undefined,
      waitingApproval: state.waitingApprovalStatuses.size > 0,
      compactionStatus: state.compactionStatus,
      fallbackStatus: isHomeDock ? null : state.fallbackStatus,
      providerPolicyNotice: catalogKey ? null : state.providerPolicyNotice,
      readProviderReview,
      hideComposerSessionCards: isHomeDock,
      progressCard: progressPresentation?.card ?? null,
      progressCardIdentity: progressPresentation?.identity,
      progressCardLifetime: progressPresentation?.lifetime,
      gatewayScope,
      progressCardInitialLoading: this.progressCardInitialLoading,
      progressCardRefresh: progressPresentation ? detailsProgressRefresh : undefined,
      collapseTaskProgress: state.settings.chatCollapseTaskProgress === true,
      ...this.captureProgressCardActions(canWriteProgressCard),
      get readingHistory() {
        return state.chatReadingHistory;
      },
      onProgressManipulate: () => lockChatScroll(state),
      onDismissProgressCard: progressPresentation
        ? this.hideProgressCard.bind(this, progressPresentation)
        : undefined,
      ...conversationAttention,
      historyState: catalog ? undefined : state,
      asyncQuestionStorage: nativeConversation
        ? this.chatState.composerPersistence.durableScope
        : null,
      ...createChatQuestionActions({
        state,
        questionState: this.questionPromptState,
        sendActions: createChatPaneSendActions(state, {
          canSend: composerAvailability.canSend,
          followUpMode: steersPastQuestion ? "steer" : undefined,
          modelRequiredReason: composerAvailability.modelRequiredReason,
          continueSession: catalogKey ? () => this.continueCatalogSession(catalogKey) : undefined,
          addSuggestion: suggestionViewer ? () => this.addCurrentSessionSuggestion() : undefined,
        }),
        canSend: composerAvailability.canSend && nativeConversation && state.connected,
        isCurrent: () => this.state === state,
      }),
      historyPagination:
        historyHasMore || this.history.loadingOlder
          ? {
              hasMore: historyHasMore,
              error: this.history.olderError?.message,
              connected: state.connected,
              loading:
                this.history.loadingOlder ||
                (catalogKey ? this.history.catalogLoading : state.chatLoading),
              onShowEarlier: this.showEarlier,
              onSearchEarlier:
                nativeConversation && !state.chatLoading ? this.searchEarlier : undefined,
            }
          : undefined,
      catalogPreviewImage: catalog ? this.history.catalogPreviewImage : undefined,
      catalogAttachments: catalog ? this.history.catalogAttachments : undefined,
      onDownloadCatalogAttachment: catalog
        ? (file) => this.downloadCatalogAttachment(file)
        : undefined,
      messages,
      toolMessages: catalog ? emptyTranscriptItems : state.chatToolMessages,
      guardianNotices: catalog ? emptyTranscriptItems : state.guardianNotices,
      contextHandoff: catalog ? null : state.chatContextHandoff,
      continuation: catalog ? null : state.chatRunContinuation,
      streamSegments: catalog ? emptyTranscriptItems : state.chatStreamSegments,
      get stream() {
        return catalog ? null : state.chatStream;
      },
      reasoning: catalog ? null : state.chatReasoning,
      streamStartedAt: catalog ? null : state.chatStreamStartedAt,
      runId: catalog ? null : projectionRunId,
      runUsageById: catalog ? undefined : state.chatRunUsageById,
      sendShortcut: state.settings.chatSendShortcut,
      followUpMode: steersPastQuestion ? "steer" : state.chatFollowUpMode,
      steersPastQuestion,
      ownsRouteComposer: () => this.ownsRouteComposer,
      draft: state.chatMessage,
      draftSource: this.chatState.composerDraft,
      composerPredictions: {
        enabled: this.context.config.current.composerPredictionsEnabled === true,
        active: !catalogKey && this.active && this.presented,
        gateway: this.context.gateway,
      },
      registerHumanMentionAccess: this.registerHumanMentionAccess,
      mentions: state.chatMentions,
      getMentions: () => state.chatMentions ?? [],
      mentionsUnsupported,
      mentionDirectory:
        state.connected && state.client && !mentionsUnsupported && !sessionParticipationBlocked
          ? {
              client: state.client,
              ownerKey: selfProfileId,
              connectionEpoch: state.connectionEpoch,
              params: { sessionKey: state.sessionKey, agentId: currentAgentId },
              ...this.sessionMentionInvitationProps(),
            }
          : undefined,
      modelCatalog: state.chatModelCatalog,
      modelSwitching: Boolean(state.chatModelSwitchPromises[state.sessionKey]),
      queue: state.chatQueue,
      outboxAdvancing: state.chatQueue.length > 0 && Boolean(findAdvancingChatInput(state)),
      getQueue: () => state.chatQueue,
      realtimeTalkActive: state.realtimeTalk.snapshot.realtimeTalkActive,
      realtimeTalkStatus: state.realtimeTalk.snapshot.realtimeTalkStatus,
      realtimeTalkDetail: state.realtimeTalk.snapshot.realtimeTalkDetail,
      realtimeTalkInputNotice: state.realtimeTalk.snapshot.realtimeTalkInputNotice,
      realtimeTalkInputLevel: state.realtimeTalk.snapshot.realtimeTalkInputLevel,
      readRealtimeTalkConversation:
        readRealtimeTalkConversation ??
        (() => state.realtimeTalk.snapshot.realtimeTalkConversationState.entries),
      realtimeTalkVideoStream: state.realtimeTalk.snapshot.realtimeTalkVideoStream,
      realtimeTalkCameraDevices: state.realtimeTalk.snapshot.realtimeTalkCameraDevices,
      realtimeTalkVideoCapable: state.realtimeTalk.snapshot.realtimeTalkVideoCapable,
      realtimeTalkVideoPending: state.realtimeTalk.snapshot.realtimeTalkVideoPending,
      realtimeTalkCameraError: state.realtimeTalk.snapshot.realtimeTalkCameraError,
      connected: state.connected,
      offline: gatewaySnapshot.offlineStable,
      gatewayClient: state.client,
      dictationRecovery,
      realtimeTalkInputDeviceId: state.settings.realtimeTalkInputDeviceId,
      onOpenTalkSettings: () => this.context.navigate("talk"),
      onOpenDictationSettings: () => this.context.navigate("talk"),
      suggestionComposer: suggestionViewer,
      typingActors: multiIdentity ? this.collaboration.typingViews : [],
      typingOverflow: multiIdentity ? this.collaboration.typingOverflow : undefined,
      onTypingChange: typingEnabled
        ? (typing, preview, cursor) => this.sendTypingState(typing, preview, cursor)
        : undefined,
      ...composerAvailability,
      disabledReasonAction: catalogReason?.action,
      error:
        providerPaused &&
        state.lastError !== QUEUED_MESSAGE_EDIT_CONFLICT_ERROR &&
        !(
          queuedEdit.queuedEdit?.editingId &&
          (state.lastError === t("chat.queue.editStorageFailed") ||
            state.lastError === t("chat.queue.editSourceChanged"))
        )
          ? state.pausedError
          : state.lastError,
      errorDetail: state.lastErrorDetail,
      diskSpace: placementComposer.diskSpace,
      workerRuntimeInstall: placementComposer.workerRuntimeInstall,
      runError:
        catalogKey || providerPaused || selectedSessionArchived
          ? null
          : (state.chatRunError ?? placementComposer.runError),
      workspaceConflict: visibleWorkspaceConflict,
      onDismissWorkspaceConflict:
        visibleWorkspaceConflict && selectedSession
          ? () => {
              this.workspaceConflicts.dismissedRefs = new Map(
                this.workspaceConflicts.dismissedRefs,
              ).set(selectedSession.key, visibleWorkspaceConflict.stagedResultRef);
            }
          : undefined,
      sessions: state.sessionsResult,
      ...this.transcriptSessionProps(selectedSession),
      contextUsage: this.cachedSessionState()?.contextUsage,
      toolOverrides: selectedSession?.toolOverrides,
      incognito: Boolean(selectedSession?.incognito) || isIncognitoSessionKey(state.sessionKey),
      capabilityMenu: catalogKey
        ? undefined
        : this.composerCapabilityMenu(state, selectedSession, currentAgentId),
      ...childRoster,
      sessionHost: {
        assistantAgentId: state.assistantAgentId,
        agentsList: state.agentsList,
        hello: state.hello,
      },
      contextGateway: this.context.gateway,
      onOpenContext: canPresentGatewayMethod(gatewaySnapshot, "sessions.usage", "operator.read", {
        requireAdvertisement: false,
      })
        ? this.openContextPanel
        : undefined,
      providerUsage: {
        basePath: state.basePath,
        modelAuthStatusResult: state.modelAuthStatusResult,
      },
      composerControls: composerControls?.composerControls,
      permissionPicker: composerControls?.permissionPicker,
      ...this.sessionSuggestionChatProps(state.connected, selectedSessionArchived, multiIdentity),
      messageReactions: this.collaboration.reactions,
      onReact: this.canReactToCurrentSession() ? this.handleMessageReaction : undefined,
      pullRequests: this.visibleSessionPullRequests,
      pullRequestsGateway: this.context.gateway,
      pullRequestsSessionId: selectedSession?.sessionId,
      pullRequestsBranch: this.sessionPullRequestsBranch,
      pullRequestsBranchDismissed: this.sessionPullRequestsBranchDismissed,
      pullRequestsStatus: this.sessionPullRequestsStatus,
      onDismissPullRequest: this.dismissSessionPullRequest,
      onDismissPullRequestsBranch: this.dismissSessionPullRequestsBranch,

      githubPublication: this.publication.read(
        worktreePrs?.status === "ready" &&
          Boolean(worktreePrs.repository) &&
          worktreePrs.branchRead !== false &&
          !worktreePrs.branch &&
          worktreePrs.pullRequests.length === 0,
      ),
      githubPublicationTasks: this.publicationTasks.read(),
      ...sessionWorkspaceFileLinkProps(state, selectedSession, composerControls?.permissionPicker),
      onOpenSessionLink: (target) => navigateMarkdownSession(this.context, target),
      onNavigate: (routeId, options) => this.context.navigate(routeId, options),
      onRefresh: this.refreshHistory,
      onHistoryIntent: (event) => this.handleTranscriptHistoryIntent(event),
      onAssistantAttachmentLoaded: () => scheduleChatScroll(state),
      getDraft: () => state.chatMessage,
      mediaOwner: state,
      onHistoryKeydown: state.handleChatInputHistoryKey,
      onSlashIntent: () => refreshChatCommands(state),
      getSkillCommands: () => readChatSessionCommands(state) ?? [],
      onSlashCommand: nativeConversation
        ? (command) => void state.handleSendChat(command)
        : undefined,
      get showNewMessages() {
        return state.chatNewMessagesBelow;
      },
      onScrollToBottom: state.scrollToBottom,
      ...this.chatState.attachmentInputProps(state),
      cameraActive: this.conversationPresented,
      onRemoveAttachment: this.removeBrowserAnnotation,
      retryTimer: state.chatModelSwitchPromises[state.sessionKey] ? undefined : retryTimer,
      ...(chatFailureRunId(state.chatRunError, selectedSession, state.chatMessages) &&
        this.runRecoveryActions(state, {
          canSend: state.connected && composerAvailability.canSend && nativeConversation,
          canRetry: !requiredReason && !state.chatModelSwitchPromises[state.sessionKey],
          cancelRetry: retryTimer?.cancel,
          isCurrentAgent,
          sessionId: selectedSession?.sessionId,
          openFailureModelPicker:
            nativeConversation && available && !modelSetupRequired
              ? composerControls?.openFailureModelPicker
              : undefined,
          isArchived: () => this.isCurrentSessionArchived(state),
          cachedSessionStatePending: () => Boolean(this.cachedSessionStatePending()),
          modelSettingsAgentId:
            !catalogKey &&
            !cachedSessionStatePending &&
            selectedAgent &&
            selectedAgent.kind !== "system"
              ? currentAgentId
              : undefined,
          refreshHistory: catalogKey ? undefined : () => void this.refreshHistory(),
        })),
      onUseSystemDefaultMicrophone:
        state.realtimeTalk.snapshot.realtimeTalkUseSystemDefault ?? undefined,
      onToggleRealtimeTalk: () => (providerPaused ? undefined : void state.toggleRealtimeTalk()),
      onToggleRealtimeCamera: () => void state.toggleRealtimeTalkCamera(),
      onSwitchRealtimeCamera: () => void state.switchRealtimeTalkCamera(),
      onDismissError: () => dismissChatError(state),
      onDismissRealtimeTalkError: () => dismissRealtimeTalkError(state),
      onDismissRealtimeTalkInputNotice: () =>
        state.realtimeTalk.update({ realtimeTalkInputNotice: null }),
      ...sessionActionCallbacks,
      onQueueRemove: state.removeQueuedMessage,
      onDiscardQueuedMessage: (id) => state.removeQueuedMessage(id, "discard"),
      pausedQueueIds: new Set(parkedChatQueueRows(state)),
      providerPaused,
      onQueueRetry: providerPaused
        ? state.editQueuedChatMessage
        : (id) => void state.retryQueuedChatMessage(id),
      onQueueSteer:
        !pendingControls.canSteerNow || !canSteerSessionTurn(state) || providerPaused
          ? undefined
          : (id) => void state.steerQueuedChatMessage(id),
      onQueueMove: sessionParticipationBlocked ? undefined : state.moveQueuedChatMessage,
      ...queuedEdit,
      goalPending: chatGoalPending(state),
      onGoalAction: bindChatGoalActions(state, selectedSession?.goal, isCurrentAgent),
      goalDraftMode: state.chatGoalDraftMode ?? null,
      currentSessionId: state.currentSessionId,
      onGoalDraftModeChange: this.chatState.setGoalDraftMode,
      onGoalSubmit: nativeConversation
        ? (draft, submissionAction) => submitChatGoalDraft(state, draft, submissionAction)
        : undefined,
      onSideChatSelection: (annotation) => {
        if (!isCurrentAgent() || state.sessionKey !== annotation.sessionKey) {
          return false;
        }
        const message = formatChatSelectionQuote(annotation);
        return annotation.comment.trim()
          ? this.openSessionCompanion(state, message)
          : this.openSessionCompanion(state, "", `${message}\n\n`);
      },
      replyTarget: state.chatReplyTarget ?? null,
      onClearReply: () => setReply(null),
      onSetReply: sessionDisabledBanner ? undefined : setReply,
      replyMessageAccess: catalogKey ? undefined : this.currentReplyMessageAccess(state.sessionKey),
      onRewindMessage: selectedSessionArchived ? undefined : sessionActionCallbacks.onRewindMessage,
      agentsList: state.agentsList,
      currentAgentId,
      loadFullAssistantMessage: createSidebarFullMessageLoader(state, this.context.gateway),
      onSessionSelect: (next) => this.onPaneSessionChange?.(this.paneId, next),
      canvasPluginSurfaceUrl: state.canvasPluginSurfaceUrl,
      boardProvider: board.provider,
      onOpenSidebar: state.handleOpenSidebar,
      onRequestOpenImage: state.beginImageOpen,
      onOpenImage: state.handleOpenImage,
      mainKey,
      ...userPresentation,
      personActivity: personActivityRouting(this.context),
      ...this.resourceProps(state, this.context),
      chatMessageMaxWidth: state.settings.chatMessageMaxWidth,
      onComposerWidthChange: (value) => {
        state.settings = patchSettings({ chatMessageMaxWidth: value });
      },
      chatBubbleMode: isChatBubbleMode(
        state.settings,
        state.sessionKey,
        this.context.config.current.chatBubblesEnabled,
        mainKey,
      ),
      branding: this.context?.theme.branding,
    };
    const readLayout = () => {
      const sidebarLayout = resolveSidebarLayoutForBoard({
        board,
        layout: state.sidebarLayout,
        paneWidth: () => this.paneWidth,
      });
      const { closePanelSlot, openPanelSlot, onFindWorkspaceFile, sessionWorkspace } =
        this.layoutRails(
          state,
          sidebarLayout,
          this.resolveHeaderSessionTitle(selectedSession),
          gatewaySnapshot,
        );
      return this.renderChatPaneLayout({
        state,
        selectedSession,
        currentAgentId,
        board,
        sidebarLayout,
        sessionWorkspace,
        chatProps: merge(props, {
          onOpenSessionDiff: sessionWorkspace.onOpenDiff,
          onFindWorkspaceFile:
            !catalog &&
            state.sessionWorkspaceReadDisabledReason === null &&
            canCallGatewayMethod(gatewaySnapshot, "sessions.files.list", "operator.read")
              ? onFindWorkspaceFile
              : undefined,
        }),
        detailsActions: {
          ...this.captureProgressCardActions(canWriteProgressCard),
          progressCardRefresh: detailsProgressRefresh,
          progressCardRefreshReserved: !state.connected || canWriteProgressCard,
        },
        observerRunId,
        catalog,
        agentWorkspace: selectedAgent?.workspace,
        workspaceGit: selectedAgent?.workspaceGit === true,
        openPanelSlot,
        closePanelSlot,
      });
    };
    return {
      sessionChat: props,
      providerReviewSource: { state, canWrite: canWriteProgressCard && !selectedSessionArchived },
      capabilityDialogs:
        catalogKey || !this.composerCapabilities
          ? undefined
          : {
              read: () =>
                this.composerCapabilities!.dialogView(this.context, state, selectedSession),
            },
      get layout() {
        return readLayout();
      },
    };
  }
}
