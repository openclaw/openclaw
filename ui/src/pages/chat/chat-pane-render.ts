import { merge } from "solid-js";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../../../packages/gateway-protocol/src/startup-unavailable.js";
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
import { visibleChatHistoryMessages } from "../../lib/chat/message-visibility.ts";
import { isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import { peekStoredDeviceIdentityId } from "../../lib/nodes/index.ts";
import {
  pickFreshestObserverDigest,
  projectSessionObserverDigest,
  resolveChatPaneObserverRunId,
} from "../../lib/observer-digest.ts";
import { hasSessionPresenceViewers } from "../../lib/presence-users.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import {
  isUiGlobalSessionKey,
  resolveUiConversationIdentity,
  resolveUiConfiguredMainKey,
  scopedSessionArtifactKey,
} from "../../lib/sessions/session-key.ts";
import { navigateToModelProvider } from "../model-providers/navigation.ts";
import { isChatBubbleMode } from "./chat-bubble-mode.ts";
import { projectChatFields } from "./chat-field-projection.ts";
import { bindChatGoalActions, chatGoalRecovery, submitChatGoalDraft } from "./chat-goals.ts";
import { chatHistoryOlderSelector } from "./chat-history-request.ts";
import {
  getAcceptedChatHistorySession,
  isInitialChatHistoryUnavailable,
} from "./chat-history-state.ts";
import { resolveChatModelSetup } from "./chat-model-setup.ts";
import {
  canUseOpeningChatHttpCredential,
  pollOpeningChatReplyOverHttp,
  sendOpeningChatOverHttp,
} from "./chat-opening-http.ts";
import {
  stageOpeningEntry,
  sendPendingOpeningEntryOverHttp,
  readOpeningBinding,
  rememberOpeningBinding,
  sameOpeningBinding,
  reportOpeningFeedback,
  type OpeningAuthority,
  type OpeningBinding,
  type OpeningEntry,
} from "./chat-opening-outbox.ts";
import { isOpeningAssistantReply, mergeOpeningReply } from "./chat-opening-reply.ts";
import { ChatPaneLayoutRender } from "./chat-pane-layout-render.ts";
import { synchronizeChatPanePublication } from "./chat-pane-publication.ts";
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
} from "./chat-pane-state.ts";
import type { ChatProviderReviewOwner } from "./chat-provider-review-controller.tsx";
import { createChatQuestionActions } from "./chat-question-actions.ts";
import { isChatQueuePaused } from "./chat-queue-pause.ts";
import { dismissRealtimeTalkError } from "./chat-realtime.ts";
import { activeChatRunStartupStatus } from "./chat-run-startup.ts";
import { clearChatQueue, resumeChatQueue } from "./chat-send-actions.ts";
import { chatSendPendingReason } from "./chat-send-support.ts";
import { readChatSessionCommands, refreshChatCommands } from "./chat-session-commands.ts";
import { readChatModelCatalogState } from "./chat-state-refresh.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import type { ChatProps } from "./chat-view.tsx";
import { sessionWorkspaceFileLinkProps } from "./components/chat-session-workspace.ts";
import type { ComposerDictationRecoveryTarget } from "./composer-dictation-recovery.ts";
import { isIncognitoComposerScope } from "./composer-persistence-state.ts";
import { chatFailureRunId, hasAbortableSessionRun, hasDirectSessionRun } from "./run-lifecycle.ts";
import { lockChatScroll, scheduleChatScroll } from "./scroll.ts";
import { resolveChatProjectionRunId } from "./tool-stream-snapshot.ts";
import { workspaceResultConflictFromPlacement } from "./workspace-conflict.ts";

registerChatSessionEnglish();

// Catalog panes have no live run; stable empty inputs preserve their transcript cache.
const emptyTranscriptItems: [] = [];

export class ChatPaneRuntime extends ChatPaneLayoutRender {
  private readonly openingBindings = new Map<string, OpeningBinding>();
  private openingReplyPoll?: { abort: AbortController; owns: () => boolean };
  private readonly openingReply = projectChatFields({
    value: undefined as
      | { runId: string; messages: unknown[]; owns: () => boolean; retired: boolean }
      | undefined,
  });

  override dispose() {
    this.openingReplyPoll?.abort.abort();
    this.openingReplyPoll = undefined;
    this.openingReply.value = undefined;
    super.dispose();
  }

  private readonly resourceProps = createChatPaneResourceProps();

  render(
    readProviderReview?: () => ChatProviderReviewOwner | undefined,
    readRealtimeTalkConversation?: ChatProps["readRealtimeTalkConversation"],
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
    state.chatFollowUpMode = resolveChatPaneFollowUpMode(
      state,
      selectedSession,
      this.context.runtimeConfig.state,
    );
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
    const gateway = this.context.gateway;
    const gatewaySnapshot = gateway.snapshot;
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
    const sessionActionCallbacks = createChatPaneSessionActionCallbacks({
      getSnapshot: () => this.context.gateway.snapshot,
      state,
      sessionParticipationBlocked,
      onDenied: (reason) => this.publishHeaderError(reason, undefined, true),
      onAbort: () => void state.handleAbortChat({ preserveDraft: true }),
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
    const preview = gatewaySnapshot.coldHistory;
    const socketMessages = catalog
      ? this.history.catalogMessages
      : preview &&
          gatewaySnapshot.phase === "connected" &&
          state.client === gatewaySnapshot.client &&
          preview.sessionKey === state.sessionKey &&
          preview.sessionKey === gatewaySnapshot.sessionKey &&
          !state.chatMessages.length &&
          !getAcceptedChatHistorySession(state)
        ? visibleChatHistoryMessages(preview.messages)
        : state.chatMessages;
    if (this.openingReplyPoll && !this.openingReplyPoll.owns()) {
      this.openingReplyPoll.abort.abort();
    }
    const reply = this.openingReply.value;
    if (reply && !reply.retired && !reply.owns()) {
      reply.retired = true;
    }
    const openingReply = !catalog && !reply?.retired ? reply : undefined;
    const messages = openingReply
      ? mergeOpeningReply(socketMessages, openingReply.messages, openingReply.runId)
      : socketMessages;
    if (
      openingReply &&
      messages === socketMessages &&
      projectionRunId !== openingReply.runId &&
      getAcceptedChatHistorySession(state)
    ) {
      // Once WS owns these rows, a later rewind must not resurrect the HTTP copy.
      openingReply.retired = true;
    }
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
    synchronizeChatPanePublication({
      holder: this.publication,
      publications: this.context.sessions.githubPublication,
      gatewaySnapshot,
      readRow: readPublicationRow,
      isScopeCurrent: publicationScope
        ? () => this.isConnectionScopeCurrent(publicationScope)
        : undefined,
      isPresented: () => this.presented,
      participationBlocked: sessionParticipationBlocked,
      runActive: hasAbortableSessionRun(state),
      workspaceConflict: Boolean(workspaceConflict),
    });
    const sessionDisabledBanner = this.sessionDisabledBanner({
      catalogDisabledReason: catalogReason?.text ?? null,
      onModelSetup: modelSetupRequired ? onModelSetup : undefined,
      selectedSessionArchived,
      selectedSessionId: selectedSession?.sessionId?.trim() || undefined,
      selectedSession,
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
    const dictationScope = resolveUiConversationIdentity(state, dictationSessionKey);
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
    // Placement progress explains its gate; other gates need a reason or a banner.
    const disabledReason = nativeConversation
      ? (selectedSession?.sendDisabledReason ??
        (sessionParticipationBlocked ? t("chat.sessionSharing.readOnlyNotice") : null))
      : null;
    const available =
      !selectedSession?.providerReview &&
      sessionDisabledBanner?.kind !== "composer-replacement" &&
      (catalog
        ? catalogCanContinue
        : !disabledReason && !(selectedSessionArchived || placementComposer.blocksSend));
    // Draft locally while the cold connection establishes outbox authority.
    const coldCompose =
      nativeConversation &&
      !isIncognitoSessionKey(state.sessionKey) &&
      !state.connected &&
      (gatewaySnapshot.phase === "connecting" || gatewaySnapshot.phase === "reconnecting") &&
      !gatewaySnapshot.client?.connected &&
      !gatewaySnapshot.lastErrorCode;
    const openingSessionKey = state.sessionKey;
    const openingKey = JSON.stringify([state.settings.gatewayUrl, openingSessionKey]);
    const openingClient = gatewaySnapshot.client;
    const openingHello = gatewaySnapshot.hello;
    const openingGeneration = openingClient?.connectionGeneration;
    const ownsOpening = () =>
      this.state === state &&
      this.context.gateway === gateway &&
      state.sessionKey === openingSessionKey &&
      openingKey === JSON.stringify([state.settings.gatewayUrl, state.sessionKey]);
    const readOpeningAuthority = (): OpeningAuthority | undefined => {
      const snapshot = this.context.gateway.snapshot;
      if (
        !ownsOpening() ||
        !openingClient ||
        !openingHello ||
        !state.connected ||
        snapshot.phase !== "connected" ||
        snapshot.client !== openingClient ||
        snapshot.hello !== openingHello ||
        openingClient.connectionGeneration !== openingGeneration
      ) {
        return;
      }
      const account = openingHello.auth?.recoveryScope;
      const accepted = getAcceptedChatHistorySession(state);
      if (
        !account ||
        !accepted?.sessionId ||
        !currentAgentId ||
        state.client !== openingClient ||
        resolveChatAgentId(state) !== currentAgentId
      ) {
        return;
      }
      const profileId = snapshot.selfUser?.id;
      const deviceId = peekStoredDeviceIdentityId();
      const binding: OpeningBinding = {
        account,
        sessionId: accepted.sessionId,
        agentId: currentAgentId,
        ...(profileId && deviceId ? { http: { profileId, deviceId } } : {}),
      };
      return {
        binding,
        hello: openingHello,
        canDispatch: Boolean(
          available &&
          readChatPaneRouteMutationAccess(snapshot, state, accepted).composeScope.allowed &&
          !providerPaused &&
          !this.isCurrentSessionArchived(state) &&
          !state.isRouteSessionPending?.(),
        ),
        send: async (entry) => {
          const result = await openingClient.request<{ runId?: string; status?: string }>(
            "chat.send",
            {
              sessionKey: openingSessionKey,
              ...(isUiGlobalSessionKey(openingSessionKey) ? { agentId: binding.agentId } : {}),
              sessionId: binding.sessionId,
              expectedSessionId: binding.sessionId,
              message: entry.message,
              idempotencyKey: entry.id,
              deliver: false,
            },
            { timeoutMs: GATEWAY_STARTUP_ADMISSION_WAIT_MS },
          );
          if (
            result?.runId !== entry.id ||
            !["started", "in_flight", "ok"].includes(result.status ?? "")
          ) {
            throw new Error("Send was not acknowledged");
          }
          if (readOpeningAuthority()) {
            void this.refreshHistory();
          }
        },
      };
    };
    const openingAuthority =
      nativeConversation && !isIncognitoSessionKey(state.sessionKey)
        ? readOpeningAuthority()
        : undefined;
    if (
      openingAuthority?.canDispatch &&
      (!sameOpeningBinding(this.openingBindings.get(openingKey), openingAuthority.binding) ||
        this.openingBindings.get(openingKey)?.http?.profileId !==
          openingAuthority.binding.http?.profileId ||
        this.openingBindings.get(openingKey)?.http?.deviceId !==
          openingAuthority.binding.http?.deviceId)
    ) {
      this.openingBindings.set(openingKey, openingAuthority.binding);
      void rememberOpeningBinding(openingKey, openingAuthority.binding).catch(() => {
        // IndexedDB may be unavailable; in-memory custody still applies.
      });
    }
    const gatewayUrl = state.settings.gatewayUrl;
    const pollOpeningReply = (row: OpeningEntry) => {
      const binding = row.binding;
      if (!binding?.http) {
        return;
      }
      const owns = () => {
        const snapshot = gateway.snapshot;
        const agent = resolveChatAgentId(state);
        return (
          ownsOpening() &&
          this.isConnected &&
          this.presented &&
          agent === binding.agentId &&
          (!state.currentSessionId || state.currentSessionId === binding.sessionId) &&
          (!snapshot.hello || snapshot.hello.auth?.recoveryScope === binding.account) &&
          (!snapshot.selfUser?.id || snapshot.selfUser.id === binding.http?.profileId) &&
          peekStoredDeviceIdentityId() === binding.http?.deviceId
        );
      };
      if (!owns()) {
        return;
      }
      this.openingReplyPoll?.abort.abort();
      this.openingReply.value = undefined;
      const abort = new AbortController();
      const poll = { abort, owns };
      this.openingReplyPoll = poll;
      const unsubscribe = gateway.subscribe(() => {
        if (!owns()) {
          abort.abort();
        }
      });
      void pollOpeningChatReplyOverHttp(
        { gatewayUrl, sessionKey: openingSessionKey, row, isCurrent: owns },
        abort.signal,
      )
        .then((rows) => {
          if (this.openingReplyPoll !== poll) {
            return;
          }
          this.openingReplyPoll = undefined;
          if (rows?.length && !abort.signal.aborted && owns()) {
            this.openingReply.value = {
              runId: row.id,
              messages: visibleChatHistoryMessages(rows),
              owns,
              retired: false,
            };
          }
        })
        .finally(unsubscribe);
    };
    const openingCompose = async () => {
      if (!ownsOpening() || state.connected || gateway.snapshot.client?.connected) {
        return false;
      }
      const message = state.chatMessage;
      if (
        !message.trim() ||
        message.trimStart().startsWith("/") ||
        state.chatAttachments.length ||
        state.chatMentions?.length ||
        state.chatReplyTarget ||
        state.chatGoalDraftMode
      ) {
        reportOpeningFeedback(openingKey, t("chat.openingOutbox.plainText"));
        return false;
      }
      const persistence = this.chatState.composerPersistence;
      const revision = persistence.draftRevision;
      try {
        const binding =
          this.openingBindings.get(openingKey) ?? (await readOpeningBinding(openingKey));
        if (
          !ownsOpening() ||
          state.connected ||
          gateway.snapshot.client?.connected ||
          revision !== persistence.draftRevision
        ) {
          return false;
        }
        const canSendOverHttp = () => {
          const snapshot = gateway.snapshot;
          return Boolean(
            ownsOpening() &&
            !state.connected &&
            !snapshot.client?.connected &&
            binding?.http &&
            !snapshot.lastErrorCode &&
            (!snapshot.hello || snapshot.hello.auth?.recoveryScope === binding.account) &&
            (!snapshot.selfUser?.id || snapshot.selfUser.id === binding.http.profileId) &&
            (!state.currentSessionId || state.currentSessionId === binding.sessionId) &&
            resolveChatAgentId(state) === binding.agentId,
          );
        };
        const stage = () => stageOpeningEntry(openingKey, message, binding);
        let staged: boolean;
        if (canSendOverHttp() && navigator.locks) {
          const committed = Promise.withResolvers<boolean>();

          void sendPendingOpeningEntryOverHttp(
            openingKey,
            (deviceId) => canUseOpeningChatHttpCredential(gatewayUrl, deviceId),
            (row) =>
              sendOpeningChatOverHttp({
                gatewayUrl,
                sessionKey: openingSessionKey,
                row,
                isCurrent: canSendOverHttp,
              }),
            pollOpeningReply,
            async () => {
              try {
                const result = canSendOverHttp() && (await stage());
                committed.resolve(result);
                return result;
              } catch (error) {
                committed.reject(error);
                throw error;
              }
            },
          ).finally(() => committed.resolve(false));
          staged = await committed.promise;
        } else {
          staged = await stage();
        }
        if (!staged) {
          reportOpeningFeedback(openingKey, t("chat.openingOutbox.occupied"));
          return false;
        }
      } catch {
        reportOpeningFeedback(openingKey, t("chat.openingOutbox.storageFailed"));
        return false;
      }
      if (
        ownsOpening() &&
        revision === persistence.draftRevision &&
        state.chatMessage === message
      ) {
        state.handleChatDraftChange("", []);
      }
      return true;
    };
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
    const composerAvailability = {
      canCompose: coldCompose || Boolean(composerAccess && available),
      canSend: Boolean(composerAccess && available),
      modelRequiredReason: catalog || suggestionViewer ? undefined : requiredReason,
      disabledReason:
        catalogReason?.text ??
        (!composerAccess && !coldCompose ? t("chat.sessionSharing.scopeReadOnlyNotice") : null) ??
        disabledReason ??
        placementComposer.busyMessage ??
        (placementComposer.state.kind === "failed" && !placementComposer.state.recoveryAction
          ? placementComposer.failedUnavailableMessage
          : null) ??
        // Offline sending stays available for the outbox; this band explains pending recovery.
        (state.connected ? null : pendingReason),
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
      ...(coldCompose
        ? {
            canSend: true,
            modelRequiredReason: undefined,
            disabledReason: null,
            disabledBanner: undefined,
            submitDisabledReason: null,
            submitPending: false,
          }
        : {}),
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
    const replySettlesStream =
      openingReply !== undefined &&
      projectionRunId === openingReply.runId &&
      openingReply.messages.some(isOpeningAssistantReply);
    const props: ChatProps = {
      ...createChatPanePendingInputControls(mutationAccess, selectedSession, {
        nativeConversation,
        participationBlocked: sessionParticipationBlocked,
      }),
      applicationContext: this.context,
      registerBrowserAnnotationFocus: this.registerBrowserAnnotationFocus,
      transcript: this.transcript,
      // Ends with cachedSessionStatePending(); live overflow keeps its entrance fade.
      restoring: Boolean(cachedSession),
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
      onRetrySessionPlacementStartup: placementStartup?.retryable
        ? this.retrySessionPlacementStartup
        : undefined,
      onDiscardSessionPlacementStartup: placementStartup?.initialTurn
        ? this.discardSessionPlacementStartup
        : undefined,
      canAbort: sessionParticipationBlocked
        ? false
        : Boolean(state.chatRunId) || (cachedSession?.runActive ?? hasAbortableSessionRun(state)),
      runActive,
      runStatus: state.chatRunStatus,
      startupStatus: activeChatRunStartupStatus(state.chatRunStartup),
      environmentStartStatus:
        placement?.state === "provisioning" ? placement.startStatus : undefined,
      waitingApproval: state.waitingApprovalStatuses.size > 0,
      compactionStatus: state.compactionStatus,
      fallbackStatus: state.fallbackStatus,
      providerPolicyNotice: catalogKey ? null : state.providerPolicyNotice,
      readProviderReview,
      hideComposerSessionCards: this.inputRegion === "dock" && !this.subagentReader,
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
          modelRequiredReason: composerAvailability.modelRequiredReason,
          continueSession: coldCompose
            ? () => openingCompose()
            : catalogKey
              ? () => this.continueCatalogSession(catalogKey)
              : undefined,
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
      messages,
      toolMessages: catalog ? emptyTranscriptItems : state.chatToolMessages,
      guardianNotices: catalog ? emptyTranscriptItems : state.guardianNotices,
      streamSegments:
        catalog || replySettlesStream ? emptyTranscriptItems : state.chatStreamSegments,
      get stream() {
        return catalog || replySettlesStream ? null : state.chatStream;
      },
      reasoning: catalog || replySettlesStream ? null : state.chatReasoning,
      streamStartedAt: catalog ? null : state.chatStreamStartedAt,
      runId: catalog ? null : projectionRunId,
      runUsageById: catalog ? undefined : state.chatRunUsageById,
      sendShortcut: state.settings.chatSendShortcut,
      followUpMode: state.chatFollowUpMode,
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
              // Separately hydrated session-list metadata must not cancel an active query.
              ownerKey: JSON.stringify([state.connectionEpoch, selfProfileId]),
              params: { sessionKey: state.sessionKey, agentId: currentAgentId },
              ...this.sessionMentionInvitationProps(),
            }
          : undefined,
      modelCatalog: state.chatModelCatalog,
      modelSwitching: Boolean(state.chatModelSwitchPromises[state.sessionKey]),
      queue: state.chatQueue,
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
      openingOutbox:
        nativeConversation && !isIncognitoSessionKey(state.sessionKey)
          ? { key: openingKey, authority: openingAuthority, readAuthority: readOpeningAuthority }
          : undefined,
      disabledReasonAction: catalogReason?.action,
      error: providerPaused ? null : state.lastError,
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
      onOpenContext: this.openContextPanel,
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

      githubPublication: this.publication.binding?.view(
        worktreePrs?.status === "ready" &&
          Boolean(worktreePrs.repository) &&
          worktreePrs.branchRead !== false &&
          !worktreePrs.branch &&
          worktreePrs.pullRequests.length === 0,
      ),
      ...sessionWorkspaceFileLinkProps(state, selectedSession, composerControls?.permissionPicker),
      onOpenSessionLink: (target) => navigateMarkdownSession(this.context, target),
      onNavigate: (routeId, options) => this.context.navigate(routeId, options),
      onRefresh: this.refreshHistory,
      onHistoryIntent: (event) => this.handleTranscriptHistoryIntent(event),
      // Lazy SVG sizing can resize a committed row; re-enter the scroll owner
      // so an active follow lock stays pinned to the latest message.
      onAssistantAttachmentLoaded: () => scheduleChatScroll(state),
      getDraft: () => state.chatMessage,
      mediaOwner: state,
      onHistoryKeydown: state.handleChatInputHistoryKey,
      onSlashIntent: () => refreshChatCommands(state),
      getSkillCommands: () => readChatSessionCommands(state) ?? [],
      onSlashCommand:
        nativeConversation && !coldCompose
          ? (command) => void state.handleSendChat(command)
          : undefined,
      get showNewMessages() {
        return state.chatNewMessagesBelow;
      },
      onScrollToBottom: state.scrollToBottom,
      ...this.chatState.attachmentInputProps(state),
      cameraActive: this.conversationPresented,
      onRemoveAttachment: this.removeBrowserAnnotation,
      ...this.runRecoveryActions(state, {
        canSend: composerAvailability.canSend && !catalogKey && !suggestionViewer,
        isCurrent: () =>
          this.state === state && this.connectionGeneration === selectionConnectionGeneration,
        latestFailedRunId: () =>
          chatFailureRunId(state.chatRunError, selectedChatSessionRow(state)),
      }),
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
      queuePaused: isChatQueuePaused(state),
      onQueueResume: providerPaused ? undefined : () => resumeChatQueue(state),
      onQueueClear: () => clearChatQueue(state),
      onQueueRetry: providerPaused ? undefined : (id) => void state.retryQueuedChatMessage(id),
      onQueueSteer:
        sessionParticipationBlocked || providerPaused
          ? undefined
          : (id) => void state.steerQueuedChatMessage(id),
      onQueueMove: sessionParticipationBlocked ? undefined : state.moveQueuedChatMessage,
      queuedEdit: createChatPaneQueuedEditProps(state, sessionParticipationBlocked),
      goalRecovery: chatGoalRecovery(state),
      onGoalAction: bindChatGoalActions(state, selectedSession?.goal, isCurrentAgent),
      goalDraftMode: state.chatGoalDraftMode ?? null,
      currentSessionId: state.currentSessionId,
      onGoalDraftModeChange: (mode) => {
        state.chatGoalDraftMode = mode;
        state.handleChatDraftChange(state.chatMessage);
      },
      onGoalSubmit:
        nativeConversation && !coldCompose
          ? (draft, submissionAction) => submitChatGoalDraft(state, draft, submissionAction)
          : undefined,
      onCompanionStageAttachment: (attachment, sessionKey) =>
        isCurrentAgent() && this.stageSessionCompanionAttachment(attachment, sessionKey),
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
          onFindWorkspaceFile: state.connected && !catalog ? onFindWorkspaceFile : undefined,
        }),
        detailsActions: {
          ...this.captureProgressCardActions(canWriteProgressCard),
          progressCardRefresh: detailsProgressRefresh,
          // Hydrated cards precede both hello and composer action readiness.
          progressCardRefreshReserved: !state.connected || canWriteProgressCard,
        },
        observerDigest,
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
