import type { ChatWorkContext } from "../../../../packages/gateway-protocol/src/chat-work-context.js";
import type {
  SessionCatalogHost,
  SessionCatalogProfileRelation,
  SessionsCatalogReadResult,
  SessionCatalogSession,
  SessionSharingRole,
  MessageReactionSummary,
  SessionSuggestion,
} from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { chatInputOwnerForContext, type ChatInputRegion } from "../../app/chat-input-owner.ts";
import { pendingReconnectReplyScope } from "../../app/connection-bootstrap.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { createQuestionPromptState } from "../../app/question-prompt.ts";
import type { GatewayStatusProps } from "../../components/gateway-status.ts";
import type { SessionPanelToggleSlot } from "../../components/session-panel-toggle-buffer.ts";
import type {
  BoardCommandEvent,
  BoardProvider,
  BoardProviderLease,
} from "../../lib/board/provider.ts";
import type { BoardFace } from "../../lib/board/settings.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import { PRESENTATION_CHANGED_EVENT } from "../../lib/presentation.ts";
import { listen } from "../../lib/reactive/listener.ts";
import {
  readSessionProgressCard,
  sessionProgressCardsForGateway,
} from "../../lib/session-progress-cards.ts";
import type { GitHubPublicationBinding } from "../../lib/sessions/session-capability.ts";
import {
  areUiSessionKeysEquivalent,
  parseAgentSessionKey,
  resolveUiConversationIdentity,
  scopedSessionArtifactKey,
} from "../../lib/sessions/session-key.ts";
import type { SwarmRosterHydrator } from "../../lib/sessions/swarm-roster.ts";
import { SessionUnreadPatchGuard } from "../../lib/sessions/unread.ts";
import type { ChatComposerCapabilityHost } from "./chat-composer-capability-host.tsx";
import { projectChatFields } from "./chat-field-projection.ts";
import {
  CHAT_PANE_LIFECYCLE_CHANGED_EVENT,
  CHAT_RUN_ACTIVITY_CHANGED_EVENT,
} from "./chat-history-events.ts";
import {
  getAcceptedChatHistorySession,
  getChatHistoryLoadState,
  isChatHistoryLoading,
  isChatHistoryRetrying,
} from "./chat-history-state.ts";
import { createMobileSheetScrollFades } from "./chat-mobile-scroll-fades.ts";
import { createChatPaneDiscussionState } from "./chat-pane-discussion-state.ts";
import { createChatPanePresence } from "./chat-pane-presence.ts";
import type { ContinueInTerminalDialogState } from "./chat-pane-session-menu-contract.ts";
import type { PendingSessionPanelToggle } from "./chat-pane-session-panel-toggle.ts";
import type { PaneSessionChangeOptions } from "./chat-pane-shared.ts";
import { SessionParticipationTracker } from "./chat-pane-state.ts";
import { reconnectChatRunId } from "./chat-queue-reconnect.ts";
import { reconcileRetainedReconnectReply } from "./chat-reconnect-reply-render.ts";
import { clearRetainedReconnectReply } from "./chat-reconnect-reply.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import { createChatState } from "./chat-state-controller.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { selectedChatSessionRow } from "./chat-state-route.ts";
import type { SubagentReaderHeader } from "./chat-subagent-reader-header.tsx";
import type {
  ChatTypingActorState,
  ChatTypingActorView,
  ChatTypingOverflow,
} from "./chat-typing-presence.ts";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import { hasPendingFileLinkInViewport } from "./components/chat-file-link-availability.ts";
import type { ChatPaneHeaderAction } from "./components/chat-pane-header.types.ts";
import type { ChatSessionSharingState } from "./components/chat-session-sharing-shared.tsx";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";
import { createChatTranscript } from "./components/chat-transcript-controller.ts";
import type { ComposerActivityLayout } from "./components/chat-transcript-layout-owner.ts";
import type { SessionDiscussionPanelConfig } from "./components/session-discussion-panel.tsx";
import { canAutoFollowChat, handleChatScrollTakeover } from "./scroll.ts";
import type { ChatMessageCache } from "./session-message-cache.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import type { SessionSnapshotStore } from "./session-snapshot-store.ts";
import type { SidebarLayout } from "./sidebar-layout-types.ts";

export type ChatPaneInputChanges = {
  catalogProfileRelation?: boolean;
  sessionKey?: boolean;
  inputRegion?: boolean;
  draft?: boolean;
  focusComposer?: boolean;
  routeResolutionPending?: boolean;
};

export abstract class ChatPaneStateOwner {
  protected readonly mobileScrollFades = createMobileSheetScrollFades();
  private threadScrollPort: HTMLElement | null = null;
  protected readonly registerThreadScrollPort = (port: HTMLElement) => {
    this.threadScrollPort = port;
    const stopFade = this.mobileScrollFades.register(port);
    return () => {
      if (this.threadScrollPort === port) {
        this.threadScrollPort = null;
      }
      stopFade();
    };
  };
  readonly presentation = {
    active: false,
    presented: true,
    visuallyPresented: true,
    documentVisible: document.visibilityState !== "hidden",
    details: null as {
      scope: NonNullable<ReturnType<typeof pendingReconnectReplyScope>>;
      sessionKey: string;
    } | null,
  };

  protected get sessionDetailsDeferred(): boolean {
    const client = this.context.gateway.snapshot.client;
    const scope = client && pendingReconnectReplyScope(client);
    const details = this.presentation.details;
    return Boolean(
      scope && (details?.scope !== scope || details.sessionKey !== this.state?.sessionKey),
    );
  }

  protected readonly requestSessionDetails = () => {
    const state = this.state;
    const client = state?.client;
    const scope = client && pendingReconnectReplyScope(client);
    if (
      state?.connected &&
      scope &&
      this.presented &&
      this.isConnected &&
      this.sessionDetailsDeferred
    ) {
      this.presentation.details = { scope, sessionKey: state.sessionKey };
      this.refreshSessionPullRequests({ refresh: true });
    }
  };
  updateComplete: Promise<boolean> = Promise.resolve(true);
  awaitDomCommit = (): Promise<boolean> => this.updateComplete;
  isConnected = false;
  headerElement: HTMLElement | null = null;
  transcriptAnnouncement: HTMLElement | null = null;
  composerShell: HTMLElement | null = null;
  composerFloat: HTMLElement | null = null;
  private composerActivityLayout: ComposerActivityLayout | null = null;
  protected readonly onActivityPillsLayout = (layout: ComposerActivityLayout, detached = false) => {
    if (detached && this.composerActivityLayout?.strip !== layout.strip) {
      return;
    }
    this.composerActivityLayout = detached ? null : layout;
    this.transcript.syncViewportGeometry();
  };
  private registerPaneElement(
    key: "headerElement" | "transcriptAnnouncement" | "composerShell" | "composerFloat",
  ) {
    return (element: HTMLElement) => {
      this[key] = element;
      if (key === "composerFloat") {
        this.transcript.syncViewportGeometry();
      }
      return () => {
        if (this[key] === element) {
          this[key] = null;
          if (key === "composerFloat") {
            this.transcript.syncViewportGeometry();
          }
        }
      };
    };
  }
  protected readonly registerHeaderElement = this.registerPaneElement("headerElement");
  protected readonly registerTranscriptAnnouncement =
    this.registerPaneElement("transcriptAnnouncement");
  protected readonly registerComposerShell = this.registerPaneElement("composerShell");
  protected readonly registerComposerFloat = this.registerPaneElement("composerFloat");

  protected abstract get usesMobileHost(): boolean;
  abstract synchronizeInputs(changes: ChatPaneInputChanges): void;
  abstract afterRender(focusComposerChanged: boolean): void;
  private paneLifecycleRoot: Element | null = null;
  private readonly handleVisibilityChange = () => {
    this.presentation.documentVisible = document.visibilityState !== "hidden";
    if (document.visibilityState !== "hidden") {
      return;
    }
    const state = this.state;
    if (!state) {
      return;
    }
    if (state.chatStreamRenderFrame != null) {
      chatRunPresentation(state).publish();
    }
    const liveDraft = getChatComposerState(this.presentationId).composerTextarea?.value;
    const draftChanged = liveDraft !== undefined && liveDraft !== state.chatMessage;
    if (draftChanged) {
      state.handleChatDraftChange(liveDraft);
    }
    state.composerDraftChanged?.();
  };
  start() {
    if (this.chatState.disposed) {
      this.chatState = this.mountChatState();
    }
    this.paneLifecycleRoot =
      this.element.closest("openclaw-app-shell") ?? this.element.parentElement;
    this.chatState.addCleanup(listen(document, "visibilitychange", this.handleVisibilityChange));
    this.isConnected = true;
    this.transcript.start();
    this.refreshBoardSubscriptions();
    this.chatState.addCleanup(
      chatInputOwnerForContext(this.context).subscribe(() => this.activeChanged(this.active)),
    );
    this.activeChanged(this.active);
    this.chatState.addCleanup(
      this.context.overlays?.subscribe((snapshot) => {
        if (this.state) {
          this.reconcileWaitingApprovalSnapshot(snapshot.approvalQueue);
        }
      }) ?? (() => {}),
    );
    this.chatState.addCleanup(
      this.context.runtimeConfig?.subscribe(() => {
        this.refreshSwarmRoster();
      }) ?? (() => {}),
    );
    this.paneLifecycleRoot?.dispatchEvent(new Event(CHAT_PANE_LIFECYCLE_CHANGED_EVENT));
  }

  dispose() {
    if (this.state) {
      clearRetainedReconnectReply(this.state, undefined, false);
    }
    this.context?.connectionBootstrap.cancelQueued(this);
    this.context?.connectionBootstrap.setForegroundPane(this, null);
    this.chatState.dispose();
    this.isConnected = false;
    this.transcript.dispose();
    this.stopBoardSubscriptions?.();
    this.stopBoardSubscriptions = undefined;
    this.boardPresentation.provider = undefined;
    const paneRoot = this.paneLifecycleRoot;
    this.paneLifecycleRoot = null;
    this.conversationVisible = false;
    paneRoot?.dispatchEvent(new Event(CHAT_PANE_LIFECYCLE_CHANGED_EVENT));
  }

  mcpAppLaunch?: import("../../components/mcp-app-launch.ts").McpAppOpenDetail = undefined;
  paneId = "single";
  paneLabel?: string = undefined;
  presentationId = "single";
  chatMessagesBySession?: ChatMessageCache = undefined;
  sessionSnapshotStore?: SessionSnapshotStore = undefined;
  sessionKey = "";
  catalogProfileRelation: SessionCatalogProfileRelation | undefined = undefined;
  routeLoadingSkeleton = false;
  routeResolutionPending = false;
  agentId?: string = undefined;
  inputRegion: ChatInputRegion = "page";
  compact = false;
  subagentReader?: { component: typeof SubagentReaderHeader; onBack: () => void } = undefined;
  workContext?: ChatWorkContext = undefined;
  workContextAttachment?: ChatWorkContext = undefined;
  private conversationVisible = false;
  get visuallyPresented(): boolean {
    return this.presentation.visuallyPresented;
  }
  set visuallyPresented(value: boolean) {
    const previous = this.presentation.visuallyPresented;
    if (value === previous) {
      return;
    }
    const wasConversationPresented = this.conversationPresented;
    this.presentation.visuallyPresented = value;
    this.element.dispatchEvent(new Event(PRESENTATION_CHANGED_EVENT));
    this.notifyConversationPresentation(wasConversationPresented);
  }
  get conversationPresented(): boolean {
    return this.presented && this.visuallyPresented && this.conversationVisible;
  }
  protected setConversationVisible(visible: boolean): void {
    const wasConversationPresented = this.conversationPresented;
    this.conversationVisible = visible;
    this.notifyConversationPresentation(wasConversationPresented);
  }
  private notifyConversationPresentation(wasPresented: boolean): void {
    if (wasPresented !== this.conversationPresented) {
      this.element.dispatchEvent(
        new Event(CHAT_PANE_LIFECYCLE_CHANGED_EVENT, { bubbles: true, composed: true }),
      );
    }
  }
  private headerPresentationGeneration = 0;
  get presented(): boolean {
    return this.presentation.presented;
  }
  set presented(value: boolean) {
    const previous = this.presentation.presented;
    if (value === previous) {
      return;
    }
    const wasConversationPresented = this.conversationPresented;
    this.headerPresentationGeneration += 1;
    this.presentation.presented = value;
    this.element.dispatchEvent(new Event(PRESENTATION_CHANGED_EVENT));
    this.presentedChanged(value);
    this.notifyConversationPresentation(wasConversationPresented);
    this.synchronizeForegroundTranscript();
  }
  protected presentedChanged(_presented: boolean): void {}
  get transcriptLoading(): boolean {
    return Boolean(this.state && isChatHistoryLoading(getChatHistoryLoadState(this.state)));
  }
  get historyRecovering(): boolean {
    return Boolean(
      this.state &&
      this.state.client === this.context?.gateway.snapshot.client &&
      isChatHistoryRetrying(this.state),
    );
  }
  get transcriptReady(): boolean {
    if (!this.state?.connected || this.state.client !== this.context?.gateway.snapshot.client) {
      return false;
    }
    const phase = getChatHistoryLoadState(this.state).phase;
    return phase === "committed" || phase === "failed";
  }
  private readonly reconnectRun = () =>
    this.state ? reconnectChatRunId(this.state, selectedChatSessionRow(this.state)) : undefined;
  get transcriptPositionSettled(): boolean {
    return this.transcript.isScrollSettled;
  }
  private get isEmptyTranscript(): boolean {
    return (
      !this.transcript.contentElement &&
      !this.transcript.hasMessageRows &&
      (this.state?.chatMessages.length ?? 0) === 0 &&
      !this.state?.chatStream &&
      !this.state?.chatLoading &&
      !this.history.catalogLoading
    );
  }
  get hasChatThread(): boolean {
    return (this.routeFace ?? "chat") === "chat" && Boolean(this.threadScrollPort?.isConnected);
  }
  get switchFrameSettled(): boolean {
    if (!this.transcriptReady || this.transcriptLoading || (this.routeFace ?? "chat") !== "chat") {
      return false;
    }
    const thread = this.threadScrollPort;
    if (!thread || !thread.isConnected || thread.hasAttribute("data-restoring")) {
      return false;
    }
    if (this.isEmptyTranscript) {
      return true;
    }
    if (!this.transcriptPositionSettled || !this.transcript.hasActiveVirtualRow) {
      return false;
    }
    if (
      thread.clientHeight > 0 &&
      thread.scrollHeight <= thread.clientHeight &&
      (this.history.loadingOlder || this.history.catalogLoading || this.state?.chatLoading)
    ) {
      return false;
    }
    const viewport = thread.getBoundingClientRect();
    if (viewport.height > 0) {
      const elements = this.transcript.messageElements;
      if (elements) {
        for (const element of elements.elements.values()) {
          if (element.isConnected && element.hasAttribute("data-full-message-loading")) {
            const box = element.getBoundingClientRect();
            if (box.bottom > viewport.top && box.top < viewport.bottom) {
              return false;
            }
          }
        }
        for (const image of elements.images) {
          if (!image.isConnected) {
            continue;
          }
          const src = image.getAttribute("src")?.trim() ?? "";
          if (src && !image.complete) {
            const box = image.getBoundingClientRect();
            if (box.bottom > viewport.top && box.top < viewport.bottom) {
              return false;
            }
          }
        }
      }
      if (hasPendingFileLinkInViewport(this.state?.sessionWorkspaceState, viewport)) {
        return false;
      }
    }
    return true;
  }
  readSwitchFrameGeometry(): string | null {
    const thread = this.threadScrollPort;
    if (!thread || !thread.isConnected || thread.clientHeight <= 0 || this.isEmptyTranscript) {
      return null;
    }
    return `${Math.round(thread.scrollTop)}:${Math.round(thread.scrollHeight)}`;
  }
  cancelSwitchRevealAnimations(): void {
    const inner = this.transcript.contentElement;
    if (inner && typeof inner.getAnimations === "function") {
      for (const animation of inner.getAnimations()) {
        animation.cancel();
      }
    }
  }
  protected readonly synchronizeForegroundTranscript = () => {
    const state = this.state;
    if (state) {
      if (!this.isConnected || !this.selected || !this.presented || this.inputRegion !== "page") {
        clearRetainedReconnectReply(state, undefined, false);
      } else {
        this.reconnectRun();
        reconcileRetainedReconnectReply(state);
      }
    }
    this.context?.connectionBootstrap.setForegroundPane(
      this,
      state && this.isConnected && this.selected && this.presented && this.inputRegion === "page"
        ? {
            sessionKey: resolveChatSnapshotKey(state, { sessionKey: state.sessionKey }),
            client: state.client,
            ready: this.transcriptReady || getAcceptedChatHistorySession(state) !== undefined,
            replyHost: state,
            replyRunId: this.reconnectRun,
            replyScope: () => {
              if (
                this.state !== state ||
                (state.connected && state.client?.recoveryScopeReady === false)
              ) {
                return undefined;
              }
              const rosterSessionId = selectedChatSessionRow(state)?.sessionId ?? null;
              return {
                ownerKey: outboxOwnerKey(state),
                sessionId: state.currentSessionId ?? rosterSessionId,
                rosterSessionId,
              };
            },
            unattemptedSend: (runId) =>
              !this.state?.chatRunId &&
              this.state?.chatQueue.some(
                (item) =>
                  item.sendRunId === runId &&
                  item.sendAttempts === 0 &&
                  item.sendState === "waiting-reconnect" &&
                  !item.retryAbortedAttempt,
              ) === true,
          }
        : null,
    );
  };
  get headerOutcomeOwner(): string {
    return `${this.connectionGeneration}:${this.headerPresentationGeneration}`;
  }
  ownsHeaderOutcome(owner: string): boolean {
    return this.presented && owner === this.headerOutcomeOwner;
  }
  protected get selected(): boolean {
    return this.presentation.active;
  }
  get active(): boolean {
    return (
      this.presentation.active &&
      (!this.context || chatInputOwnerForContext(this.context).current === this.inputRegion)
    );
  }
  set active(value: boolean) {
    const previous = this.presentation.active;
    if (value === previous) {
      return;
    }
    this.presentation.active = value;
    this.activeChanged(this.active);
    this.synchronizeForegroundTranscript();
  }
  protected activeChanged(_active: boolean): void {}
  protected retireHeaderSessionMutations(): void {
    this.headerSessionMutationAbortController.abort();
    this.headerSessionMutationAbortController = new AbortController();
  }
  protected retireHeaderSessionDrafts(): void {
    this.headerSessionDraftAbortController.abort();
    this.headerSessionDraftAbortController = new AbortController();
  }
  draft?: string = undefined;
  focusComposer = false;
  ownsRouteComposer = false;
  dashboardExpanded = false;
  routeFace?: BoardFace = undefined;
  onFaceChange?: (paneId: string, sessionKey: string, face: BoardFace) => void = undefined;
  onFocusPane?: (paneId: string, intent?: "review-edit") => void = undefined;
  onPaneSessionChange?: (
    paneId: string,
    nextSessionKey: string,
    options?: PaneSessionChangeOptions,
  ) => boolean | void = undefined;
  onSessionDeleted?: (
    paneId: string,
    sessionKey: string,
    replacementSessionKey: string,
    preserveDraft?: boolean,
  ) => void = undefined;
  viewport?: {
    readonly narrow?: boolean;
    readonly mergedChrome?: boolean;
    readonly onOpenSplitView?: () => void;
    readonly navDrawerOpen?: boolean;
    readonly gatewayStatus?: GatewayStatusProps | null;
  } = undefined;
  get mergedChrome(): boolean {
    return this.viewport?.mergedChrome === true;
  }
  onboarding = false;
  onSplitDown?: (paneId: string) => void = undefined;
  onSplitRight?: (paneId: string) => void = undefined;
  onClosePane?: (paneId: string) => void = undefined;
  boardProvider?: BoardProvider = undefined;

  private publishedRunActivity: ChatPaneStateOwner["runActivity"] = null;
  chatState: ReturnType<typeof createChatState<ChatPageHost>> = this.mountChatState();

  private mountChatState() {
    return createChatState<ChatPageHost>(
      this,
      () => {
        this.syncQueuedEditRetention();
        if (this.state) {
          reconcileRetainedReconnectReply(this.state);
        }
        this.context?.connectionBootstrap.reconcileReply(this);
        const activity = this.runActivity;
        if (
          activity?.client === this.publishedRunActivity?.client &&
          activity?.agentId === this.publishedRunActivity?.agentId &&
          activity?.working === this.publishedRunActivity?.working &&
          activity?.completion === this.publishedRunActivity?.completion
        ) {
          return;
        }
        this.publishedRunActivity = activity;
        this.element.dispatchEvent(new Event(CHAT_RUN_ACTIVITY_CHANGED_EVENT, { bubbles: true }));
      },
      (item) =>
        getTranscriptState(this.presentationId).transcriptRenderContext.onAsyncQuestionDiscard?.(
          item,
        ),
    );
  }

  get runActivity() {
    return this.chatState.projectRunActivity(this.state);
  }
  composerCapabilities: ChatComposerCapabilityHost | undefined = undefined;

  ensureComposerCapabilities(create: () => ChatComposerCapabilityHost) {
    return (this.composerCapabilities ??= create());
  }

  protected composerCapabilityMenu(
    state: ChatPageHost,
    selectedSession: GatewaySessionRow | undefined,
    currentAgentId: string,
  ) {
    return {
      initialize: (create: () => ChatComposerCapabilityHost) =>
        this.ensureComposerCapabilities(create),
      read: () =>
        this.composerCapabilities?.props(this.context, state, selectedSession, currentAgentId),
    };
  }
  readonly transcript = createChatTranscript(() => this.paneId, {
    geometryEventTarget: this.element,
    getComposerFloat: () => (this.usesMobileHost ? this.composerFloat : null),
    getComposerActivityLayout: () => (this.usesMobileHost ? this.composerActivityLayout : null),
    onViewportResize: () => this.chatState.handleTranscriptResize(),
    deferInitialReveal: () => this.evaluateHistoryEdge(true),
    canFollowEnd: () => this.state !== undefined && canAutoFollowChat(this.state),
    onReaderScroll: (towardEnd) => this.state && handleChatScrollTakeover(this.state, towardEnd),
    onRequestEnd: () => this.state?.scrollToBottom({ smooth: true }),
    onNativeScroll: (event) => this.handleTranscriptScroll(event),
  });
  protected get progressCards() {
    return sessionProgressCardsForGateway(this.context.gateway);
  }

  protected get progressCardSnapshot() {
    return readSessionProgressCard(this.progressCards, this.initialProgressCardTarget());
  }

  readonly questionPromptState = createQuestionPromptState();
  state: ChatPageHost | undefined;

  protected ownsChatSnapshot(target: Parameters<typeof resolveChatSnapshotKey>[1]): boolean {
    const state = this.state;
    const gateway = this.context.gateway;
    return Boolean(
      state &&
      resolveChatSnapshotKey(state, target) ===
        resolveChatSnapshotKey(
          {
            settings: gateway.connection,
            client: gateway.snapshot.client,
            hello: state.hello,
            assistantAgentId: state.assistantAgentId,
            agentsList: state.agentsList,
          },
          target,
        ),
    );
  }

  protected resolveChatReadTarget(): ReturnType<typeof resolveUiConversationIdentity> | undefined {
    const state = this.state;
    if (!state) {
      return undefined;
    }
    const identity = resolveUiConversationIdentity(state, state.sessionKey);
    if (identity.agentId) {
      return identity;
    }
    const session = getAcceptedChatHistorySession(state);
    if (session && parseAgentSessionKey(session.key)) {
      return resolveUiConversationIdentity(state, session.key);
    }
    return session?.agentId && (session.key === "global" || session.key === "unknown")
      ? { sessionKey: session.key, agentId: session.agentId }
      : undefined;
  }

  protected projectChildRoster(
    target: ReturnType<typeof resolveUiConversationIdentity> | undefined,
  ) {
    const sessions = target ? this.swarm.hydrator?.rows : undefined;
    return {
      subagentSessions: sessions,
      subagentSessionsHydrated: Boolean(target && this.swarm.hydrator?.hydrated),
      subagentSessionsUnavailable: Boolean(target && this.swarm.hydrator?.childrenUnavailable),
      subagentSessionsPending: Boolean(target && this.swarm.hydrator?.pendingChildRead),
      subagentParentKey: target
        ? scopedSessionArtifactKey(target.sessionKey, target.agentId)
        : undefined,
    };
  }

  protected isCurrentSessionArchived(state: ChatPageHost): boolean {
    return (
      state.selectedChatSessionArchived ||
      this.isCurrentSessionArchivePending(state) ||
      state.sessionsResult?.sessions.some(
        (row) => row.archived === true && areUiSessionKeysEquivalent(row.key, state.sessionKey),
      ) === true
    );
  }

  protected isCurrentSessionArchivePending(state: ChatPageHost): boolean {
    const key = selectedChatSessionRow(state)?.key ?? state.sessionKey;
    return this.context.sessions.archiveVisibility(key) === "pending";
  }
  paneWidth = Number.POSITIVE_INFINITY;
  protected paneResizeObserver: ResizeObserver | null = null;
  protected connectedClient: GatewayBrowserClient | null = null;
  protected boardProviderLease: (BoardProviderLease & { cacheKey: string }) | undefined;
  protected boardProviderLifecycleConnected = false;
  connectionGeneration = 0;
  protected headerSessionMutationAbortController = new AbortController();
  headerSessionDraftAbortController = new AbortController();

  readonly headerPresentation: {
    renameValue: string;
    renameSession: Pick<GatewaySessionRow, "key" | "sessionId" | "label"> | null;
    platform: string | null;
    copiedAction: ChatPaneHeaderAction | null;
    continueInTerminalDialog: ContinueInTerminalDialogState | null;
    placementMovingKey: string | null;
    placementReclaimingKey: string | null;
    placementRestartingKey: string | null;
    worktreePaths: Map<string, { loading?: boolean; path?: string | null }>;
    branches: Map<string, { loading?: boolean; value?: string | null }>;
  } = {
    renameValue: "",
    renameSession: null,
    platform: null,
    copiedAction: null,
    continueInTerminalDialog: null,
    placementMovingKey: null,
    placementReclaimingKey: null,
    placementRestartingKey: null,
    worktreePaths: new Map(),
    branches: new Map(),
  };
  readonly presence = createChatPanePresence(() => {
    const snapshot = this.context?.gateway.snapshot;
    return {
      sessionKey: this.state?.sessionKey ?? this.sessionKey,
      selfUser: snapshot?.selfUser,
      selfInstanceId: snapshot?.client?.instanceId,
    };
  });
  readonly collaboration: {
    sharingStates: Map<string, ChatSessionSharingState>;
    suggestions: SessionSuggestion[];
    liveResolutions: Map<string, boolean>;
    role: SessionSharingRole | undefined;
    resolutions: Map<string, { hideRow: boolean }>;
    addOperation: symbol | undefined;
    editOperation: symbol | undefined;
    typingViews: ChatTypingActorView[];
    typingOverflow: ChatTypingOverflow | undefined;
    reactions: Map<string, MessageReactionSummary[]>;
  } = {
    sharingStates: new Map(),
    suggestions: [],
    liveResolutions: new Map(),
    role: undefined,
    resolutions: new Map(),
    addOperation: undefined,
    editOperation: undefined,
    typingViews: [],
    typingOverflow: undefined,
    reactions: new Map(),
  };
  protected readonly sessionSharingHydrationTargets = new Map<string, string>();
  protected readonly sessionParticipationTracker = new SessionParticipationTracker();
  readonly resetConfirmation: {
    pending:
      | {
          scopeKey: string;
          promise: Promise<boolean>;
          resolve: (confirmed: boolean) => void;
        }
      | undefined;
  } = { pending: undefined };
  protected readonly observedBoardPresence = new Map<string, boolean>();
  protected dashboardPresentationActivation?: {
    client: ChatPageHost["client"];
    key: string;
    expanded: boolean;
    pendingRoute?: boolean;
  };
  readonly swarm: { hydrator: SwarmRosterHydrator | null; enabled: boolean } = {
    hydrator: null,
    enabled: true,
  };
  readonly sessionDiscussion = createChatPaneDiscussionState();
  readonly pendingPanelToggles = {
    requests: new Map<SessionPanelToggleSlot, PendingSessionPanelToggle>(),
  };
  protected readonly sessionDiscussionProbes = new Set<string>();
  readonly sessionDiscussionPanels = new Map<
    string,
    {
      generation: number;
      canOpen: boolean;
      config: SessionDiscussionPanelConfig;
    }
  >();
  protected readonly retrySessionPlacementStartup = () => {
    const sessionKey = this.state?.sessionKey;
    if (sessionKey) {
      this.context.placementStartup.retry(sessionKey);
    }
  };
  protected readonly discardSessionPlacementStartup = () => {
    const sessionKey = this.state?.sessionKey;
    if (sessionKey) {
      this.context.placementStartup.discard(sessionKey);
    }
  };
  protected headerRenameInitialValue = "";
  protected headerCopiedTimer: number | null = null;
  protected composerPrefillAttentionTimer: number | null = null;
  protected composerPrefillAttentionTarget: HTMLElement | null = null;

  protected nativeDraftCleanup: (() => void) | null = null;
  protected readonly unreadPatchGuard = new SessionUnreadPatchGuard();
  protected sessionSuggestionsRequestVersion = 0;
  protected sessionSuggestionsRefreshPromise: Promise<void> | undefined;
  protected sessionSuggestionsRefreshVersion: number | undefined;
  protected sessionSuggestionsRefreshQueued = false;
  protected sessionSuggestionTargetSignature = "";
  protected readonly typingActors = new Map<string, ChatTypingActorState>();
  protected readonly typingTimers = new Map<string, number>();
  readonly publication: { binding: GitHubPublicationBinding | null } = { binding: null };
  readonly workspaceConflicts = { dismissedRefs: new Map<string, string>() };
  readonly history = projectChatFields<{
    catalogPreviewImage: SessionsCatalogReadResult["previewImage"];
    catalogAttachments: SessionsCatalogReadResult["attachments"];
    catalogMessages: unknown[];
    catalogLoading: boolean;
    loadingOlder: boolean;
    olderError: { message: string; retryMessage?: boolean } | null;
    catalogCursor: string | undefined;
    catalogSession: SessionCatalogSession | null;
    catalogHost: SessionCatalogHost | null;
  }>({
    catalogPreviewImage: undefined,
    catalogAttachments: undefined,
    catalogMessages: [],
    catalogLoading: false,
    loadingOlder: false,
    olderError: null,
    catalogCursor: undefined,
    catalogSession: null,
    catalogHost: null,
  });
  protected catalogLoadGeneration = 0;
  protected catalogRequestedSessionKey: string | null = null;
  protected olderLoadGeneration = 0;
  protected historyReaderIntent = false;
  protected historyAutoLoadBlocked = false;
  protected historyIntentTimer: number | null = null;
  protected transcriptScrollTop: number | null = null;
  protected readonly olderCursorsSeen = new Set<string>();

  constructor(
    readonly element: HTMLElement,
    public context: ApplicationContext,
  ) {}

  readonly boardPresentation: { provider: BoardProvider | undefined } = {
    provider: undefined,
  };
  private stopBoardSubscriptions: (() => void) | undefined;

  refreshBoardSubscriptions(): void {
    if (!this.isConnected) {
      return;
    }
    const provider = this.resolveBoardProvider();
    if (provider === this.boardPresentation.provider) {
      return;
    }
    this.stopBoardSubscriptions?.();
    this.boardPresentation.provider = provider;
    this.stopBoardSubscriptions = provider.events.subscribe((event) =>
      this.handleBoardCommand(event),
    );
  }

  protected abstract refreshSessionPullRequests(options?: {
    refresh?: boolean;
    automatic?: boolean;
  }): boolean;
  protected abstract commitSidebarLayout(
    layout: SidebarLayout,
    options?: Parameters<ChatPageHost["updateSidebarLayout"]>[1],
  ): void;
  protected abstract refreshSwarmRoster(): void;
  protected abstract resolveBoardProvider(): BoardProvider;
  protected abstract handleBoardCommand(event: BoardCommandEvent): void;
  protected abstract reconcileWaitingApprovalSnapshot(
    approvalQueue?: ApplicationContext["overlays"]["snapshot"]["approvalQueue"],
  ): boolean;
  protected abstract publishHeaderError(
    error: unknown,
    owner?: string,
    expected?: boolean,
    dashboardDefault?: string,
  ): void;
  protected abstract probeSessionDiscussion(sessionKey: string): Promise<void>;
  protected abstract initialProgressCardTarget():
    | ReturnType<typeof resolveUiConversationIdentity>
    | undefined;
  protected abstract secondarySessionReadsReady(explicit?: boolean): boolean;
  protected abstract loadHeaderPlatform(
    client: GatewayBrowserClient,
    generation: number,
  ): Promise<void>;
  protected abstract applyGatewaySnapshot(
    snapshot: ApplicationContext["gateway"]["snapshot"],
  ): void;
  protected abstract applyApplicationConfig(config: ApplicationContext["config"]["current"]): void;
  protected abstract cancelHeaderRename(): void;
  protected abstract handleArchiveSessionShortcut(event: KeyboardEvent): boolean;
  protected abstract resetOlderMessagesViewport(): void;
  protected abstract evaluateHistoryEdge(beforeInitialReveal?: boolean): boolean | void;
  protected abstract handleTranscriptScroll(event: Event): void;
  protected abstract syncQueuedEditRetention(): void;
}
