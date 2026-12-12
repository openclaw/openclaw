import { isSettingsTakeover, pageTitleForRoute, sidebarViewForPage } from "../app-navigation.ts";
import {
  isSessionRouteId,
  pluginTabForLocation,
  pluginTabKey,
  pluginTabRefFromSearch,
} from "../app-route-paths.ts";
import { APP_ROUTE_IDS } from "../app-routes.ts";
import { browserPanelLayout } from "../components/dock-panel-layout.ts";
import type { GatewayStatusProps } from "../components/gateway-status.ts";
import type { SettingsSidebarFallbackProps } from "../components/settings-sidebar-lazy.tsx";
import { resolveGatewayStatus } from "../lib/gateway-status.ts";
import { t } from "../lib/reactive/i18n.ts";
import { sectionListsItems } from "../lib/section-navigation.ts";
import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import { settingsParentTarget } from "../lib/settings-navigation.ts";
import { isTerminalAvailable } from "../lib/terminal-availability.ts";
import { pluginPageLabel } from "../pages/plugin/route.tsx";
import { isTemplatesAvailable } from "../pages/templates/availability.ts";
import { navigationSectionForPage, pluginPageKeyForRoute } from "../plugins/navigation-sections.ts";
import type { ShellRouteState } from "./app-host-route-state.ts";
import type { OutboxStoreRuntime } from "./app-shell-gateway.ts";
import type { ShellLazyOverlayHost } from "./app-shell-lazy-view.tsx";
import type { ShellViewCallbacks } from "./app-shell-view-callbacks.ts";
import type { ApplicationRuntime } from "./bootstrap.ts";
import { canGoBackInNativeEmbed } from "./browser.ts";
import type { ControlUiReadinessOutlet } from "./control-ui-readiness.ts";
import { gatewayPresentationScope } from "./gateway-presentation-scope.ts";
import {
  isMobileNavLayout,
  shouldFloatShellHeader,
  shouldMergeChatChrome,
  usesBrowserDrawer,
} from "./mobile-nav-layout.ts";
import type { NativeHistoryState } from "./native-web-chrome.ts";
import { isNativeEmbedHost, nativeEmbedHost, isNativeWebChromeHost } from "./native-web-chrome.ts";
import {
  nextNavigationAutoCollapse,
  type NavigationAutoCollapse,
} from "./navigation-auto-collapse.ts";
import {
  floatingSidebarAttentionVisible,
  navigationSurfaceIsHidden,
  NAVIGATION_RAIL_WIDTH,
  type NavDrawerCloseOptions,
  type ShellNavigationElements,
} from "./navigation-surface.ts";
import { readGatewayOperatorAccess } from "./operator-access.ts";
import {
  isCustodianPanelAvailable,
  isBrowserPanelSurfaceAvailable,
  isDesktopPanelAvailable,
  isHomePanelAvailable,
} from "./panel-availability.ts";
import { NAV_WIDTH_MAX, normalizeCatalogOpenTarget } from "./settings.ts";
import type { ShellLayoutOwner } from "./shell-layout-owner.ts";
import { currentThemeBranding } from "./theme-branding.ts";

export interface ShellViewHost extends ShellLazyOverlayHost, ShellNavigationElements {
  mobileGatewayStatus: GatewayStatusProps | null;
  readonly connectionRecovery: boolean;
  routeOutlet?: ControlUiReadinessOutlet;
  terminalPanel?: HTMLElement & { readonly available?: boolean };
  readonly shellRevision: () => number;
  readonly navigationRevision: () => number;
  readonly viewportRevision: () => number;
  readonly runtime: ApplicationRuntime | undefined;
  readonly activeSessionKey: string;
  readonly custodianMinimizeRequestId: number;
  readonly firstUse: boolean;
  readonly desktopNavigationExpanded: boolean;
  readonly navigationAutoCollapse: NavigationAutoCollapse;
  readonly nativeHistoryState: () => NativeHistoryState;
  readonly navDrawerOpen: boolean;
  readonly initialConnectionPending: boolean;
  readonly shellLayout: ShellLayoutOwner;
  readonly navigationSidebar: HTMLElement;
  readonly onboardingMode: boolean;
  readonly routeState: ShellRouteState;
  settingsSearchQuery: string;
  readonly storedOutboxes: ReturnType<OutboxStoreRuntime["read"]> | undefined;
  readonly viewCallbacks: ShellViewCallbacks;
  readonly browserRestore?: { open: boolean; dock: string; width: number };
  readonly finishBrowserRestore: () => void;
  readonly workspaceChromeVisible: boolean;
  closeNavDrawer(options?: NavDrawerCloseOptions): void;
  readonly handleNativeNewSession: () => void;
  nativeNavCollapsed(): boolean;
  fitNavigationToContent(contentWidth: number): void;
  readonly openPalette: () => void;
  refreshControlUi: () => Promise<boolean>;
  invalidate(): void;
  resizeNavigation(splitRatio: number): void;
  readonly toggleNavigationSurface: (trigger?: HTMLElement) => void;
}

export type ShellView = ReturnType<typeof readShellView>;

export function readShellView(host: ShellViewHost) {
  const context = host.context;
  const runtime = host.runtime;
  const callbacks = host.viewCallbacks;
  if (!context || !runtime) {
    throw new Error("The application shell requires an active runtime");
  }
  const gatewaySnapshot = context.gateway.snapshot;
  const config = context.config.current;
  const gatewayConnected = gatewaySnapshot.phase === "connected";
  const operatorAccess = readGatewayOperatorAccess(gatewaySnapshot);
  const navigationSnapshot = context.navigation.snapshot;
  const overlaySnapshot = context.overlays.snapshot;
  const controlUiRefreshRequired = overlaySnapshot.controlUiRefreshRequired;
  // Chat owns the live panes beneath its retained route island.
  const historyRecovering = (host.routeOutlet?.renderedElements?.("openclaw-chat-pane") ?? []).some(
    (pane) => pane.conversationPresented && pane.historyRecovering,
  );
  const connectionStatus = resolveGatewayStatus(
    gatewaySnapshot,
    controlUiRefreshRequired,
    historyRecovering,
  );
  const presentationScope = gatewayPresentationScope(context.gateway);
  // Cold hello can paint the shell before recovery finishes. Suppress that brief
  // startup feedback, but keep admitted warm-boot chrome stable through reconnect.
  const initialConnection =
    !runtime.warmBoot &&
    !presentationScope.readyOnce &&
    !gatewaySnapshot.offlineStable &&
    (connectionStatus === "connecting" ||
      connectionStatus === "starting" ||
      connectionStatus === "restoring");
  const terminalAvailable = isTerminalAvailable(gatewaySnapshot, config.terminalEnabled ?? false);
  const desktopPanelAvailable = isDesktopPanelAvailable(gatewaySnapshot);
  const homePanelAvailable = isHomePanelAvailable(context.gateway);
  const custodianPanelAvailable = isCustodianPanelAvailable(context.gateway);
  const activeRoute = host.routeState.routeId ?? "chat";
  const sessionRoute = isSessionRouteId(activeRoute);
  const reloadRequired = gatewaySnapshot.phase === "reload-required";
  // Plugin tabs share one route; the URL picks the active item.
  const activePluginRef =
    activeRoute === "plugin"
      ? pluginTabRefFromSearch(
          host.routeState.location?.search ?? "",
          host.routeState.location?.pathname,
          context.basePath,
        )
      : null;
  // Plugin pages on native routes (Workboard) carry their plugin key like plugin tabs do.
  const activePluginKey = pluginPageKeyForRoute(
    activeRoute,
    activePluginRef ? pluginTabKey(activePluginRef) : undefined,
    gatewaySnapshot.hello?.controlUiTabs ?? [],
  );
  const workboardLayout =
    activeRoute === "workboard" ||
    (activePluginRef !== null &&
      (gatewaySnapshot.hello?.controlUiTabs ?? []).some(
        (tab) =>
          tab.pluginId === activePluginRef.pluginId &&
          tab.id === activePluginRef.id &&
          tab.placement === "route:workboard",
      ));
  // Onboarding renders without any navigation chrome, so the settings takeover
  // must not reserve its sidebar column (the grid would stay off-center).
  const nativeEmbed = isNativeEmbedHost();
  const initialGatewayConnection = host.initialConnectionPending;
  const embedSettingsRoot = nativeEmbed && activeRoute === "settings";
  const settingsRoute = isSettingsTakeover(
    activeRoute,
    context.gateway.snapshot.hello?.controlUiTabs,
    host.routeState.location,
    context.basePath,
  );
  const embedSettings =
    nativeEmbed &&
    (activeRoute === "settings" ||
      settingsRoute ||
      activeRoute === "skills" ||
      activeRoute === "cron");
  const settingsTakeover = settingsRoute && !host.onboardingMode && !nativeEmbed;
  const onboarding = host.onboardingMode;
  // Drawer motion invalidates only the bindings that read its presentation.
  const navDrawerOpen = () => {
    host.navigationRevision();
    return host.navDrawerOpen && !onboarding && !nativeEmbed;
  };
  const mobileNavLayout = isMobileNavLayout();
  const nativeWebChrome = isNativeWebChromeHost() && !nativeEmbed;
  const mergedChatChrome =
    !initialGatewayConnection &&
    !host.routeState.routeFailed &&
    shouldMergeChatChrome({
      mobileNavLayout,
      routeId: activeRoute,
      onboarding,
    });
  const floatingHeader =
    !nativeEmbed && !mergedChatChrome && shouldFloatShellHeader({ mobileNavLayout, onboarding });
  const backTarget =
    floatingHeader && settingsTakeover
      ? settingsParentTarget(activeRoute, host.routeState.location, context.basePath)
      : null;
  const floatingBack = backTarget
    ? () => {
        const { routeId, ...location } = backTarget;
        host.shellNavigation.navigate(routeId, location);
      }
    : undefined;
  // Drawer navigation always opens expanded; the tab's desktop collapse state
  // stays in memory for when the viewport returns to the desktop layout.
  // Settings needs expanded navigation, so the collapse state pauses there too.
  // A page without a sidebar shows only the rail; the saved collapse preference is untouched.
  // Automations without any automation shows only the rail beside its empty state.
  const pageSidebar = sidebarViewForPage(
    activeRoute,
    Boolean(navigationSectionForPage(context.plugins.registrations("navigation"), activePluginKey)),
  );
  const navPageHidden =
    !nativeEmbed &&
    !onboarding &&
    !settingsTakeover &&
    (pageSidebar === undefined ||
      (pageSidebar === "automations" && !sectionListsItems("automations")));
  const restored = host.browserRestore;
  const browserRestoreWidth =
    restored?.open &&
    restored.dock === "right" &&
    !sessionRoute &&
    !nativeEmbed &&
    host.workspaceChromeVisible &&
    ((!gatewayConnected && !gatewaySnapshot.offlineStable && !presentationScope.readyOnce) ||
      isBrowserPanelSurfaceAvailable(gatewaySnapshot))
      ? Math.min(restored.width, browserPanelLayout.maxWidth())
      : 0;
  const autoCollapsed =
    browserRestoreWidth && !mobileNavLayout
      ? nextNavigationAutoCollapse(
          host.navigationAutoCollapse,
          window.innerWidth -
            navigationSnapshot.navWidth -
            NAVIGATION_RAIL_WIDTH -
            browserRestoreWidth,
          navigationSnapshot.navCollapsed,
        ).collapsed
      : host.navigationAutoCollapse.collapsed;
  const navCollapsed = () =>
    !nativeEmbed &&
    (navigationSnapshot.navCollapsed || autoCollapsed || navPageHidden) &&
    !host.desktopNavigationExpanded &&
    !navDrawerOpen() &&
    !settingsTakeover;
  const railAvailable = !nativeEmbed && !onboarding && (!settingsTakeover || !mobileNavLayout);
  const railWidth = railAvailable ? NAVIGATION_RAIL_WIDTH : 0;
  // Settings replaces the adjacent sidebar without moving the desktop reading surface.
  const expandedNavWidth =
    navigationSnapshot.navWidth +
    (settingsTakeover && !mobileNavLayout ? NAVIGATION_RAIL_WIDTH : railWidth);
  const navigationSurfaceHidden = () =>
    navigationSurfaceIsHidden({
      onboarding,
      navCollapsed: navCollapsed(),
      navDrawerOpen: navDrawerOpen(),
      mobileNavLayout,
      railAvailable,
    });
  const floatingAttentionVisible = () =>
    !nativeEmbed &&
    floatingSidebarAttentionVisible({
      navigationSurfaceHidden: navigationSurfaceHidden(),
      mobileNavLayout,
      onboarding,
      compact: mergedChatChrome,
    });
  // A route query is navigation input, not an owner record. Let it override the
  // live selection only after the roster proves that agent exists.
  const requestedRouteAgentId = host.shellNavigation.newSessionRouteAgentId();
  const routeAgentId = requestedRouteAgentId ? normalizeAgentId(requestedRouteAgentId) : null;
  const routeAgentIsKnown =
    routeAgentId !== null &&
    context.agents.state.agentsList?.agents.some(
      (agent) => normalizeAgentId(agent.id) === routeAgentId,
    ) === true;
  const selectedAgentId = routeAgentIsKnown
    ? routeAgentId
    : normalizeAgentId(context.agentSelection.state.selectedId ?? gatewaySnapshot.assistantAgentId);
  const newSessionAccess = readSessionMethodAccess(gatewaySnapshot, {
    method: "sessions.create",
    params: {},
    sessionScope: true,
    missingScopeReasonKey: "sessionsView.createPermissionDenied",
  });
  const newSessionDisabledReason = newSessionAccess.allowed ? undefined : newSessionAccess.reason;
  const workspacePluginsEnabled = activeRoute !== "plugins" && activeRoute !== "plugin-settings";
  const uiSettings = context.theme.settings;
  // The new-session draft shares the chat layout: full-height pane that owns
  // its scrolling and pins the composer dock to the bottom.
  const chatLikeRoute = sessionRoute || activeRoute === "new-session" || activeRoute === "systems";
  const sidebarProperties = {
    newSessionInRail: usesBrowserDrawer(mobileNavLayout),
    connectionPending: initialGatewayConnection,
    basePath: context.basePath,
    activeRouteId: activeRoute,
    router: runtime.router,
    activePluginTabId: activePluginKey ?? "",
    enabledRouteIds:
      isTemplatesAvailable(context.runtimeConfig.state) === true
        ? APP_ROUTE_IDS
        : APP_ROUTE_IDS.filter((routeId) => routeId !== "templates"),
    sessionKey: sessionRoute ? (host.routeState.renderedSessionKey ?? "") : host.activeSessionKey,
    connected: gatewayConnected,
    communityInviteAllowed: host.shellNavigation.communityInviteAllowed,
    connectionStatus,
    footerControlsOverlap: host.shellLayout.footerControlsOverlap,
    storedOutboxes: host.storedOutboxes,
    terminalAvailable,
    catalogOpenTarget: normalizeCatalogOpenTarget(uiSettings.catalogOpenTarget),
    sidebarEntries: navigationSnapshot.sidebarEntries,
    get navigationVisible() {
      return !navigationSurfaceHidden();
    },
    get navigationCollapsed() {
      return navCollapsed();
    },
    get sidebarAlongsidePage() {
      return (
        !nativeEmbed && !mobileNavLayout && !navCollapsed() && !onboarding && !settingsTakeover
      );
    },
    get navigationCollapsedByChoice() {
      return (navigationSnapshot.navCollapsed || autoCollapsed) && !host.desktopNavigationExpanded;
    },
    sidebarAgentsMode: uiSettings.sidebarAgentsMode ?? "chip",
    sidebarLiveActivity: uiSettings.sidebarLiveActivity !== false,
    pinnedAgentIds: navigationSnapshot.pinnedAgentIds,
    themeMode: context.theme.mode,
    gatewayVersion: config.serverVersion ?? gatewaySnapshot.hello?.server?.version ?? null,
    devGitBranch: config.devGitBranch,
    watchUpdateProgress: callbacks.watchUpdateProgress,
    onOpenPalette: host.openPalette,
    onRetryConnect: callbacks.retryGateway,
    onToggleSidebar: callbacks.toggleSidebar,
    onExitSettings: settingsTakeover
      ? () => {
          context.navigation.update({ navCollapsed: false });
          host.shellNavigation.exitSettings();
        }
      : undefined,
    onOpenNewSession: callbacks.requestOpenNewSession,
    onUpdateSidebarEntries: callbacks.updateSidebarEntries,
    onNavigate: host.shellNavigation.navigate,
  };
  const embedNavigation =
    nativeEmbed && !(nativeEmbedHost()?.surface === "conversation" && activeRoute === "chat");
  // Nothing expands on a page without a sidebar, so it offers no expand control.
  const collapsedControls = () =>
    !nativeEmbed &&
    navCollapsed() &&
    !navPageHidden &&
    !onboarding &&
    !settingsTakeover &&
    !mobileNavLayout;
  const shellConnectionStatus = !nativeEmbed && !initialConnection ? connectionStatus : null;
  const gatewayStatus: GatewayStatusProps = {
    kind: shellConnectionStatus ?? (!nativeEmbed && gatewayConnected ? "connected" : null),
    lastError: shellConnectionStatus ? gatewaySnapshot.lastError : null,
    queuedCount: shellConnectionStatus
      ? (host.storedOutboxes?.total ?? 0) + (gatewaySnapshot.deferredIntentCount ?? 0)
      : 0,
    onRetry: callbacks.retryGateway,
  };
  // The refresh notice above the composer speaks for the connection while it
  // shows, so the sidebar and pane headers show no second status.
  const refreshNoticeVisible = controlUiRefreshRequired && !initialGatewayConnection;
  const chromeGatewayStatus = refreshNoticeVisible
    ? { ...gatewayStatus, kind: null }
    : gatewayStatus;
  // Desktop panes resolve their own badge unless the refresh notice owns it.
  const mobileGatewayStatus = () =>
    refreshNoticeVisible ||
    (mobileNavLayout && !navDrawerOpen() && !nativeEmbed && !initialGatewayConnection)
      ? chromeGatewayStatus
      : null;
  const floatingUpdateCard = {
    get navigationSurfaceHidden() {
      return navigationSurfaceHidden();
    },
    mobileNavLayout,
    onboarding,
    compact: mergedChatChrome && !controlUiRefreshRequired,
    statusBanner: overlaySnapshot.updateStatusBanner,
    updateRun: overlaySnapshot.updateRun,
    refreshRequired: refreshNoticeVisible,
    onRefresh: host.refreshControlUi,
    onNavigate: host.shellNavigation.navigate,
  };
  const registeredPluginTitle = () => pluginPageLabel(context, host.routeState.location);
  const settingsSidebarProps: SettingsSidebarFallbackProps = {
    get embeddedPluginTitle() {
      return nativeEmbed && activeRoute === "plugin" ? registeredPluginTitle() : undefined;
    },
    presentation: nativeEmbed ? (embedSettingsRoot ? "embed-list" : "embed-page") : "sidebar",
    activeRouteId: activeRoute,
    pluginTabs: gatewaySnapshot.hello?.controlUiTabs?.filter((tab) => tab.placement === "settings"),
    activePluginTab:
      activeRoute === "plugin"
        ? pluginTabForLocation(
            context.gateway.snapshot.hello?.controlUiTabs,
            host.routeState.location,
            context.basePath,
          )
        : undefined,
    connectionStatus,
    onExit: () => {
      if (!nativeEmbed) {
        host.shellNavigation.exitSettings();
      } else if (canGoBackInNativeEmbed()) {
        window.history.back();
      } else if (activeRoute === "memory-import") {
        context.replace("memory");
      } else {
        host.shellNavigation.navigate("settings");
      }
    },
    onEscape: nativeEmbed ? undefined : () => host.shellNavigation.leaveSettingsLevel(),
    canAdmin: operatorAccess.canAdmin,
    nativeDeviceSettings: context.nativeDeviceSettings,
  };
  return {
    nowMs: Date.now(),
    routeReady: host.routeState.routeId !== undefined || host.routeState.routeFailed,
    initialGatewayConnection,
    browserRestoreWidth,
    workspaceChromeVisible: host.workspaceChromeVisible,
    context,
    runtime,
    callbacks,
    gatewaySnapshot,
    config,
    gatewayConnected,
    overlaySnapshot,
    connectionStatus,
    presentationScope,
    terminalAvailable,
    desktopPanelAvailable,
    homePanelAvailable,
    custodianPanelAvailable,
    firstUse: host.firstUse,
    activeRoute,
    workboardLayout,
    sessionRoute,
    workbenchRoute:
      !host.routeState.routeFailed &&
      host.routeState.renderedSessionKey !== null &&
      isSessionRouteId(host.routeState.routeId),
    reloadRequired,
    nativeEmbed,
    embedSettings,
    settingsTakeover,
    onboarding,
    get navDrawerOpen() {
      return navDrawerOpen();
    },
    mobileNavLayout,
    nativeWebChrome,
    mergedChatChrome,
    floatingHeader,
    floatingBack,
    get pageTitle() {
      if (initialGatewayConnection) {
        return t("connection.workspace.header");
      }
      if (host.routeState.routeFailed && !host.routeState.routeId) {
        return "";
      }
      // The brand alone: "Ask OpenClaw" has no centered room beside History's three-button pill.
      return activeRoute === "custodian"
        ? currentThemeBranding().brandName
        : pageTitleForRoute(
            activeRoute,
            context.nativeDeviceSettings?.snapshot,
            registeredPluginTitle,
          );
    },
    get navCollapsed() {
      return navCollapsed();
    },
    navPageHidden,
    railAvailable,
    railWidth,
    expandedNavWidth,
    get navigationSurfaceHidden() {
      return navigationSurfaceHidden();
    },
    get floatingAttentionVisible() {
      return floatingAttentionVisible();
    },
    // Only the visible desktop divider needs viewport geometry.
    get shellWidth() {
      return Math.max(globalThis.innerWidth || 0, NAV_WIDTH_MAX);
    },
    selectedAgentId,
    newSessionDisabledReason,
    workspacePluginsEnabled,
    uiSettings,
    chatLikeRoute,
    sidebarProperties,
    embedNavigation,
    get collapsedControls() {
      return collapsedControls();
    },
    shellConnectionStatus,
    gatewayStatus,
    chromeGatewayStatus,
    get mobileGatewayStatus() {
      return mobileGatewayStatus();
    },
    connectionRecovery: host.connectionRecovery,
    floatingUpdateCard,
    settingsSidebarProps,
  };
}
