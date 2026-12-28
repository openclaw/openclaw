import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  SessionSuggestionEvent,
  SessionTypingEvent,
} from "../../../../packages/gateway-protocol/src/index.js";
import { isConversationConfigChange } from "../../../../src/config/read-dependencies.js";
import { chatInputOwnerForContext } from "../../app/chat-input-owner.ts";
import { availableLinkReaders } from "../../app/link-reader-routing.ts";
import { isNativeMacWebChromeHost } from "../../app/native-web-chrome.ts";
import { sessionParticipationBlocked } from "../../app/operator-access.ts";
import { isDesktopPanelAvailable } from "../../app/panel-availability.ts";
import {
  disposeQuestionPromptState,
  handleQuestionPromptEvent,
} from "../../app/question-prompt.ts";
import { readPresenceEntries } from "../../app/user-profile.ts";
import { BROWSER_ANNOTATION_EVENT } from "../../components/browser/browser-annotation-event.ts";
import { hasModalSurface } from "../../components/overlay-registry.ts";
import type { ChatSelectionAnnotation } from "../../lib/chat/chat-types.ts";
import { focusComposerInput } from "../../lib/composer-input.ts";
import {
  KEYBOARD_SHORTCUT_COMBOS,
  matchesShortcutCombo,
} from "../../lib/keyboard-shortcut-contract.ts";
import { modelAuthEventInvalidates } from "../../lib/model-auth-request-state.ts";
import { isSessionReactionEvent } from "../../lib/protocol-validators.generated/activity.js";
import { listen } from "../../lib/reactive/listener.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { resolveSessionKey } from "../../lib/sessions/navigation.ts";
import { parseAgentSessionKey } from "../../lib/sessions/session-key.ts";
import { takeCreatedComposer } from "../new-session/creation-composer-registry.ts";
import * as chatAvatars from "./chat-avatar.ts";
import type { ChatCommandDispatchResult } from "./chat-commands.ts";
import { exportCurrentChat } from "./chat-export.ts";
import { CHAT_ROUTE_READY_EVENT } from "./chat-history-events.ts";
import { retireInitialChatSnapshot } from "./chat-history-state.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { InlineCommandPresentation } from "./chat-inline-command-presentation.ts";
import { disposeChatLiveEvents } from "./chat-live-events.ts";
import {
  type ChatAttachmentGatewayOwner,
  ChatPaneComposerHandoff,
  discardStateStagedAttachments,
  preparePaneStagedAttachments,
  replacePaneStagedAttachmentGatewayOwner,
  restorePaneStagedAttachments,
} from "./chat-pane-attachment-handoff.ts";
import {
  focusBrowserAnnotationComposerAfterUpdate,
  receiveBrowserAnnotation as admitBrowserAnnotation,
} from "./chat-pane-browser-annotation.ts";
import { createChatPaneMcpApps } from "./chat-pane-mcp-app.ts";
import { resolveSidebarPanelShortcut } from "./chat-pane-panel-shortcuts.ts";
import { openPreferredSidebarPanel, releaseAttachmentWorkspaceOwner } from "./chat-pane-rails.ts";
import { ChatPaneSessionObservation } from "./chat-pane-session-observation.ts";
import { createChatPaneSessionPanelToggles } from "./chat-pane-session-panel-toggle.ts";
import {
  chatEditorHasFocus,
  eventPathHasEditor,
  focusChatComposerFromKeydown,
  stopChatRunFromEscape,
} from "./chat-pane-shared.ts";
import { resolveSidebarLayoutForBoard } from "./chat-pane-sidebar-layout.ts";
import * as startupSubscriptions from "./chat-pane-startup-subscriptions.ts";
import type { ChatPaneInputChanges } from "./chat-pane-state-owner.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { cancelChatModelRecovery } from "./chat-session.ts";
import { handlePageGatewayEvent } from "./chat-state-events.ts";
import { createPageState } from "./chat-state-page.ts";
import {
  applyChatAgentOwnerTransition,
  applySelectedChatAgent,
  refreshChatModelAuthStatus,
  refreshChatMetadata,
  retireChatMetadataRequests,
} from "./chat-state-refresh.ts";
import { selectedChatSessionRow } from "./chat-state-route.ts";
import { compileTranscriptSearch } from "./chat-transcript-query.ts";
import { publishChatWorkContext } from "./chat-work-context.ts";
import { resolveChatAttachmentLimits } from "./components/chat-attachment-admission.ts";
import { getChatComposerState, resetChatComposerState } from "./components/chat-composer-state.ts";
import { dismissConfirmedActionPopovers } from "./components/chat-message-confirmation-view.tsx";
import { stageChatSelectionComment } from "./components/chat-selection-attachment.ts";
import { openSessionWorkspaceFile } from "./components/chat-session-workspace.ts";
import {
  getTranscriptState,
  resetThreadPresentation,
  toggleTranscriptSearch,
} from "./components/chat-thread-interactions.ts";
import { retainCreatedIncognitoComposerScope } from "./composer-persistence-state.ts";
import {
  admitInitialChatTurn,
  admitInitialTurnHandoff,
  readAcknowledgedInitialRun,
} from "./initial-turn-handoff-admission.ts";
import { subscribeInitialTurnHandoff } from "./initial-turn-handoff.ts";
import { applyChatCacheSnapshot, readChatSessionSnapshot } from "./session-message-cache.ts";
import { closeSlot } from "./sidebar-layout.ts";

const adoptedWorkContextAttachments = new WeakSet<object>();

export abstract class ChatPaneLifecycle extends ChatPaneSessionObservation {
  abstract focusComposerInput(): boolean;
  protected abstract forkConversation(title?: string): Promise<ChatCommandDispatchResult>;
  private panelActions: { syncLaunch: () => void; flush: () => void } | undefined;

  protected flushPendingPanelToggles(): void {
    this.panelActions?.flush();
  }

  mountPanelActions(): void {
    const flush = createChatPaneSessionPanelToggles({
      current: () => {
        const state = this.state;
        return state && this.active && this.presented
          ? {
              sidebarRegion: this.sidebarRegionView,
              state,
              linkReaders: availableLinkReaders(this.context.gateway.snapshot),
              pluginPanels: this.context.plugins.registrations("panels").map((entry) => entry.key),
              awaitDomCommit: () => this.awaitDomCommit(),
            }
          : null;
      },
      pending: this.pendingPanelToggles,
      updateSidebarLayout: (layout) => this.commitSidebarLayout(layout),
      onOpenPanel: (slot, source) => this.navigateMobileHost({ area: "panels", slot }, source),
    });

    const syncLaunch = createChatPaneMcpApps({
      element: this.element,
      current: () => {
        const state = this.state;
        return state
          ? {
              context: this.context,
              state,
              presented: this.presented,
              agentId: this.agentId,
              launch: this.mcpAppLaunch,
              openFile: (path) => openSessionWorkspaceFile(state, { path }),
              openAppPanel: this.onSidebarPanelOpened,
            }
          : null;
      },
    });
    this.panelActions = { syncLaunch, flush };
  }

  private chatRouteReadyReported = false;
  protected stagedAttachmentGatewayOwner: ChatAttachmentGatewayOwner = null;
  private suppressStagedAttachmentHandoffOnDisconnect = false;
  private composerPresentation: ChatPaneComposerHandoff | undefined;

  protected activateComposerPresentation(): void {
    if (this.selected && this.presented) {
      this.composerPresentation?.claim();
      this.adoptCreatedComposer();
      this.adoptWorkContextAttachment();
    }
  }

  private readonly adoptCreatedComposer = () => {
    const cleanup = this.composerPresentation?.adoptCreatedComposer();
    if (cleanup) {
      this.chatState.addCleanup(cleanup);
    }
  };

  public discardStagedAttachments(): void {
    this.suppressStagedAttachmentHandoffOnDisconnect = true;
    this.chatState.attachmentReads.abortReads();
    discardStateStagedAttachments(this.state);
  }

  public resumeStagedAttachments(): void {
    this.suppressStagedAttachmentHandoffOnDisconnect = false;
  }

  protected replaceStagedAttachmentGatewayOwner(nextOwner: ChatAttachmentGatewayOwner): void {
    this.stagedAttachmentGatewayOwner = replacePaneStagedAttachmentGatewayOwner(
      this.context,
      this.paneId,
      this.state,
      this.stagedAttachmentGatewayOwner,
      nextOwner,
    );
  }

  protected syncActiveBindings() {
    this.nativeDraftCleanup?.();
    this.nativeDraftCleanup = null;
    if (!this.state || !this.active || !this.presented) {
      if (this.state) {
        this.state.autoRetryRunId = undefined;
      }
      this.announceCommandPaletteTarget(null);
      return;
    }
    this.announceCommandPaletteTarget(this.handleCommandPaletteSlashCommand);
    this.nativeDraftCleanup = this.context.nativeChatDrafts.subscribe((draft) => {
      const state = this.state;
      if (!state || !this.active || !this.presented) {
        return;
      }
      state.handleChatDraftChange(draft, []);
    });
  }

  protected readonly handlePaneFocus = () => {
    chatInputOwnerForContext(this.context).claim(this.inputRegion);
    this.onFocusPane?.(this.paneId);
  };

  stageSelectionComment(annotation: ChatSelectionAnnotation): boolean {
    const state = this.state;
    const session = state && selectedChatSessionRow(state);
    return Boolean(
      state &&
      !(session && sessionParticipationBlocked(session)) &&
      stageChatSelectionComment(
        { ...annotation, destinationSessionKey: state.sessionKey },
        this.chatState.attachmentInputProps(state),
      ),
    );
  }

  protected receiveBrowserAnnotation(event: Event): void {
    const state = this.state;
    if (
      !state ||
      !admitBrowserAnnotation(
        state,
        this.active && this.presented,
        event,
        this.chatState.attachmentReads.pendingBytes(
          resolveChatAttachmentLimits(state.hello?.policy),
        ),
        this.chatState.attachmentInputProps(state).onAttachmentsChange,
      )
    ) {
      return;
    }
    this.stagedAttachmentGatewayOwner ??= this.context.gateway.snapshot.client;
    focusBrowserAnnotationComposerAfterUpdate({
      composer: () => getChatComposerState(this.presentationId).composerTextarea,
      updateComplete: this.awaitDomCommit(),
    });
  }

  protected adoptWorkContextAttachment(): void {
    const context = this.workContextAttachment;
    const state = this.state;
    if (
      !context ||
      !state ||
      !this.selected ||
      !this.presented ||
      adoptedWorkContextAttachments.has(context)
    ) {
      return;
    }
    adoptedWorkContextAttachments.add(context);
    void (async () => {
      await this.chatState.composerPersistence.restoring;
      const { createChatWorkContextAttachment } =
        await import("./components/chat-work-context-attachment.ts");
      if (this.state !== state || this.workContextAttachment !== context) {
        adoptedWorkContextAttachments.delete(context);
        return;
      }
      this.stagedAttachmentGatewayOwner ??= this.context.gateway.snapshot.client;
      this.chatState
        .attachmentInputProps(state)
        .onAttachmentsChange([
          ...state.chatAttachments.filter((attachment) => !attachment.workContext),
          createChatWorkContextAttachment(context),
        ]);
      if (context.focusComposer && this.presented && !chatEditorHasFocus(this.element)) {
        this.focusComposerInput();
      }
    })();
  }

  protected readonly handleDocumentKeydown = (event: KeyboardEvent) => {
    const state = this.state;
    if (
      !state ||
      !this.active ||
      !this.presented ||
      event.defaultPrevented ||
      hasModalSurface(this.element.ownerDocument) ||
      this.handleArchiveSessionShortcut(event)
    ) {
      return;
    }
    const discussionState = this.sessionDiscussion.snapshot.states.get(state.sessionKey.trim());
    const slot = resolveSidebarPanelShortcut(event, () => ({
      state,
      desktopAvailable: isDesktopPanelAvailable(this.context.gateway.snapshot),
      discussion: state.connected && state.client ? true : null,
      discussionAvailable: discussionState === "available" || discussionState === "open",
      dashboardAvailable: () => !this.compact && this.isBoardPanelAvailable(),
    }));
    if (slot) {
      event.preventDefault();
      if (slot === "companion") {
        void this.openSessionCompanion(state, "");
        return;
      }
      const visible = this.isSlotShown(state.sidebarLayout, slot);
      if (visible) {
        releaseAttachmentWorkspaceOwner(state, slot);
      }
      this.commitSidebarLayout(
        visible
          ? closeSlot(state.sidebarLayout, slot)
          : openPreferredSidebarPanel(state, state.sidebarLayout, slot),
      );
      if (!visible) {
        this.navigateMobileHost({ area: "panels", slot });
      }
      return;
    }

    focusChatComposerFromKeydown(
      this.element,
      event,
      getChatComposerState(this.presentationId).composerTextarea,
      { allowPaste: true },
    );
  };

  protected readonly handleUnclaimedEscape = (event: KeyboardEvent) => {
    if (this.state && this.active && this.presented) {
      const { stopRunFromEscape } = getChatComposerState(this.presentationId);
      stopChatRunFromEscape(this.element, event, stopRunFromEscape);
    }
  };

  private lastPointerTarget: HTMLElement | undefined;

  private readonly rememberPointerTarget = (event: PointerEvent) => {
    this.lastPointerTarget = event.target instanceof HTMLElement ? event.target : undefined;
  };

  // Sidebar selection does not take input back from the Home dock, so the selected
  // page chat answers Cmd+F from outside the dock even while the dock owns input.
  // The dock answers only when the shortcut starts inside it.
  private ownsUnclaimedTranscriptSearch(event: KeyboardEvent): boolean {
    if (!this.state || !this.presented) {
      return false;
    }
    const fromDock = event
      .composedPath()
      .some((node) => node instanceof Element && node.classList.contains("assistant-panel"));
    if (this.inputRegion === "dock") {
      return fromDock && this.active;
    }
    return !fromDock && this.selected;
  }

  private transcriptSearchOrigin(event: KeyboardEvent): EventTarget | null {
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target !== document.body &&
      target !== document.documentElement
    ) {
      return target;
    }
    // WebKit does not focus a clicked sidebar link, so fall back to what was clicked.
    const clicked = this.lastPointerTarget?.closest<HTMLElement>(
      "a[href], button, [tabindex]:not([tabindex='-1'])",
    );
    return clicked?.isConnected && !clicked.closest("[inert]") ? clicked : target;
  }

  private readonly handleUnclaimedTranscriptSearch = (event: KeyboardEvent) => {
    if (
      !isNativeMacWebChromeHost() ||
      event.defaultPrevented ||
      hasModalSurface(this.element.ownerDocument) ||
      !matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.transcriptSearch, event) ||
      !this.ownsUnclaimedTranscriptSearch(event)
    ) {
      return;
    }
    event.preventDefault();
    const origin = this.transcriptSearchOrigin(event);
    toggleTranscriptSearch(this.presentationId, () => {
      if (!(origin instanceof HTMLElement) || !origin.isConnected) {
        this.focusComposerInput();
      } else if (origin instanceof HTMLTextAreaElement) {
        focusComposerInput(origin, { preventScroll: true });
      } else {
        origin.focus({ preventScroll: true });
      }
    });
  };

  // An editor the user moves into while the search field loads keeps its own keys,
  // so the composer also stays usable when the chunk fails to load.
  private readonly releaseTranscriptSearchTyping = (event: Event) => {
    if (eventPathHasEditor(event)) {
      getTranscriptState(this.presentationId).search.capturesTyping = false;
    }
  };

  // The search field mounts after its lazy chunk loads. Until then, keep typed
  // characters out of the composer draft and put them into the pending query.
  private readonly captureTranscriptSearchTyping = (event: KeyboardEvent) => {
    const search = getTranscriptState(this.presentationId).search;
    if (
      !isNativeMacWebChromeHost() ||
      !search.snapshot.open ||
      !this.ownsUnclaimedTranscriptSearch(event) ||
      hasModalSurface(this.element.ownerDocument) ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.key.length !== 1 ||
      !search.capturesTyping
    ) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    search.setQuery(compileTranscriptSearch(search.snapshot.query + event.key));
  };

  override start(
    inlineCommandPresentation?: InlineCommandPresentation,
    inlineCommandPreparationError?: string,
  ) {
    this.boardProviderLifecycleConnected = true;
    this.resumeStagedAttachments();
    super.start();
    const mountGatewayOwner = this.context.gateway.snapshot.client;
    this.stagedAttachmentGatewayOwner = mountGatewayOwner;
    this.paneResizeObserver = new ResizeObserver((entries) => {
      const width = entries.at(-1)?.contentRect.width;
      if (typeof width === "number" && width > 0 && width !== this.paneWidth) {
        this.transcript.syncViewportGeometry();
        this.paneWidth = width;
      }
    });
    this.paneResizeObserver.observe(this.element);
    const chatState = this.chatState;
    chatState.addCleanup(() => publishChatWorkContext(this.context, this));
    chatState.addCleanup(listen(this.element, "pointerdown", this.handlePaneFocus));
    chatState.addCleanup(listen(this.element, "focusin", this.handlePaneFocus));
    chatState.addCleanup(listen(document, "keydown", this.handleDocumentKeydown, true));
    chatState.addCleanup(listen(window, "keydown", this.handleUnclaimedEscape));
    chatState.addCleanup(listen(window, "keydown", this.handleUnclaimedTranscriptSearch));
    chatState.addCleanup(listen(window, "keydown", this.captureTranscriptSearchTyping, true));
    chatState.addCleanup(listen(document, "pointerdown", this.rememberPointerTarget, true));
    chatState.addCleanup(listen(window, "pointerdown", this.releaseTranscriptSearchTyping, true));
    chatState.addCleanup(listen(window, "focusin", this.releaseTranscriptSearchTyping, true));
    const pageState = createPageState(
      this.context,
      chatState.createRenderLifecycle(),
      {
        inlineCommandPresentation,
        inlineCommandPreparationError,
        isCurrent: () => this.isConnected && this.state === pageState,
        sessionKey: this.sessionKey,
        agentId: parseAgentSessionKey(this.sessionKey)?.agentId ?? this.agentId,
        dispatchEvent: (event) => this.element.dispatchEvent(event),
        transcriptLoadingChanged: this.synchronizeForegroundTranscript,
      },
      this.chatMessagesBySession,
    );
    pageState.chatMetadataIsPresented = () =>
      this.presented && document.visibilityState !== "hidden";
    const refreshPresentedReads = () => {
      if (pageState.chatMetadataIsPresented?.()) {
        this.resumeTranscriptReads();
        void refreshChatMetadata(pageState);
        const row = selectedChatSessionRow(pageState);
        if (!this.resumeDeferredSessionHydration()) {
          this.catchUpPresentedRun(pageState, row);
        }
        this.markSessionRead(row);
      } else {
        this.retireTranscriptReads(true);
      }
    };
    chatState.addCleanup(listen(document, "visibilitychange", refreshPresentedReads));
    pageState.sidebarLayout = this.restorePaneSidebarLayout(pageState.sidebarLayout);
    pageState.getWorkContext = () => this.workContext;
    pageState.isRouteSessionPending = () => this.routeResolutionPending;
    pageState.chatIsProgrammaticScroll = () => this.transcript.isProgrammaticScroll;
    pageState.chatIsMaintenanceScroll = () => this.transcript.isMaintenanceScroll;
    pageState.chatIsTranscriptFiltered = () =>
      Boolean(getTranscriptState(this.presentationId).search.snapshot.query.trim());
    pageState.chatScrollElement = () => this.transcript.scrollElement;
    pageState.chatScrollToEnd = (options) => this.transcript.scrollToEnd(options);
    pageState.chatCancelScroll = () => this.transcript.cancelScroll();
    pageState.reviewQueuedMessageEdit = () => this.reviewQueuedMessageEdit(pageState);
    pageState.createChatSession = () => this.createSession();
    pageState.forkChatSession = (title) => this.forkConversation(title);
    pageState.confirmConversationReset = () => this.confirmConversationReset();
    pageState.exportCurrentChat = () =>
      exportCurrentChat(
        pageState,
        () => this.state === pageState && this.presented && this.isConnected,
      );
    pageState.refreshSessionPullRequests = (options) => this.refreshSessionPullRequests(options);
    pageState.openSessionCompanion = (question) => this.openSessionCompanion(pageState, question);
    this.state = pageState;
    if (this.sessionKey) {
      const initialSessionKey = this.setPaneSessionKey(this.sessionKey);
      if (initialSessionKey && !parseCatalogSessionKey(initialSessionKey)) {
        pageState.client = this.context.gateway.snapshot.client ?? null;
        const initialRun = readAcknowledgedInitialRun(pageState);
        const snapshot = readChatSessionSnapshot(pageState.chatMessagesBySession, pageState, {
          sessionKey: initialSessionKey,
        });
        if (snapshot && this.ownsChatSnapshot({ sessionKey: initialSessionKey })) {
          applyChatCacheSnapshot(pageState, snapshot);
          this.syncSessionReactions();
          const target = this.resolveChatReadTarget();
          if (target && snapshot.progressCard !== undefined) {
            this.progressCards.hydrate(target, snapshot.progressCard);
          }
        } else {
          this.hydrateStoredChatSnapshot(pageState, initialSessionKey);
        }
        admitInitialChatTurn(pageState, initialRun);
      }
    }
    chatState.attach(pageState);
    chatState.addCleanup(() => this.retireSessionObservation());
    chatState.addCleanup(
      subscribeInitialTurnHandoff(() => {
        admitInitialTurnHandoff(pageState, pageState.sessionKey);
      }),
    );
    chatState.addCleanup(startupSubscriptions.subscribeChatPaneAgentFacts(this.context, pageState));
    const creationComposer = takeCreatedComposer(
      this.context,
      pageState.sessionKey,
      mountGatewayOwner,
    );
    if (creationComposer?.incognito) {
      pageState.selectedChatSessionIncognito = true;
      retainCreatedIncognitoComposerScope(pageState, creationComposer.isCurrent);
    }
    chatState.composerPersistence.restore({ preserveCurrent: true });
    const sessionHandoff = this.takeSessionHandoff(pageState.sessionKey);
    restorePaneStagedAttachments(this.context, this.paneId, pageState, mountGatewayOwner);
    chatState.composerPersistence.start();
    if (sessionHandoff) {
      this.applySessionHandoff(pageState.sessionKey, sessionHandoff);
    }
    if (this.draft !== undefined) {
      this.state.handleChatDraftChange(this.draft, []);
    }
    this.applyApplicationConfig(this.context.config.current);
    this.applySessionsState(this.context.sessions.state);
    this.applyGatewaySnapshot(this.context.gateway.snapshot);
    const handleBrowserAnnotation = (event: Event) => this.receiveBrowserAnnotation(event);
    chatState.addCleanup(listen(window, BROWSER_ANNOTATION_EVENT, handleBrowserAnnotation));
    chatState.addCleanup(
      this.context.gateway.subscribe((next) => {
        this.applyGatewaySnapshot(next);
        this.activateComposerPresentation();
        this.synchronizeForegroundTranscript();
      }),
    );
    chatState.addCleanup(startupSubscriptions.subscribeChatPaneSettings(pageState, this.context));
    chatState.addCleanup(
      this.context.agentSelection.subscribe((next) => {
        const previousAgentId = this.state?.assistantAgentId;
        applySelectedChatAgent(this.state, this.agentId ?? next.selectedId);
        this.renewPresentedChatBranches();
        this.synchronizeSessionObservation();
        const agentChanged = this.state?.assistantAgentId !== previousAgentId;
        if (agentChanged) {
          this.refreshBoardSubscriptions();
          this.swarm.hydrator?.dispose();
          this.swarm.hydrator = null;
        }
        this.synchronizeForegroundTranscript();
        if (agentChanged) {
          this.refreshSwarmRoster();
        }
        if (this.state) {
          void syncSelectedSessionMessageSubscription(this.state);
        }
        this.activateComposerPresentation();
      }),
    );
    this.subscribeSessionRepositoryContext();
    chatState.addCleanup(
      this.context.gateway.subscribeEvents((event) => {
        const state = this.state;
        this.handleCatalogGatewayEvent(event.event);
        if (state && modelAuthEventInvalidates(event)) {
          state.modelAuthStatusResult = null;
          void refreshChatModelAuthStatus(state);
        }
        if (state && event.event === "sessions.changed") {
          this.refreshInheritedModel(event.payload);
          const reason = asNonArrayRecord(event.payload).reason;
          if (reason === "sharing") {
            state.mediaPolicyEpoch = (state.mediaPolicyEpoch ?? 0) + 1;
          }
          if (reason === "sharing" || reason === "profile-identity") {
            this.invalidateSessionSharing(event.payload);
          }
        }
        if (event.event === "sessions.changed" || event.event === "session.message") {
          return;
        }
        if (event.event === "presence") {
          const hadMultipleIdentities = this.hasMultipleIdentities();
          const presence = readPresenceEntries(event.payload);
          this.presence.update(presence ? { presence } : undefined);
          this.pruneTypingActors();
          if (!this.hasMultipleIdentities()) {
            this.resetSessionSuggestions();
            this.clearTypingActors();
          } else if (!hadMultipleIdentities) {
            void this.refreshSessionSuggestions();
          }
        }
        if (state) {
          const configChanged = isConversationConfigChange(event);
          if (configChanged) {
            this.invalidateSessionSharing(undefined);
            state.mediaPolicyEpoch = (state.mediaPolicyEpoch ?? 0) + 1;
          }
          if (configChanged || event.event === "agent.identity.changed") {
            chatAvatars.invalidateChatAvatarCache(state);
            void chatAvatars.refreshChatAvatar(state);
            void chatAvatars.refreshSenderAgentAvatars(state);
          }
          handleQuestionPromptEvent(this.questionPromptState, event);
        }
        if (state && !parseCatalogSessionKey(state.sessionKey)) {
          if (event.event === "session.suggestion" && event.payload) {
            this.handleSessionSuggestionEvent(event.payload as SessionSuggestionEvent);
          }
          if (event.event === "session.reaction" && isSessionReactionEvent(event.payload)) {
            this.handleSessionReactionEvent(event.payload);
          }
          if (event.event === "session.typing" && event.payload) {
            this.handleSessionTypingEvent(event.payload as SessionTypingEvent);
          }
          handlePageGatewayEvent(state, event, () => this.presented);
          if (event.event === "node.runnerInventory.changed") {
            this.activeSessionResources.reconcileObservation();
          }
        }
      }),
    );
    chatState.addCleanup(this.context.config.subscribe(this.applyApplicationConfig.bind(this)));
    chatState.addCleanup(this.context.sessions.subscribe(this.applySessionsState.bind(this)));
    chatState.addCleanup(
      this.context.placementStartup.subscribe(() => {
        const state = this.state;
        if (state) {
          const admitted = admitInitialChatTurn(state, readAcknowledgedInitialRun(state));
          if (!parseCatalogSessionKey(state.sessionKey)) {
            if (admitted) {
              void loadChatHistory(state).then(() => {
                if (this.state === state) {
                  void resumeStoredChatOutboxes(state);
                }
              });
            } else {
              void resumeStoredChatOutboxes(state);
            }
          }
        }
      }),
    );
    chatState.addCleanup(
      startupSubscriptions.subscribeChatPaneSnapshotInvalidation(
        () => this.state,
        () => {
          const target = this.resolveChatReadTarget();
          if (target) {
            this.progressCards.invalidate(target);
          }
        },
      ),
    );
    this.synchronizeForegroundTranscript();
    const composerPresentation = new ChatPaneComposerHandoff(this.context, {
      state: () => this.state,
      owner: () => this.stagedAttachmentGatewayOwner,
      presentationOwner: () => this.chatState.composerPersistence.presentationOwner,
      region: () => this.inputRegion,
      presented: () => this.selected && this.presented,
      pause: () => this.chatState.composerPersistence.stop(),
      takeAttachmentReads: () => this.chatState.takeAttachmentReads(),
      adoptAttachmentReads: (reads) => this.chatState.adoptAttachmentReads(reads, pageState),
      resume: (restore) => {
        if (restore) {
          this.chatState.composerPersistence.restore();
        }
        this.chatState.composerPersistence.start();
      },
    });
    this.composerPresentation = composerPresentation;
    pageState.captureComposerRecoveryOwner = () => composerPresentation.captureOwner();
    this.activateComposerPresentation();
    chatState.addCleanup(this.context.chatSubmissions.subscribeCreate(this.adoptCreatedComposer));
  }

  override synchronizeInputs(changes: ChatPaneInputChanges) {
    this.captureArchivePresentationFocus();
    if ((changes.sessionKey || changes.catalogProfileRelation) && this.state) {
      const catalogKey = parseCatalogSessionKey(this.sessionKey);
      const nextSessionKey = catalogKey
        ? this.sessionKey
        : resolveSessionKey(this.sessionKey, this.context.gateway.snapshot.hello);
      if (
        nextSessionKey &&
        resolveSessionKey(this.state.sessionKey, this.context.gateway.snapshot.hello) !==
          nextSessionKey
      ) {
        this.retireTranscriptReads();
      }
      if (nextSessionKey) {
        if (!this.matchesSessionPresentation(nextSessionKey)) {
          this.forgetMobilePresentation();
        }
        this.sessionDiscussion.forgetState(nextSessionKey);
      }
      const catalogChanged = this.catalogRequestedSessionKey !== this.sessionKey;
      if (catalogKey && (catalogChanged || changes.catalogProfileRelation)) {
        this.openCatalogSession(catalogKey, this.state);
      } else if (nextSessionKey) {
        this.state.sessionKey = nextSessionKey;
        const initialRun = readAcknowledgedInitialRun(this.state);
        const nextAgentId = parseAgentSessionKey(nextSessionKey)?.agentId;
        if (nextAgentId) {
          applyChatAgentOwnerTransition(this.state, nextAgentId);
        }
        this.synchronizeSessionObservation();
        admitInitialChatTurn(this.state, initialRun);
      }
      if (nextSessionKey) {
        const handoff = this.takeSessionHandoff(nextSessionKey);
        if (handoff) {
          this.applySessionHandoff(nextSessionKey, handoff);
        }
      }
    }
    if (changes.sessionKey || changes.inputRegion) {
      this.syncActiveBindings();
      this.activateComposerPresentation();
    }
    if (
      changes.draft &&
      this.draft !== undefined &&
      this.state &&
      this.draft !== this.state.chatMessage
    ) {
      this.state.handleChatDraftChange(this.draft, []);
    }
    this.adoptWorkContextAttachment();
    this.syncSessionReactions();
    this.syncRetainedBoardSession(this.resolveBoardView());
    this.resumeConfirmedRouteWork(changes.routeResolutionPending);
  }

  private async startPresentedWelcome(): Promise<void> {
    const state = this.state;
    if (state?.sessionKey.endsWith(":dashboard:welcome")) {
      const { startPresentedWelcome } = await import("./chat-welcome-start.ts");
      startPresentedWelcome(
        state,
        () => this.isConnected && this.state === state,
        () => this.conversationPresented && !this.routeResolutionPending,
      );
    }
  }

  override afterRender(focusComposerChanged: boolean) {
    this.panelActions?.syncLaunch();
    void chatAvatars.refreshSenderAgentAvatars(this.state);
    const textarea = getChatComposerState(this.presentationId).composerTextarea;
    if (!this.chatRouteReadyReported && textarea) {
      this.chatRouteReadyReported = true;
      this.element.dispatchEvent(
        new Event(CHAT_ROUTE_READY_EVENT, { bubbles: true, composed: true }),
      );
    }
    if (focusComposerChanged && this.focusComposer) {
      focusComposerInput(textarea, { preventScroll: true });
      if (this.draft) {
        this.showComposerPrefillAttention(textarea?.closest<HTMLElement>(".agent-chat__input"));
      }
    }
    this.retireArchivedPresentation();
    this.cancelResetConfirmationForSessionChange();
    this.reconcileHistoryAfterRender();
    this.panelActions?.flush();
    this.activeSessionResources.syncPane({
      state: () => this.state,
      observation: () => this.resourceSessionObservation(),
      gateway: this.context.gateway.snapshot,
      isConnected: () => this.isConnected,
      isPresented: () => this.presented && this.visuallyPresented,
      commit: (layout, options) => this.commitSidebarLayout(layout, { ...options, persist: false }),
    });
    if (this.state) {
      const layout = this.initializeBrowserSidebarLayout(this.state.sidebarLayout);
      if (layout !== this.state.sidebarLayout) {
        this.state.updateSidebarLayout(layout, { geometryOnly: true });
      }
    }
    this.setConversationVisible(
      Boolean(
        this.state &&
        this.isSlotShown(
          resolveSidebarLayoutForBoard({
            board: this.resolveBoardView(),
            layout: this.state.sidebarLayout,
            paneWidth: () => this.paneWidth,
          }),
          "conversation",
        ),
      ),
    );
    void this.startPresentedWelcome();
  }

  override dispose() {
    this.forgetMobilePresentation();
    this.retireTranscriptReads();
    this.panelActions = undefined;
    this.activeSessionResources.sync(null);
    this.composerPresentation?.dispose();
    this.composerPresentation = undefined;
    if (this.state) {
      disposeChatLiveEvents(this.state);
      cancelChatModelRecovery(this.state);
      retireInitialChatSnapshot(this.state);
      chatAvatars.invalidateChatAvatarCache(this.state);
      retireChatMetadataRequests(this.state);
      if (this.suppressStagedAttachmentHandoffOnDisconnect) {
        discardStateStagedAttachments(this.state);
      } else {
        preparePaneStagedAttachments(
          this.context,
          this.paneId,
          this.state,
          this.stagedAttachmentGatewayOwner,
          this.chatState.composerPersistence.draftRevision,
          this.chatState.composerPersistence.presentationOwner,
        );
      }
    }
    this.stagedAttachmentGatewayOwner = null;
    this.clearComposerPrefillAttention();
    this.boardProviderLifecycleConnected = false;
    this.releaseBoardProviderLease();
    this.settleResetConfirmation(false);
    this.paneResizeObserver?.disconnect();
    this.paneResizeObserver = null;
    this.connectionGeneration += 1;
    this.retireReplyMessages();
    this.retireHeaderSessionMutations();
    this.retireHeaderSessionDrafts();
    this.retireDeferredSessionHydration();
    this.sessionDiscussionPanels.clear();
    this.resetSessionSuggestions();
    this.resetSessionReactions();
    this.clearTypingActors();
    this.resetSessionPullRequests();
    this.resetOlderMessagesViewport();
    this.nativeDraftCleanup?.();
    this.nativeDraftCleanup = null;
    if (this.headerCopiedTimer !== null) {
      window.clearTimeout(this.headerCopiedTimer);
      this.headerCopiedTimer = null;
    }
    this.swarm.hydrator?.dispose();
    this.swarm.hydrator = null;
    this.headerPresentation.worktreePaths = new Map();
    this.headerPresentation.branches = new Map();
    this.presence.update(undefined);
    this.announceCommandPaletteTarget(null);
    dismissConfirmedActionPopovers(this.element);
    resetChatComposerState(this.presentationId);
    resetThreadPresentation(this.presentationId);
    this.state = undefined;
    this.connectedClient = null;
    disposeQuestionPromptState(this.questionPromptState);
    super.dispose();
  }
}
