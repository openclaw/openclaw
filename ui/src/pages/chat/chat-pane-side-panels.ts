import type { SessionsCompanionStateResult } from "../../../../packages/gateway-protocol/src/schema/sessions.js";
import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { isNativeMobileHost } from "../../app/native-web-chrome.ts";
import { shellViewport } from "../../app/shell-viewport.ts";
import { t } from "../../i18n/index.ts";
import { formatChatSelectionQuote } from "../../lib/chat/chat-selection-quote.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { canCallGatewayMethod, canPresentGatewayMethod } from "../../lib/gateway-methods.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { uploadsEnabled, uploadsDisabledMessage } from "../../lib/uploads.ts";
import { chatBranchConversationIdentity, loadChatBranches } from "./chat-history-branches.ts";
import type { ChatMobileHost, MobileHostDestination } from "./chat-mobile-host.ts";
import { sendSessionObserverVisibility } from "./chat-observer.ts";
import { createChatPaneRails } from "./chat-pane-rails.ts";
import { presentMobileSidebarLayout } from "./chat-pane-sidebar-layout.ts";
import { ChatPaneStateOwner } from "./chat-pane-state-owner.ts";
import {
  ChatSessionCompanionThreads,
  type ChatSessionCompanionTurn,
  createSessionCompanionAsk,
} from "./chat-session-companion.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import type { ChatProcessShowRequest } from "./components/chat-details-types.ts";
import type { SidebarContent } from "./components/chat-sidebar-content-types.ts";
import { reportChatComposerDraftStorageError } from "./composer-persistence-feedback.ts";
import {
  isIncognitoComposerScope,
  resolveChatComposerDurableScope,
} from "./composer-persistence-state.ts";
import type { SidebarLayout, SidebarSlotId } from "./sidebar-layout-types.ts";
import {
  closeSlot,
  isSidebarSlotVisible,
  openSlot,
  presentNarrowSidebarLayout,
  promoteSidebarPanel,
  setSidebarOpen,
  SIDEBAR_NARROW_BREAKPOINT_PX,
  sidebarMainPanel,
} from "./sidebar-layout.ts";

export abstract class ChatPaneSidePanels extends ChatPaneStateOwner {
  sidebarRegionElement: HTMLElement | null = null;
  sidebarRegionView: HTMLElementTagNameMap["openclaw-chat-sidebar-region"] | null = null;
  protected reviewReturn?: { content: SidebarContent; source: HTMLButtonElement };
  private headerVersionsPresentation:
    | { scope: string | undefined; close: (() => void) | undefined }
    | undefined;

  private sessionPresentationKey(sessionKey?: string): string | undefined {
    const state = this.state;
    return state
      ? JSON.stringify([
          gatewayPresentationScope(this.context.gateway).key,
          chatBranchConversationIdentity(state, sessionKey),
        ])
      : undefined;
  }

  protected matchesSessionPresentation(sessionKey: string): boolean {
    return this.sessionPresentationKey() === this.sessionPresentationKey(sessionKey);
  }

  protected readonly onHeaderVersionsOpenChange = (open: boolean, close?: () => void): void => {
    this.headerVersionsPresentation = open
      ? { scope: this.sessionPresentationKey(), close }
      : undefined;
    if (open) {
      this.renewPresentedChatBranches();
    }
  };

  private retireHeaderVersionsPresentation(): void {
    const close = this.headerVersionsPresentation?.close;
    // Closing the native menu publishes another visibility event; retire its
    // owner first so a scope change cannot leave an orphaned loading surface.
    this.headerVersionsPresentation = undefined;
    close?.();
  }

  protected renewPresentedChatBranches(): void {
    const state = this.state;
    const presentation = this.sessionPresentationKey();
    if (this.headerVersionsPresentation?.scope !== presentation) {
      this.retireHeaderVersionsPresentation();
    }
    if (!state || !this.isConnected || !this.presented) {
      return;
    }
    this.syncMobilePresentationSession();
    const mobile = this.mobilePresentation;
    // Only an actual open surface renews demand; retained rows and a previous
    // connection's interest must not enumerate a newly selected conversation.
    if (
      this.headerVersionsPresentation ||
      (this.usesMobileHost &&
        mobile.open &&
        !mobile.suspended &&
        mobile.destination.area === "details" &&
        mobile.destination.page?.details?.kind === "versions")
    ) {
      void loadChatBranches(state);
    }
  }

  protected takeReviewReturn(state: ChatPageHost): HTMLButtonElement | undefined {
    const entry = this.reviewReturn;
    this.reviewReturn = undefined;
    return entry?.content === state.sidebarContent ? entry?.source : undefined;
  }

  protected restoreReviewReturn(
    state: ChatPageHost,
    source: HTMLButtonElement | undefined,
    fallback?: () => void,
  ): void {
    if (!source) {
      return;
    }
    const sessionKey = state.sessionKey;
    state.renderLifecycle.afterCommit(() => {
      const document = source.ownerDocument;
      if (
        this.state !== state ||
        state.sessionKey !== sessionKey ||
        !this.isConnected ||
        this.reviewReturn ||
        document.activeElement !== document.body
      ) {
        return;
      }
      if (
        source.isConnected &&
        !source.disabled &&
        !source.closest("[inert]") &&
        source.checkVisibility()
      ) {
        source.focus({ preventScroll: true });
      } else {
        fallback?.();
      }
    });
  }
  readonly mobilePresentation: {
    session: string;
    open: boolean | undefined;
    exiting: boolean;
    suspended: boolean;
    mode: "dock" | "expanded";
    height: number | undefined;
    sheetHeight: number | undefined;
    reservedHeight: number;
    destination: MobileHostDestination;
    persistentDestination: MobileHostDestination;
    detailsMount: HTMLElement | null;
    source: HTMLElement | undefined;
    composerEditing: boolean;
    publishedKeyboard: boolean | undefined;
    viewportRecovery: { width: number; height: number; reduced: boolean } | undefined;
  } = {
    session: "",
    open: undefined,
    exiting: false,
    suspended: false,
    mode: "dock",
    height: undefined,
    sheetHeight: undefined,
    reservedHeight: 0,
    destination: { area: "panels" },
    persistentDestination: { area: "panels" },
    detailsMount: null,
    source: undefined,
    composerEditing: false,
    publishedKeyboard: undefined,
    viewportRecovery: undefined,
  };

  protected get sessionPresentation(): "desktop" | "mobile" | undefined {
    if (parseCatalogSessionKey(this.state?.sessionKey ?? "")) {
      return undefined;
    }
    return this.mergedChrome ? "mobile" : "desktop";
  }

  protected get usesMobileHost(): boolean {
    return (
      this.mergedChrome &&
      !this.compact &&
      !this.subagentReader &&
      !parseCatalogSessionKey(this.state?.sessionKey ?? "")
    );
  }

  readonly onSidebarPanelOpened = (slot: SidebarSlotId) => {
    const destination = this.mobilePresentation.destination;
    const backTo = destination.area === "details" ? destination : undefined;
    this.navigateMobileHost({ area: "panels", slot, backTo });
  };

  protected layoutRails(
    state: ChatPageHost,
    sidebarLayout: SidebarLayout,
    sessionTitle: string,
    gatewaySnapshot: Parameters<typeof createChatPaneRails>[0]["gatewaySnapshot"],
  ) {
    return createChatPaneRails({
      state,
      sidebarLayout,
      presentation: this.sessionPresentation,
      visibleLayout: this.usesMobileHost ? this.presentSidebarLayout(sidebarLayout) : undefined,
      presentationId: this.presentationId,
      sessionTitle,
      paneLabel: this.paneLabel,
      presented: this.presented,
      gatewaySnapshot,
      setObserverVisibility: this.setSessionObserverVisibility,
      updateSidebarLayout: (layout) => this.commitSidebarLayout(layout),
      onOpenPanel: this.onSidebarPanelOpened,
    });
  }

  private syncMobilePresentationSession(): void {
    const state = this.state;
    if (!state) {
      return;
    }
    const session = this.sessionPresentationKey()!;
    if (session !== this.mobilePresentation.session) {
      this.cancelMobileExit();
      this.mobilePresentation.session = session;
      this.mobilePresentation.open = undefined;
      this.mobilePresentation.suspended = false;
      this.mobilePresentation.mode = "dock";
      this.mobilePresentation.height = undefined;
      this.mobilePresentation.sheetHeight = undefined;
      this.mobilePresentation.reservedHeight = 0;
      this.mobilePresentation.destination = { area: "panels" };
      this.mobilePresentation.persistentDestination = this.mobilePresentation.destination;
      this.mobilePresentation.source = undefined;
      this.mobilePresentation.composerEditing = false;
      this.mobilePresentation.viewportRecovery = undefined;
    }
  }

  protected forgetMobilePresentation(): void {
    this.retireHeaderVersionsPresentation();
    this.mobilePresentation.session = "";
  }

  protected mobileHost(layout: SidebarLayout): ChatMobileHost | undefined {
    if (!this.usesMobileHost) {
      return undefined;
    }
    this.syncMobilePresentationSession();
    const open =
      this.mobilePresentation.open ??
      ((this.routeFace === "dashboard" || this.dashboardExpanded) &&
        (layout.open === true ||
          (sidebarMainPanel(layout)?.slot ?? "conversation") !== "conversation"));
    return {
      scopeKey: this.mobilePresentation.session,
      open,
      exiting: this.mobilePresentation.exiting,
      suspended: this.mobilePresentation.suspended,
      mode: this.mobilePresentation.mode,
      height:
        this.mobilePresentation.destination.page?.presentation === "sheet"
          ? this.mobilePresentation.sheetHeight
          : this.mobilePresentation.height,
      reservedHeight: this.mobilePresentation.reservedHeight,
      destination: this.mobilePresentation.destination,
      detailsMount: this.mobilePresentation.detailsMount,
      setDetailsMount: this.setMobileDetailsMount,
      navigate: (destination, source) => this.navigateMobileHost(destination, source),
      reveal: (source) => this.navigateMobileHost(this.mobilePresentation.destination, source),
      close: () => {
        const visible =
          (this.mobilePresentation.open ?? open) && !this.mobilePresentation.suspended;
        const exitMs = visible ? this.readMobileExitMs() : 0;
        this.cancelMobileExit();
        this.mobilePresentation.open = false;
        this.mobilePresentation.reservedHeight = 0;
        const source = this.mobilePresentation.source;
        const active = source?.ownerDocument.activeElement;
        if (
          source?.isConnected &&
          (this.mobilePresentation.destination.slot !== "link-reader" ||
            active === source ||
            active?.closest(".chat-mobile-host")?.closest("openclaw-chat-pane") === this.element)
        ) {
          source.focus({ preventScroll: true });
        }
        if (exitMs > 0) {
          this.mobilePresentation.exiting = true;
          this.mobileExitTimer = setTimeout(this.finishMobileClose, exitMs);
        } else {
          this.finishMobileClose();
        }
      },
      back: () => {
        const { slot, backTo } = this.mobilePresentation.destination;
        if (backTo) {
          const state = this.state;
          const source = state && slot === "detail" ? this.takeReviewReturn(state) : undefined;
          this.navigateMobileHost(backTo);
          if (state) {
            this.restoreReviewReturn(state, source);
          }
        }
      },
      toggleExpanded: (visibleDockHeight) => {
        if (this.mobilePresentation.destination.page?.expandable === false) {
          return;
        }
        if (this.mobilePresentation.mode === "dock") {
          this.mobilePresentation.reservedHeight = visibleDockHeight;
          this.mobilePresentation.mode = "expanded";
        } else {
          this.mobilePresentation.mode = "dock";
          this.mobilePresentation.reservedHeight = 0;
        }
        this.mobilePresentation.height = undefined;
      },
      resize: (height, mode, reservedHeight) => {
        if (this.mobilePresentation.destination.page?.presentation === "sheet") {
          this.mobilePresentation.sheetHeight = height;
          return;
        }
        this.mobilePresentation.height = height;
        this.mobilePresentation.mode = mode;
        this.mobilePresentation.reservedHeight = reservedHeight;
      },
      keyboardVisible:
        this.mobilePresentation.publishedKeyboard ?? shellViewport.snapshot?.keyboardVisible,
      onComposerEditingChange: this.onMobileComposerEditingChange,
    };
  }

  private mobileExitTimer: ReturnType<typeof setTimeout> | undefined;

  private readMobileExitMs(): number {
    const region = this.sidebarRegionElement;
    if (!region || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return 0;
    }
    const duration = getComputedStyle(region).getPropertyValue("--motion-sheet-duration").trim();
    const value = Number.parseFloat(duration) || 0;
    return duration.endsWith("ms") ? value : value * 1000;
  }

  private cancelMobileExit(): void {
    clearTimeout(this.mobileExitTimer);
    this.mobileExitTimer = undefined;
    this.mobilePresentation.exiting = false;
  }

  private readonly finishMobileClose = (): void => {
    this.cancelMobileExit();
    this.mobilePresentation.sheetHeight = undefined;
    if (this.mobilePresentation.destination.transient) {
      this.mobilePresentation.destination = this.mobilePresentation.persistentDestination;
    }
    this.syncMobileObserverVisibility();
  };

  private readonly setMobileDetailsMount = (element: HTMLElement | null): void => {
    if (element !== this.mobilePresentation.detailsMount) {
      this.mobilePresentation.detailsMount = element;
    }
  };

  private readonly onMobileComposerEditingChange = (editing: boolean): void => {
    if (!this.usesMobileHost || editing === this.mobilePresentation.composerEditing) {
      return;
    }
    this.mobilePresentation.composerEditing = editing;
    const previousSuspended = this.mobilePresentation.suspended;
    const viewport = shellViewport.snapshot;
    if (editing) {
      this.mobilePresentation.suspended = true;
      this.mobilePresentation.viewportRecovery = viewport
        ? {
            width: viewport.width,
            height: viewport.keyboardVisible
              ? Math.max(viewport.layoutHeight, viewport.focusHeight ?? 0)
              : viewport.height,
            reduced: viewport.keyboardVisible,
          }
        : undefined;
    } else if (!this.mobilePresentation.viewportRecovery) {
      this.mobilePresentation.suspended = false;
    }
    if (previousSuspended !== this.mobilePresentation.suspended) {
      this.syncMobileObserverVisibility();
    }
    this.onMobileViewportChange();
  };

  private readonly onMobileViewportChange = (): void => {
    const viewport = shellViewport.snapshot;
    const recovery = this.mobilePresentation.viewportRecovery;
    const previousSuspended = this.mobilePresentation.suspended;
    if (viewport && recovery && this.mobilePresentation.suspended && viewport.nativeScale) {
      if (viewport.width !== recovery.width) {
        this.mobilePresentation.viewportRecovery = viewport.keyboardVisible
          ? {
              width: viewport.width,
              height: Math.max(viewport.layoutHeight, viewport.focusHeight ?? 0),
              reduced: true,
            }
          : undefined;
        this.mobilePresentation.suspended = viewport.keyboardVisible;
      } else if (viewport.height < recovery.height - 1) {
        recovery.reduced = true;
      } else if (recovery.reduced || !this.mobilePresentation.composerEditing) {
        this.mobilePresentation.viewportRecovery = undefined;
        this.mobilePresentation.suspended = false;
      }
    }
    const suspensionChanged = previousSuspended !== this.mobilePresentation.suspended;
    if (suspensionChanged) {
      this.syncMobileObserverVisibility();
    }
    if (
      suspensionChanged ||
      this.mobilePresentation.publishedKeyboard !== viewport?.keyboardVisible
    ) {
      this.mobilePresentation.publishedKeyboard = viewport?.keyboardVisible;
    }
  };

  observeMobileViewport(): () => void {
    this.onMobileViewportChange();
    return shellViewport.subscribe(this.onMobileViewportChange);
  }

  protected navigateMobileHost(destination: MobileHostDestination, source?: HTMLElement): void {
    if (!this.usesMobileHost) {
      return;
    }
    this.syncMobilePresentationSession();
    if (destination.page?.key !== this.mobilePresentation.destination.page?.key) {
      this.mobilePresentation.sheetHeight = undefined;
    }
    this.mobilePresentation.destination = destination;
    if (!destination.transient) {
      this.mobilePresentation.persistentDestination = destination;
    }
    this.cancelMobileExit();
    this.mobilePresentation.open = true;
    this.mobilePresentation.suspended = false;
    this.mobilePresentation.viewportRecovery = undefined;
    if (source) {
      this.mobilePresentation.source = source;
    }
    if (
      destination.area === "details" &&
      !destination.page &&
      this.mobilePresentation.detailsMount
    ) {
      this.mobilePresentation.detailsMount.scrollTop = 0;
    }
    this.syncMobileObserverVisibility();
  }

  private syncMobileObserverVisibility(): void {
    this.renewPresentedChatBranches();
    const layout = this.state?.sidebarLayout;
    if (layout?.columns[0]?.panels.some((panel) => panel.slot === "companion")) {
      this.setSessionObserverVisibility(this.isSlotShown(layout, "companion"));
    }
  }

  protected sessionCompanionHydrationKey = "";
  protected sessionCompanionFocusGeneration = 0;
  private sessionCompanionPresented = false;
  readonly companionIntents: {
    focusRequest?: () => boolean;
    processesShowRequest?: () => ChatProcessShowRequest | undefined;
    subagentsShowRequest?: () => string | null | undefined;
    sideFocusOrigin?: () => HTMLElement | null;
  } = { focusRequest: undefined, subagentsShowRequest: undefined, sideFocusOrigin: undefined };
  readonly sessionCompanionThreads = new ChatSessionCompanionThreads({
    scope: (sessionKey, agentId) => {
      const state = this.state;
      if (!state) {
        return null;
      }
      const conversation = resolveUiConversationIdentity(state, sessionKey, agentId);
      if (isIncognitoComposerScope(state, conversation)) {
        return null;
      }
      const scope = resolveChatComposerDurableScope(state, conversation);
      return scope ? { ...scope, scopeKey: `comments:v1:${scope.scopeKey}` } : null;
    },
    onError: () => {
      if (this.state) {
        reportChatComposerDraftStorageError(this.state);
      }
    },
  });
  protected readonly setSessionObserverVisibility = (visible: boolean) => {
    void sendSessionObserverVisibility(this.context.gateway.snapshot, visible).catch(
      () => undefined,
    );
  };

  protected restorePaneSidebarLayout(layout: SidebarLayout): SidebarLayout {
    if (
      !this.compact &&
      (!isNativeMobileHost() || this.routeFace === "dashboard" || this.dashboardExpanded)
    ) {
      return layout;
    }
    const conversation = layout.columns[0]?.panels.find((panel) => panel.slot === "conversation");
    const restored = conversation ? promoteSidebarPanel(layout, conversation.id) : layout;
    return { ...restored, open: false, expanded: false };
  }

  protected setChatSidePanelOpen(open: boolean, layout?: SidebarLayout): void {
    if (this.usesMobileHost) {
      if (open || this.mobilePresentation.suspended) {
        this.navigateMobileHost(
          this.mobilePresentation.destination.area === "panels"
            ? this.mobilePresentation.destination
            : { area: "panels" },
        );
      } else {
        this.mobileHost(layout ?? this.state!.sidebarLayout)?.close();
      }
      return;
    }
    const state = this.state;
    if (!state) {
      return;
    }
    const renderedLayout = layout ?? state.sidebarLayout;
    const nextLayout = setSidebarOpen(renderedLayout, open);
    if (renderedLayout.columns[0]?.panels.some((panel) => panel.slot === "companion")) {
      this.setSessionObserverVisibility(isSidebarSlotVisible(nextLayout, "companion"));
    }
    this.commitSidebarLayout(
      nextLayout,
      sidebarMainPanel(renderedLayout)?.slot === "dashboard"
        ? { dashboardPresentation: "personal" }
        : undefined,
    );
  }

  protected toggleConversationPanel(layout: SidebarLayout): void {
    const changeSlot = isSidebarSlotVisible(layout, "conversation") ? closeSlot : openSlot;
    const nextLayout = changeSlot(layout, "conversation");
    this.commitSidebarLayout(nextLayout, { dashboardPresentation: "personal" });
    if (layout.columns[0]?.panels.some((panel) => panel.slot === "companion")) {
      this.setSessionObserverVisibility(isSidebarSlotVisible(nextLayout, "companion"));
    }
  }

  private sideForkPending = false;

  protected async openSessionCompanion(
    state: ChatPageHost,
    question: string,
    draft = "",
  ): Promise<void> {
    if (this.sideForkPending || !this.onPaneSessionChange || this.state !== state) {
      return;
    }
    const parentSessionKey = state.sessionKey;
    const client = state.client;
    const agentId = resolveChatAgentId(state);
    const row = selectedChatSessionRow(state);
    const current = () =>
      this.isConnected &&
      this.state === state &&
      state.client === client &&
      state.sessionKey === parentSessionKey &&
      resolveChatAgentId(state) === agentId;
    this.sideForkPending = true;
    try {
      const created = await state.sessions.createResult({
        agentId,
        parentSessionKey,
        fork: true,
        ...(row?.hasActiveRun || state.chatRunId ? { forkFrom: "last-completed" as const } : {}),
        ...(isIncognitoSessionKey(parentSessionKey) ? { incognito: true } : {}),
        ...(question ? { message: question } : {}),
      });
      if (!current()) {
        return;
      }
      if (!created) {
        throw new Error(state.sessionsError ?? t("newSession.createFailed"));
      }
      const rejected = created.initialRun.status === "rejected" ? created.initialRun : undefined;
      this.onPaneSessionChange(this.paneId, created.key, {
        splitRight: { draft: rejected ? question : draft },
      });
      if (rejected) {
        showToast({ severity: "error", message: rejected.error });
      }
    } catch (error) {
      if (current()) {
        showToast({ severity: "error", message: formatUiError(error) });
        if (question && !state.chatMessage) {
          state.handleChatDraftChange(question);
        }
      }
    } finally {
      this.sideForkPending = false;
    }
  }

  protected showSubagents(subagentKey: string | null, focus = false): void {
    const sessionKey = this.state?.sessionKey;
    const take = () => {
      if (this.companionIntents.subagentsShowRequest === take) {
        this.companionIntents.subagentsShowRequest = undefined;
      }
      return this.state?.sessionKey === sessionKey ? subagentKey : undefined;
    };
    this.companionIntents.subagentsShowRequest = take;
    this.requestBackgroundPanel("subagents", "open");
    if (focus) {
      void this.focusSidePanel("subagents");
    }
  }

  protected readonly openContextPanel = (): void => {
    this.requestBackgroundPanel("context", "open");
    void this.focusSidePanel("context");
  };

  private async focusSidePanel(slot: SidebarSlotId): Promise<void> {
    const state = this.state;
    if (!state) {
      return;
    }
    const sessionKey = state.sessionKey;
    await customElements.whenDefined("openclaw-chat-sidebar-region");
    await new Promise<void>((resolve) => {
      state.renderLifecycle.afterCommit(() => resolve(), resolve);
    });
    const region = this.sidebarRegionView;
    await region?.updateComplete;
    if (
      this.isConnected &&
      this.state === state &&
      state.sessionKey === sessionKey &&
      this.isSlotShown(state.sidebarLayout, slot)
    ) {
      region?.focusActiveSideTab({ preventScroll: true });
    }
  }

  protected presentSidebarLayout(savedLayout: SidebarLayout): SidebarLayout {
    const layout =
      !savedLayout.columns[0]?.panels.some((panel) => panel.slot === "companion") ||
      canPresentGatewayMethod(
        this.context.gateway.snapshot,
        "sessions.companion.state",
        "operator.read",
      )
        ? savedLayout
        : closeSlot(savedLayout, "companion");
    const mobile = this.mobileHost(layout);
    if (mobile) {
      return presentMobileSidebarLayout(layout, mobile);
    }
    return this.mergedChrome ? presentNarrowSidebarLayout(layout, { allPanels: true }) : layout;
  }

  protected isSlotShown(layout: SidebarLayout, slot: SidebarSlotId): boolean {
    return isSidebarSlotVisible(this.presentSidebarLayout(layout), slot);
  }

  protected requestBackgroundPanel(
    slot: "subagents" | "processes" | "context",
    intent: "open" | "close" | "toggle",
    processTarget?: ChatProcessShowRequest,
  ): void {
    const state = this.state;
    if (!state) {
      return;
    }
    const closing =
      intent === "close" ||
      (intent === "toggle" &&
        (this.usesMobileHost
          ? this.isSlotShown(state.sidebarLayout, slot)
          : isSidebarSlotVisible(state.sidebarLayout, slot)));
    if (slot === "processes" && !closing) {
      const readIdentity = () =>
        JSON.stringify([
          gatewayPresentationScope(this.context.gateway).key,
          this.state?.sessionKey,
          this.state && resolveChatAgentId(this.state),
          this.state && selectedChatSessionRow(this.state)?.sessionId,
        ]);
      const identity = readIdentity();
      const target = processTarget ?? { instanceId: null, fromDetails: false };
      const take = () => {
        if (this.companionIntents.processesShowRequest === take) {
          this.companionIntents.processesShowRequest = undefined;
        }
        return readIdentity() === identity ? target : undefined;
      };
      this.companionIntents.processesShowRequest = take;
    }
    let origin: HTMLElement | null = null;
    if (!closing && this.paneWidth < SIDEBAR_NARROW_BREAKPOINT_PX) {
      const active = this.element.ownerDocument.activeElement;
      origin = active instanceof HTMLElement && this.element.contains(active) ? active : null;
      const take = () => {
        if (this.companionIntents.sideFocusOrigin === take) {
          this.companionIntents.sideFocusOrigin = undefined;
        }
        return origin;
      };
      this.companionIntents.sideFocusOrigin = take;
    }
    this.commitSidebarLayout(
      closing ? closeSlot(state.sidebarLayout, slot) : openSlot(state.sidebarLayout, slot),
    );
    if (!closing) {
      this.navigateMobileHost({ area: "panels", slot }, origin ?? undefined);
    }
  }

  protected syncSessionCompanionPresentation(presented: boolean): void {
    if (
      this.sessionCompanionPresented === presented &&
      (presented || this.companionIntents.focusRequest === undefined)
    ) {
      return;
    }
    this.sessionCompanionPresented = presented;
    if (presented && this.state) {
      this.companionIntents.focusRequest ??= this.captureSessionCompanionFocus(
        this.state,
      ).requestFocus;
    } else {
      this.sessionCompanionFocusGeneration += 1;
      this.companionIntents.focusRequest = undefined;
    }
  }

  private captureSessionCompanionFocus(pageState: ChatPageHost) {
    const sessionKey = pageState.sessionKey;
    const agentId = resolveChatAgentId(pageState);
    const generation = this.connectionGeneration;
    const focusGeneration = this.sessionCompanionFocusGeneration;
    const composer = getChatComposerState(this.presentationId);
    const editRevision = composer.editRevision;
    const draft = pageState.chatMessage;
    const ownsFocus = () =>
      this.state === pageState &&
      pageState.sessionKey === sessionKey &&
      resolveChatAgentId(pageState) === agentId &&
      this.connectionGeneration === generation &&
      this.sessionCompanionFocusGeneration === focusGeneration &&
      composer.editRevision === editRevision &&
      pageState.chatMessage === draft &&
      this.sessionCompanionPresented &&
      (this.element.ownerDocument.activeElement === this.element.ownerDocument.body ||
        this.element.contains(this.element.ownerDocument.activeElement)) &&
      this.isConnected &&
      this.active &&
      this.visuallyPresented &&
      this.presented;
    const requestFocus = () => {
      if (this.companionIntents.focusRequest === requestFocus) {
        this.companionIntents.focusRequest = undefined;
      }
      return ownsFocus();
    };
    return { ownsFocus, requestFocus };
  }

  protected readonly submitSessionCompanionQuestion = async (
    question: string | ChatSessionCompanionTurn,
  ) => {
    const state = this.state;
    if (!state || !state.sessionKey) {
      return;
    }
    const { sessionKey, client, connected } = state;
    const agentId = resolveChatAgentId(state);

    const text = typeof question === "string" ? question : question.question;
    if (!text.trim()) {
      return;
    }
    if (!connected || !client) {
      this.sessionCompanionThreads.setDraft(sessionKey, text, agentId);
      return;
    }
    const attachments =
      typeof question === "string"
        ? this.sessionCompanionThreads.view(sessionKey, agentId).attachments
        : question.attachments;
    if (
      attachments?.some((attachment) => !attachment.selectionAnnotation) &&
      !uploadsEnabled(state.uploadConfig)
    ) {
      showToast({ severity: "error", message: uploadsDisabledMessage() });
      return;
    }
    const ask = createSessionCompanionAsk(
      client,
      agentId,
      state.uploadConfig,
      this.sessionCompanionThreads.view(sessionKey, agentId).modelSelection,
    );
    await this.sessionCompanionThreads.submit(sessionKey, question, ask, agentId);
  };

  protected readonly stageSessionCompanionAttachment = (
    attachment: ChatAttachment,
    sourceSessionKey: string,
  ): boolean => {
    const state = this.state;
    if (!state || state.sessionKey !== sourceSessionKey || !attachment.selectionAnnotation) {
      return false;
    }
    if (this.sideForkPending) {
      return false;
    }
    void this.openSessionCompanion(
      state,
      "",
      formatChatSelectionQuote(attachment.selectionAnnotation),
    );
    return true;
  };

  protected hydrateSessionCompanion(sessionKey: string): void {
    const state = this.state;
    if (
      !state?.connected ||
      !state.client ||
      !sessionKey ||
      parseCatalogSessionKey(sessionKey) ||
      !canCallGatewayMethod(
        this.context.gateway.snapshot,
        "sessions.companion.state",
        "operator.read",
      )
    ) {
      return;
    }
    const agentId = resolveChatAgentId(state);
    const hydrationKey = `${this.connectionGeneration}\0${agentId}\0${sessionKey}`;
    if (this.sessionCompanionHydrationKey === hydrationKey) {
      return;
    }
    this.sessionCompanionHydrationKey = hydrationKey;
    void this.sessionCompanionThreads.hydrate(
      sessionKey,
      (key) =>
        state.client!.request<SessionsCompanionStateResult>("sessions.companion.state", {
          sessionKey: key,
          ...(agentId ? { agentId } : {}),
        }),
      agentId,
    );
  }
}
