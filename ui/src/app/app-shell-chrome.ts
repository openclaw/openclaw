import { DEFAULT_SETTINGS_ROUTE, isSettingsTakeover } from "../app-navigation.ts";
import { isSessionRouteId, routeIdFromPath, sameRouteLocation } from "../app-route-paths.ts";
import {
  applyCommandPaletteTargetEvent,
  COMMAND_PALETTE_OPEN_EVENT,
  COMMAND_PALETTE_TARGET_EVENT,
  isCommandPaletteShortcut,
  SHELL_NAV_DRAWER_TOGGLE_EVENT,
  shellNavDrawerTriggerFromEvent,
  type CommandPaletteTargetDetail,
} from "../components/command-palette-contract.ts";
import type { ExecApprovalFocusOrigin } from "../components/exec-approval-solid.tsx";
import { activeElement, tabbableElements } from "../components/focus-navigation.ts";
import { registryFor } from "../components/overlay-registry.ts";
import {
  BROWSER_PANEL_TOGGLE_EVENT,
  LINK_READER_PANEL_TOGGLE_EVENT,
  CUSTODIAN_PANEL_TOGGLE_EVENT,
  HOME_PANEL_TOGGLE_EVENT,
  DEBUG_OVERLAY_REQUEST_EVENT,
  DESKTOP_PANEL_TOGGLE_EVENT,
  isHomePanelShortcut,
  isTerminalPanelShortcut,
  KEYBOARD_SHORTCUTS_REQUEST_EVENT,
  TERMINAL_PANEL_TOGGLE_EVENT,
  TERMINAL_PANEL_DOCK_BOTTOM_EVENT,
} from "../components/panel-toggle-contract.ts";
import { focusWithoutTooltip } from "../components/tooltip.ts";
import {
  KEYBOARD_SHORTCUT_COMBOS,
  matchesShortcutCombo,
  resolveNewSessionShortcut,
} from "../lib/keyboard-shortcut-contract.ts";
import { listen } from "../lib/reactive/listener.ts";
import { isTerminalAvailable } from "../lib/terminal-availability.ts";
import {
  CHAT_HISTORY_RECOVERY_CHANGED_EVENT,
  CHAT_PANE_LIFECYCLE_CHANGED_EVENT,
} from "../pages/chat/chat-history-events.ts";
import {
  readDebugOverlayMode,
  shouldCloseDebugOverlay,
  type DebugOverlayMode,
} from "../pages/debug/debug-overlay-state.ts";
import { ShellCommandPaletteOwner } from "./app-shell-command-palette-loading.ts";
import {
  SHELL_COMPONENT_TAGS,
  shellComponentForAction,
  shellComponentElement,
  type ShellComponent,
  type ShellOwnedElements,
} from "./app-shell-components.ts";
import type { ShellNavigationCapability } from "./app-shell-navigation.ts";
import { openShellNewSession, type ShellNewSessionHost } from "./app-shell-new-session.ts";
import { ShellPanelOwner, type ShellPanelHost } from "./app-shell-panels.ts";
import type { ApplicationNavigationOptions } from "./context.ts";
import {
  clearLazyShellAction,
  lazyShellEvent,
  persistLazyShellAction,
  readLazyShellAction,
  SHELL_APPROVALS_OPEN_EVENT,
  type LazyShellEvent,
} from "./lazy-shell-action.ts";
import {
  observeNavigationLayout,
  isMobileNavLayout,
  usesBrowserDrawer,
} from "./mobile-nav-layout.ts";
import {
  isNativeEmbedHost,
  isNativeMobileHost,
  NATIVE_HISTORY_STATE_EVENT,
  readNativeHistoryState,
  type NativeHistoryState,
} from "./native-web-chrome.ts";
import { NavDrawerSwipeLoader } from "./nav-drawer-swipe-loader.ts";
import {
  NAVIGATION_AUTO_COLLAPSE_IDLE,
  NAVIGATION_OPENED_BY_USER,
  nextNavigationAutoCollapse,
  type NavigationAutoCollapse,
} from "./navigation-auto-collapse.ts";
import {
  NAVIGATION_RAIL_WIDTH,
  dismissNavigationTransientSurfaces,
  dispatchNativeSessionShortcut,
  handleNavDrawerKeydown,
  setToastInNavDrawer,
  visibleNavDrawerToggle,
  type NavDrawerCloseOptions,
  type ShellNavigationElements,
  type ShellNavigationSurfaces,
} from "./navigation-surface.ts";
import { isCustodianPanelAvailable, isHomePanelAvailable } from "./panel-availability.ts";
import { retryStaleChunkReloadWhenReachable } from "./stale-chunk-reload.ts";

let nativeCommandsOwner: (() => void)[] | undefined;

type PendingLazyShellAction = LazyShellEvent & { approvalFocusOrigin?: ExecApprovalFocusOrigin };

export interface ShellChromeHost
  extends ShellNewSessionHost, ShellPanelHost, ShellNavigationElements, ShellNavigationSurfaces {
  readonly shellNavigation: ShellNavigationCapability;
  readonly elements: ShellOwnedElements;
  readonly element: HTMLElement;
  readonly isConnected: boolean;
  readonly workspaceChromeVisible: boolean;
  readonly activeSessionKey: string;
  readonly updateComplete: Promise<boolean>;
  readonly queryRenderedElement: (tagName: string) => Element | null;
  navDrawerOpen: boolean;
  readonly initialConnectionPending?: boolean;
  desktopNavigationExpanded: boolean;
  navigationAutoCollapse: NavigationAutoCollapse;
  navDrawerTrigger: HTMLElement | null;
  setNativeHistoryState(state: NativeHistoryState): void;
  commandPaletteTarget: CommandPaletteTargetDetail | undefined;
  invalidate(): void;
  invalidateViewport(sessionOnly: boolean): void;
  closeNavDrawer(options?: NavDrawerCloseOptions): void;
}

export class ShellChromeOwner {
  readonly panels: ShellPanelOwner;
  private readonly palette: ShellCommandPaletteOwner;
  private pendingLazyAction: PendingLazyShellAction | null = readLazyShellAction();
  private readonly requestedComponents = new Set<ShellComponent>();
  private listeners: (() => void)[] | undefined;
  private readonly navDrawerSwipe: NavDrawerSwipeLoader;
  private contentWidth: number | undefined;
  private navDrawerFocusFrame: number | undefined;
  private claimedSessionKey: string | null = null;
  constructor(private readonly host: ShellChromeHost) {
    this.palette = new ShellCommandPaletteOwner(host, {
      request: (event) => this.requestShellComponent("palette", event),
      clear: (event) => this.clearPendingLazyAction(event),
      cancel: () => this.cancelPendingLazyAction(),
      pending: () => this.pendingLazyAction?.eventType === COMMAND_PALETTE_OPEN_EVENT,
    });
    this.panels = new ShellPanelOwner(host, (component, event) =>
      this.requestShellComponent(component, event),
    );
    this.navDrawerSwipe = new NavDrawerSwipeLoader(host, () => this.toggleNavigationSurface());
  }

  connect(): void {
    this.disconnect();
    this.pendingLazyAction = readLazyShellAction();
    const host = this.host;
    host.setNativeHistoryState(readNativeHistoryState());
    this.listeners = [
      listen(host.element, COMMAND_PALETTE_TARGET_EVENT, this.handleCommandPaletteTarget),
      listen(document, "keydown", this.handleDocumentKeydown, { capture: true }),
      listen(document, "keydown", this.handleDocumentKeydownBubble),
      listen(document, "keyup", this.releaseSessionShortcut, { capture: true }),
      listen(window, "blur", this.releaseSessionShortcut),
      listen(window, "openclaw:native-previous-session", () =>
        dispatchNativeSessionShortcut(host.element, "["),
      ),
      listen(window, "openclaw:native-next-session", () =>
        dispatchNativeSessionShortcut(host.element, "]"),
      ),
      listen(window, "dragover", this.handleUnhandledFileDrag),
      listen(window, "drop", this.handleUnhandledFileDrag),
      observeNavigationLayout(this.handleWindowResize),
    ];
    const navigation = window.navigation;
    if (navigation) {
      // WebKit advances its history cursor before canceling same-document Back.
      // Remove after a WebKit HistoryController cursor-restore fix passes the
      // unguarded canceled-Back/Forward/draft regression.
      const canCancelBack = navigator.vendor !== "Apple Computer, Inc.";
      this.listeners.push(
        listen(navigation, "navigate", (event) => {
          if (event.defaultPrevented) {
            return;
          }
          const current = navigation.currentEntry;
          const canonical = host.context?.canonicalHistoryWrite;
          // Canonical URL cleanup continues the selected destination; unrelated navigation
          // retires its pending focus.
          const continuesNavigation =
            canonical &&
            event.navigationType === "replace" &&
            event.destination.sameDocument &&
            current?.url &&
            sameRouteLocation(new URL(current.url), canonical.source) &&
            sameRouteLocation(new URL(event.destination.url), canonical.destination);
          if (!continuesNavigation) {
            this.cancelNavDrawerFocus();
          }
          if (
            event.navigationType !== "traverse" ||
            !event.destination.sameDocument ||
            !current ||
            event.destination.index === current.index ||
            !host.navDrawerOpen ||
            !usesBrowserDrawer(isMobileNavLayout()) ||
            isNativeMobileHost()
          ) {
            return;
          }
          const restoreFocus =
            event.destination.index < current.index &&
            event.userInitiated &&
            event.cancelable &&
            canCancelBack;
          // Cancel browser Back before history commits; app-owned returns must still run.
          if (restoreFocus) {
            event.preventDefault();
          }
          host.closeNavDrawer({ restoreFocus });
        }),
      );
    }
    for (const type of [CHAT_HISTORY_RECOVERY_CHANGED_EVENT, CHAT_PANE_LIFECYCLE_CHANGED_EVENT]) {
      this.listeners.push(listen(host.element, type, () => host.invalidate()));
    }
    for (const [type, listener] of [
      [COMMAND_PALETTE_OPEN_EVENT, this.palette.open],
      [SHELL_NAV_DRAWER_TOGGLE_EVENT, this.handleShellNavDrawerToggle],
      [DEBUG_OVERLAY_REQUEST_EVENT, this.handleDebugOverlayRequest],
      [KEYBOARD_SHORTCUTS_REQUEST_EVENT, this.handleKeyboardShortcutsRequest],
      [NATIVE_HISTORY_STATE_EVENT, this.handleNativeHistoryState],
      ["openclaw:native-toggle-sidebar", () => this.toggleNavigationSurface()],
      ["openclaw:native-open-search", this.openPalette],
      ["openclaw:native-toggle-search", this.handleNativeToggleSearch],
      ["openclaw:native-new-session", this.handleNativeNewSession],
      ["openclaw:native-navigate", this.handleNativeNavigate],
      [TERMINAL_PANEL_TOGGLE_EVENT, this.panels.handleDeferredTerminalToggle],
      [TERMINAL_PANEL_DOCK_BOTTOM_EVENT, this.panels.handleDeferredTerminalDock],
      [BROWSER_PANEL_TOGGLE_EVENT, this.panels.handleDeferredBrowserToggle],
      [LINK_READER_PANEL_TOGGLE_EVENT, this.panels.handleDeferredLinkReaderToggle],
      [DESKTOP_PANEL_TOGGLE_EVENT, this.panels.handleDeferredDesktopToggle],
      [CUSTODIAN_PANEL_TOGGLE_EVENT, this.handleAssistantToggleBeforeMount],
      [HOME_PANEL_TOGGLE_EVENT, this.handleAssistantToggleBeforeMount],
      [SHELL_APPROVALS_OPEN_EVENT, this.handleApprovalsOpen],
    ] as const) {
      this.listeners.push(listen(window, type, listener));
    }
    this.navDrawerSwipe.connect();
    if (isMobileNavLayout()) {
      this.navDrawerSwipe.load();
    }
    nativeCommandsOwner = this.listeners;
    Object.assign(window, { __OPENCLAW_NATIVE_COMMANDS_READY__: true });
    window.dispatchEvent(new Event("openclaw:native-commands-state"));
  }

  disconnect(): void {
    this.cancelNavDrawerFocus();
    this.commandPaletteLoading.clear();
    const listenerOwner = this.listeners;
    this.listeners?.forEach((stop) => stop());
    this.listeners = undefined;
    this.navDrawerSwipe.disconnect();
    if (listenerOwner && nativeCommandsOwner === listenerOwner) {
      nativeCommandsOwner = undefined;
      Object.assign(window, { __OPENCLAW_NATIVE_COMMANDS_READY__: false });
      window.dispatchEvent(new Event("openclaw:native-commands-state"));
    }
  }

  readonly toggleNavigationSurface = (trigger?: HTMLElement): void => {
    const host = this.host;
    const context = host.context;
    if (
      !context ||
      host.onboardingMode ||
      (host.initialConnectionPending && isMobileNavLayout()) ||
      (isSettingsTakeover(
        host.routeState.routeId,
        host.context?.gateway.snapshot.hello?.controlUiTabs,
        host.routeState.location,
        host.context?.basePath,
      ) &&
        !isMobileNavLayout())
    ) {
      return;
    }
    if (isMobileNavLayout()) {
      this.cancelNavDrawerFocus();
      this.navDrawerSwipe.load();
      if (host.navDrawerOpen) {
        host.closeNavDrawer({ restoreFocus: true });
        return;
      }
      host.navDrawerTrigger = trigger ?? visibleNavDrawerToggle(host) ?? null;
      host.navDrawerOpen = true;
      setToastInNavDrawer(host, true);
      void host.updateComplete.then(() => {
        if (!host.isConnected || !host.navDrawerOpen) {
          return;
        }
        this.navDrawerSwipe.reset();
        const drawer = host.navDrawerElement;
        if (drawer) {
          const [target = drawer] = tabbableElements(drawer.children);
          focusWithoutTooltip(target, { preventScroll: true });
        }
      });
      return;
    }
    const nextNavCollapsed =
      host.navDrawerOpen ||
      !(
        (context.navigation.snapshot.navCollapsed || host.navigationAutoCollapse.collapsed) &&
        !host.desktopNavigationExpanded
      );
    if (nextNavCollapsed) {
      this.dismissSidebarTransientMenus();
    }
    const activeRailView = host.navigationSidebar.activeNavigationViewElement?.();
    host.closeNavDrawer();
    this.showNavigation(!nextNavCollapsed);
    if (nextNavCollapsed) {
      void host.updateComplete.then(() => this.restoreFocusTo(activeRailView));
    }
  };

  private finishNavigationMotion(): void {
    void this.host.updateComplete.then(() => {
      const { shellElement, navDrawerElement, navBackdropElement } = this.host;
      for (const element of [shellElement, navDrawerElement, navBackdropElement]) {
        for (const animation of element?.getAnimations() ?? []) {
          if (
            animation instanceof CSSTransition &&
            (element !== shellElement || animation.transitionProperty === "grid-template-columns")
          ) {
            animation.finish();
          }
        }
      }
    });
  }

  restoreFocusTo = (target: HTMLElement | null | undefined): void =>
    focusWithoutTooltip(
      target?.isConnected && target.checkVisibility() ? target : this.host.contentElement,
    );

  private cancelNavDrawerFocus(): void {
    if (this.navDrawerFocusFrame !== undefined) {
      cancelAnimationFrame(this.navDrawerFocusFrame);
      this.navDrawerFocusFrame = undefined;
    }
  }

  readonly closeNavDrawer = (options: NavDrawerCloseOptions = {}): void => {
    this.cancelNavDrawerFocus();
    const host = this.host;
    const focusBeforeClose = activeElement(host.element);
    const { navDrawerOpen: drawerWasOpen, navDrawerTrigger: trigger } = host;
    if (drawerWasOpen) {
      this.dismissSidebarTransientMenus();
      this.navDrawerSwipe.reset();
    }
    setToastInNavDrawer(host, false);
    host.navDrawerOpen = false;
    host.navDrawerTrigger = null;
    if (drawerWasOpen && options.finishMotion) {
      this.finishNavigationMotion();
    }
    if (drawerWasOpen && options.restoreFocus) {
      // Inertness settles on render; only this close may return focus afterward.
      // A later navigation, reopen, disconnect or user focus supersedes it.
      this.navDrawerFocusFrame = requestAnimationFrame(() => {
        this.navDrawerFocusFrame = undefined;
        const focused = activeElement(host.element);
        if (
          host.isConnected &&
          !host.navDrawerOpen &&
          (focused === focusBeforeClose || focused === document.body)
        ) {
          this.restoreFocusTo(options.restoreFocus === "content" ? host.contentElement : trigger);
        }
      });
    }
  };

  readonly showNavigation = (visible: boolean): void => {
    const host = this.host;
    host.desktopNavigationExpanded = false;
    host.navigationAutoCollapse = visible
      ? nextNavigationAutoCollapse(NAVIGATION_OPENED_BY_USER, this.centerColumnWidth(), false)
      : NAVIGATION_AUTO_COLLAPSE_IDLE;
    host.context?.navigation.update({ navCollapsed: !visible });
  };

  readonly fitNavigationToContent = (contentWidth: number): void => {
    if (contentWidth === 0) {
      return;
    }
    const host = this.host;
    const firstFit = this.contentWidth === undefined;
    this.contentWidth = contentWidth;
    const previous = host.navigationAutoCollapse;
    host.navigationAutoCollapse = nextNavigationAutoCollapse(
      previous,
      this.centerColumnWidth(),
      host.context?.navigation.snapshot.navCollapsed ?? false,
    );
    if (firstFit && host.navigationAutoCollapse.collapsed !== previous.collapsed) {
      this.finishNavigationMotion();
    }
  };

  private centerColumnWidth(): number | null {
    const host = this.host;
    const context = host.context;
    const rightDockWidth = (host.shellElement?.clientWidth ?? 0) - (this.contentWidth ?? 0);
    if (
      this.contentWidth === undefined ||
      rightDockWidth < 1 ||
      !context ||
      host.onboardingMode ||
      isNativeEmbedHost() ||
      isMobileNavLayout()
    ) {
      return null;
    }
    const railWidth = host.shellElement?.classList.contains("shell--navigation-rail")
      ? NAVIGATION_RAIL_WIDTH
      : 0;
    return this.contentWidth - railWidth - context.navigation.snapshot.navWidth;
  }

  readonly handleNativeToggleSearch = (event: Event): void => {
    event.preventDefault();
    this.togglePalette();
  };

  readonly handleNativeNewSession = (): void => {
    openShellNewSession(this.host, "native");
  };

  readonly handleNativeNavigate = (event: Event): void => {
    const detail = (event as CustomEvent<{ path?: unknown; search?: unknown; hash?: unknown }>)
      .detail;
    const path = detail?.path;
    const schemeCandidate = typeof path === "string" ? path.slice(1) : "";
    if (
      typeof path !== "string" ||
      !path.startsWith("/") ||
      path.startsWith("//") ||
      /^[a-z][a-z\d+.-]*:/i.test(schemeCandidate)
    ) {
      return;
    }
    const routeId = routeIdFromPath(path);
    const context = this.host.context;
    if (!routeId || !context) {
      return;
    }
    event.preventDefault();
    const options: ApplicationNavigationOptions = { pathname: `${context.basePath}${path}` };
    const search = detail?.search;
    if (typeof search === "string" && search.startsWith("?") && !search.includes("#")) {
      options.search = search;
    }
    if (typeof detail.hash === "string" && detail.hash.startsWith("#")) {
      options.hash = detail.hash;
    }
    this.host.shellNavigation.navigate(routeId, options);
  };

  readonly handleNativeHistoryState = (event: Event): void => {
    const detail = (event as CustomEvent<NativeHistoryState>).detail;
    if (typeof detail?.canGoBack !== "boolean" || typeof detail.canGoForward !== "boolean") {
      return;
    }
    this.host.setNativeHistoryState(detail);
  };

  private readonly handleWindowResize = (mobileNavLayout: boolean): void => {
    const host = this.host;
    const dismissedSidebarMenus =
      mobileNavLayout && !host.navDrawerOpen && this.dismissSidebarTransientMenus();
    if (mobileNavLayout) {
      this.navDrawerSwipe.load();
      host.desktopNavigationExpanded = false;
    } else if (host.navDrawerOpen) {
      host.closeNavDrawer({ restoreFocus: false });
      host.desktopNavigationExpanded = host.context?.navigation.snapshot.navCollapsed ?? false;
    }
    host.invalidateViewport(isSessionRouteId(host.routeState.routeId) && !host.onboardingMode);
    void host.updateComplete.then(() => {
      if (isMobileNavLayout() && !host.navDrawerOpen && dismissedSidebarMenus) {
        requestAnimationFrame(() => this.restoreFocusTo(visibleNavDrawerToggle(host)));
      }
    });
  };

  readonly handleUnhandledFileDrag = (event: DragEvent): void => {
    const nativeFileInput = event
      .composedPath()
      .some(
        (target) =>
          target instanceof HTMLInputElement && target.type === "file" && !target.disabled,
      );
    if (
      event.defaultPrevented ||
      nativeFileInput ||
      !Array.from(event.dataTransfer?.types ?? []).includes("Files")
    ) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "none";
    }
  };

  dismissSidebarTransientMenus = (): boolean => dismissNavigationTransientSurfaces(this.host);

  private readonly handleDocumentKeydownBubble = (event: KeyboardEvent): void => {
    const host = this.host;
    const previous = event.key === "[";
    if (
      matchesShortcutCombo(
        previous ? KEYBOARD_SHORTCUT_COMBOS.previousSession : KEYBOARD_SHORTCUT_COMBOS.nextSession,
        event,
      )
    ) {
      // Navigation can autofocus the composer; held keys must not fall through to history.
      if (event.repeat && this.claimedSessionKey === event.key) {
        event.preventDefault();
      } else if (
        !event.defaultPrevented &&
        !event.repeat &&
        !host.onboardingMode &&
        isSessionRouteId(host.routeState.routeId) &&
        !this.ignoreNavigationKey(event) &&
        host.element.contains(host.navigationSidebar) &&
        host.navigationSidebar.selectAdjacentSession?.(previous ? -1 : 1)
      ) {
        this.claimedSessionKey = event.key;
        event.preventDefault();
      }
      return;
    }
    if (event.defaultPrevented || !matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.escape, event)) {
      return;
    }
    if (host.navDrawerOpen && isMobileNavLayout() && !this.shouldIgnoreSettingsEscape(event)) {
      event.preventDefault();
      host.closeNavDrawer({ restoreFocus: true });
    } else if (
      isSettingsTakeover(
        host.routeState.routeId,
        host.context?.gateway.snapshot.hello?.controlUiTabs,
        host.routeState.location,
        host.context?.basePath,
      ) &&
      !this.shouldIgnoreSettingsEscape(event)
    ) {
      event.preventDefault();
      host.shellNavigation.leaveSettingsLevel();
    }
  };

  readonly handleDocumentKeydown = (event: KeyboardEvent): void => {
    const host = this.host;
    if (
      this.pendingDebugFrame &&
      shouldCloseDebugOverlay(
        event,
        this.pendingDebugOverlayMode,
        host.elements.pendingDebugOverlayFrame ?? null,
      )
    ) {
      event.preventDefault();
      this.cancelPendingLazyAction();
      return;
    }
    if (this.palette.handlePendingShortcut(event) || document.openClawModalLayers?.size) {
      return;
    }
    if (host.navDrawerOpen && isMobileNavLayout()) {
      const togglesSidebar =
        !event.defaultPrevented &&
        matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.toggleSidebar, event);
      handleNavDrawerKeydown(host, event);
      if (togglesSidebar) {
        this.finishNavigationMotion();
      }
      return;
    }
    if (!host.elements.commandPalette?.isConnected && isCommandPaletteShortcut(event)) {
      event.preventDefault();
      if (!event.repeat) {
        this.togglePalette();
      }
      return;
    }
    if (
      isTerminalPanelShortcut(event) &&
      !isSessionRouteId(host.routeState.routeId) &&
      !event.defaultPrevented &&
      host.workspaceChromeVisible &&
      host.context &&
      isTerminalAvailable(
        host.context.gateway.snapshot,
        host.context.config.current.terminalEnabled ?? false,
      )
    ) {
      event.preventDefault();
      window.dispatchEvent(new CustomEvent(TERMINAL_PANEL_TOGGLE_EVENT));
      return;
    }
    if (isHomePanelShortcut(event) && isHomePanelAvailable(host.context?.gateway)) {
      event.preventDefault();
      window.dispatchEvent(new CustomEvent(HOME_PANEL_TOGGLE_EVENT));
      return;
    }
    if (event.defaultPrevented) {
      return;
    }
    if (matchesShortcutCombo(resolveNewSessionShortcut(), event)) {
      if (!event.repeat && openShellNewSession(this.host, "shortcut")) {
        event.preventDefault();
      }
      return;
    }
    if (matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.keyboardShortcuts, event)) {
      event.preventDefault();
      window.dispatchEvent(new CustomEvent(KEYBOARD_SHORTCUTS_REQUEST_EVENT));
      return;
    }
    if (matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.debugOverlay, event)) {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("input, textarea, [contenteditable]:not([contenteditable='false'])")
      ) {
        return;
      }
      event.preventDefault();
      window.dispatchEvent(new CustomEvent(DEBUG_OVERLAY_REQUEST_EVENT));
      return;
    }
    if (matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.appearanceSettings, event)) {
      event.preventDefault();
      host.shellNavigation.navigate(DEFAULT_SETTINGS_ROUTE);
      return;
    }
    if (matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.toggleSidebar, event)) {
      event.preventDefault();
      this.toggleNavigationSurface();
      this.finishNavigationMotion();
    }
  };

  private get pendingDebugFrame(): boolean {
    return (
      this.pendingLazyAction?.eventType === DEBUG_OVERLAY_REQUEST_EVENT &&
      !this.host.elements.debugOverlay?.isConnected
    );
  }

  get pendingDebugOverlayMode(): DebugOverlayMode {
    return readDebugOverlayMode(this.pendingLazyAction);
  }

  togglePendingDebugOverlayMode(): void {
    const event = this.pendingLazyAction;
    if (event?.eventType !== DEBUG_OVERLAY_REQUEST_EVENT || !this.pendingDebugFrame) {
      return;
    }
    event.detail = {
      mode: this.pendingDebugOverlayMode === "minimized" ? "expanded" : "minimized",
    };
    persistLazyShellAction(event);
    this.host.invalidate();
  }

  private readonly handleDebugOverlayRequest = (event: Event): void => {
    const host = this.host;
    if (host.navDrawerOpen && isMobileNavLayout()) {
      host.closeNavDrawer({ restoreFocus: false });
    }
    if (this.pendingDebugFrame) {
      if (this.pendingDebugOverlayMode === "minimized") {
        this.togglePendingDebugOverlayMode();
      } else {
        this.cancelPendingLazyAction();
      }
      return;
    }
    const descriptor = lazyShellEvent(DEBUG_OVERLAY_REQUEST_EVENT, event);
    const overlay = host.elements.debugOverlay;
    if (overlay?.isConnected) {
      this.clearPendingLazyAction(descriptor);
      if (descriptor.detail && "mode" in descriptor.detail) {
        overlay.open(readDebugOverlayMode(descriptor));
      } else {
        overlay.toggle();
      }
      return;
    }
    this.requestShellComponent("debug", descriptor);
  };

  private readonly handleAssistantToggleBeforeMount = (event: Event): void => {
    const host = this.host;
    if (host.elements.assistantPanel?.isConnected) {
      return;
    }
    const home = event.type === HOME_PANEL_TOGGLE_EVENT;
    if (!(home ? isHomePanelAvailable : isCustodianPanelAvailable)(host.context?.gateway)) {
      event.preventDefault();
      return;
    }
    const descriptor = lazyShellEvent(
      home ? HOME_PANEL_TOGGLE_EVENT : CUSTODIAN_PANEL_TOGGLE_EVENT,
      event,
    );
    this.pendingLazyAction = descriptor;
    persistLazyShellAction(descriptor);
    host.invalidate();
  };

  private readonly handleKeyboardShortcutsRequest = (event: Event): void => {
    const descriptor = lazyShellEvent(KEYBOARD_SHORTCUTS_REQUEST_EVENT, event);
    const shortcuts = this.host.elements.keyboardShortcuts;
    if (shortcuts?.isConnected) {
      shortcuts.toggle();
      this.clearPendingLazyAction(descriptor);
      return;
    }
    this.requestShellComponent("shortcuts", descriptor);
  };

  shouldIgnoreSettingsEscape(event: KeyboardEvent): boolean {
    const host = this.host;
    const overlaySnapshot = host.context?.overlays.snapshot;
    if (
      (host.elements.commandPalette?.isConnected && host.elements.commandPalette.isOpen) ||
      (host.elements.keyboardShortcuts?.isConnected && host.elements.keyboardShortcuts.isOpen) ||
      overlaySnapshot?.devicePairSetupOpen ||
      (host.elements.approvalOverlay?.isConnected &&
        host.elements.approvalOverlay.dialogOpen === true) ||
      document.openClawModalLayers?.size ||
      registryFor(document).stack.at(-1)?.open
    ) {
      return true;
    }
    const target = event.target;
    const control =
      target instanceof Element
        ? target.closest(
            "input, textarea, select, [contenteditable], dialog, [role='dialog'], [role='menu'], [role='listbox']",
          )
        : null;
    return control !== null && control !== host.navDrawerElement;
  }

  /**
   * Connected overlays, dialogs and editable controls own navigation keys
   * before the shell. Composed paths keep editable descendants inside open
   * shadow roots in view.
   */
  ignoreNavigationKey(event: KeyboardEvent): boolean {
    const host = this.host;
    const overlaySnapshot = host.context?.overlays.snapshot;
    if (
      (host.elements.commandPalette?.isConnected && host.elements.commandPalette.isOpen) ||
      (host.elements.keyboardShortcuts?.isConnected && host.elements.keyboardShortcuts.isOpen) ||
      overlaySnapshot?.devicePairSetupOpen ||
      (host.elements.approvalOverlay?.isConnected &&
        host.elements.approvalOverlay.dialogOpen === true) ||
      document.openClawModalLayers?.size ||
      registryFor(document).stack.at(-1)?.open
    ) {
      return true;
    }
    return event
      .composedPath()
      .some(
        (target) =>
          target instanceof Element &&
          target !== host.navDrawerElement &&
          target.matches(
            "input, textarea, select, [contenteditable], dialog, [role='dialog'], [role='menu'], [role='listbox']",
          ),
      );
  }

  private readonly releaseSessionShortcut = (): void => {
    this.claimedSessionKey = null;
  };

  get commandPaletteLoading() {
    return this.palette.loading;
  }

  readonly openPalette = (): void => this.palette.open();
  readonly closePendingPalette = (): void => this.palette.closePending();
  readonly togglePalette = (): void => this.palette.toggle();
  synchronizeCommandPaletteScope(): void {
    this.palette.synchronizeScope();
  }

  readonly handleShellNavDrawerToggle = (event: Event): void => {
    this.toggleNavigationSurface(shellNavDrawerTriggerFromEvent(event));
  };

  private readonly handleApprovalsOpen = (event: Event): void => {
    const opener: unknown = event instanceof CustomEvent ? event.detail : null;
    this.openApprovals({
      eventType: SHELL_APPROVALS_OPEN_EVENT,
      approvalFocusOrigin:
        opener instanceof HTMLElement
          ? { opener, pane: opener.closest("openclaw-chat-pane") }
          : undefined,
    });
  };

  private openApprovals(action: PendingLazyShellAction): void {
    const overlay = this.host.elements.approvalOverlay;
    if (overlay?.isConnected) {
      overlay.show(action.approvalFocusOrigin);
      this.clearPendingLazyAction(action);
      return;
    }
    this.requestShellComponent("approvals", action);
  }

  readonly restorePendingLazyAction = (): void => {
    const event = this.pendingLazyAction;
    if (!event || this.commandPaletteLoading.waitingForComposition()) {
      return;
    }
    const host = this.host;
    const component = shellComponentForAction(event);
    const tagName = component ? SHELL_COMPONENT_TAGS[component] : "openclaw-assistant-panel";
    if (component && !this.requestedComponents.has(component)) {
      this.requestShellComponent(component);
      return;
    }
    const rendered = component
      ? shellComponentElement(host, component)
      : host.queryRenderedElement(tagName);
    if (!rendered) {
      return;
    }
    const { eventType, detail } = event;
    if (eventType === SHELL_APPROVALS_OPEN_EVENT) {
      this.openApprovals(event);
      return;
    }
    window.dispatchEvent(new CustomEvent(eventType, { cancelable: true, detail }));
    if (component !== "palette") {
      this.clearPendingLazyAction(event);
    }
  };

  get pendingShellAction(): LazyShellEvent | null {
    return this.pendingLazyAction;
  }

  readonly isShellComponentRequested = (component: ShellComponent): boolean =>
    this.requestedComponents.has(component);

  get terminalActivationReady(): boolean {
    const context = this.host.context;
    return Boolean(
      this.listeners &&
      context &&
      isTerminalAvailable(
        context.gateway.snapshot,
        context.config.current.terminalEnabled ?? false,
      ),
    );
  }

  readonly cancelShellComponentRequest = (component: ShellComponent): void => {
    const event = this.pendingLazyAction;
    if (event && shellComponentForAction(event) === component) {
      this.cancelPendingLazyAction();
    }
  };

  requestShellComponent(component: ShellComponent, event?: PendingLazyShellAction): void {
    const added = !this.requestedComponents.has(component);
    this.requestedComponents.add(component);
    if (event) {
      if (component !== "palette") {
        this.commandPaletteLoading.dismiss();
      }
      this.pendingLazyAction = event;
      persistLazyShellAction(event);
    }
    if (added || event) {
      this.host.invalidate();
    }
  }

  retryPendingLazyAction(canReload: () => boolean): Promise<boolean> {
    const event = this.pendingLazyAction;
    return retryStaleChunkReloadWhenReachable({
      canReload: () =>
        canReload() &&
        this.listeners !== undefined &&
        this.pendingLazyAction === event &&
        (!event || persistLazyShellAction(event)),
    });
  }

  private clearPendingLazyAction(event: LazyShellEvent): void {
    const pending = this.pendingLazyAction;
    if (
      pending?.eventType !== event.eventType ||
      JSON.stringify(pending.detail) !== JSON.stringify(event.detail)
    ) {
      return;
    }
    clearLazyShellAction();
    this.pendingLazyAction = null;
    this.host.invalidate();
  }

  cancelPendingLazyAction(): void {
    this.commandPaletteLoading.dismiss();
    const event = this.pendingLazyAction;
    if (event) {
      this.clearPendingLazyAction(event);
    }
  }

  abandonPendingLazyActionForContext(): void {
    this.commandPaletteLoading.clear();
    this.panels.reset();
    this.requestedComponents.clear();
    this.pendingLazyAction = null;
    clearLazyShellAction();
  }

  preservePendingLazyActionForReload(): void {
    this.panels.reset();
  }

  readonly handleCommandPaletteSlashCommand = (command: string): void =>
    this.palette.handleSlashCommand(command);

  readonly handleCommandPaletteTarget = (event: Event): void =>
    applyCommandPaletteTargetEvent(this.host, event);

  readonly nativeNavCollapsed = (): boolean =>
    !this.host.workspaceChromeVisible ||
    isMobileNavLayout() ||
    (!this.host.navDrawerOpen &&
      !this.host.desktopNavigationExpanded &&
      ((this.host.context?.navigation.snapshot.navCollapsed ?? false) ||
        this.host.navigationAutoCollapse.collapsed));
}
