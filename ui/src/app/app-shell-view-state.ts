import { isSettingsTakeover, pageTitleForRoute, sidebarViewForPage } from "../app-navigation.ts";
import {
  isSessionRouteId,
  pluginTabForLocation,
  pluginTabKey,
  pluginTabRefFromSearch,
  type RouteId,
} from "../app-route-paths.ts";
import { APP_ROUTE_IDS } from "../app-routes.ts";
import type { GatewayStatusProps } from "../components/gateway-status.ts";
import type { SettingsSidebarFallbackProps } from "../components/settings-sidebar-lazy.tsx";
import { resolveGatewayStatus } from "../lib/gateway-status.ts";
import { t } from "../lib/reactive/i18n.ts";
import { hasSessionRightDock, rightDockWidthWithBrowser } from "../lib/right-dock-width.ts";
import { sectionListsItems } from "../lib/section-navigation.ts";
import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import { accessPageBack, settingsParentTarget } from "../lib/settings-navigation.ts";
import { isTerminalAvailable } from "../lib/terminal-availability.ts";
import { pluginPageLabel } from "../pages/plugin/route.tsx";
import { isPluginPromptLink } from "../pages/plugins/route-data.ts";
import { isTemplatesAvailable } from "../pages/templates/availability.ts";
import { navigationSectionForPage, pluginPageKeyForRoute } from "../plugins/navigation-sections.ts";
import type { ShellRouteState } from "./app-host-route-state.ts";
import type { OutboxStoreRuntime } from "./app-shell-gateway.ts";
import type { ShellLazyOverlayHost } from "./app-shell-lazy-view.tsx";
import { isFirstUseRoute } from "./app-shell-navigation.ts";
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
import { shellContentStyle } from "./shell-content-style.ts";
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
  readonly browserRestoreWidth: number;
  readonly finishBrowserRestore: () => void;
  readonly workspaceChromeVisible: boolean;
  closeNavDrawer(options?: NavDrawerCloseOptions): void;
  readonly openAssistantSheet: () => () => void;
  readonly handleNativeNewSession: () => void;
  nativeNavCollapsed(): boolean;
  fitNavigationToContent(contentWidth: number): void;
  readonly openPalette: () => void;
  refreshControlUi: () => Promise<boolean>;
  invalidate(): void;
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
  const historyRecovering = (host.routeOutlet?.renderedElements?.("openclaw-chat-pane") ?? []).some(
    (pane) => pane.conversationPresented && pane.historyRecovering,
  );
  const connectionStatus = resolveGatewayStatus(
    gatewaySnapshot,
    controlUiRefreshRequired,
    historyRecovering,
  );
  const presentationScope = gatewayPresentationScope(context.gateway);
  const terminalAvailable = isTerminalAvailable(gatewaySnapshot, config.terminalEnabled ?? false);
  const desktopPanelAvailable = isDesktopPanelAvailable(gatewaySnapshot);
  const homePanelAvailable = isHomePanelAvailable(context.gateway);
  const custodianPanelAvailable = isCustodianPanelAvailable(context.gateway);
  const activeRoute =
    host.routeState.routeId === "plugins" &&
    isPluginPromptLink(host.routeState.location, context.basePath)
      ? "new-session"
      : (host.routeState.routeId ?? "chat");
  const sessionRoute = isSessionRouteId(activeRoute);
  const reloadRequired = gatewaySnapshot.phase === "reload-required";
  const activePluginRef =
    activeRoute === "plugin"
      ? pluginTabRefFromSearch(
          host.routeState.location?.search ?? "",
          host.routeState.location?.pathname,
          context.basePath,
        )
      : null;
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
    : floatingHeader && activeRoute === "access" && host.routeState.location?.search
      ? () => accessPageBack.go?.()
      : undefined;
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
  const browserRestoreWidth =
    !sessionRoute &&
    !nativeEmbed &&
    host.workspaceChromeVisible &&
    ((!gatewayConnected &&
      !gatewaySnapshot.offlineStable &&
      (!presentationScope.readyOnce || gatewaySnapshot.phase === "connecting")) ||
      isBrowserPanelSurfaceAvailable(gatewaySnapshot))
      ? host.browserRestoreWidth
      : 0;
  const autoCollapsed =
    browserRestoreWidth && !mobileNavLayout
      ? nextNavigationAutoCollapse(
          host.navigationAutoCollapse,
          window.innerWidth -
            navigationSnapshot.navWidth -
            NAVIGATION_RAIL_WIDTH -
            rightDockWidthWithBrowser(browserRestoreWidth),
          navigationSnapshot.navCollapsed,
        ).collapsed
      : host.navigationAutoCollapse.collapsed && (!sessionRoute || hasSessionRightDock());
  const navCollapsed = () =>
    !nativeEmbed &&
    (navigationSnapshot.navCollapsed || autoCollapsed || navPageHidden) &&
    !host.desktopNavigationExpanded &&
    !navDrawerOpen() &&
    !settingsTakeover;
  const railAvailable = !nativeEmbed && !onboarding && (!settingsTakeover || !mobileNavLayout);
  const railWidth = railAvailable ? NAVIGATION_RAIL_WIDTH : 0;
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
  const workspacePluginsEnabled =
    activeRoute !== "plugins" &&
    activeRoute !== "plugin-settings" &&
    !isFirstUseRoute(host.routeState);
  const uiSettings = context.theme.settings;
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
  const collapsedControls = () =>
    !nativeEmbed &&
    navCollapsed() &&
    !navPageHidden &&
    !onboarding &&
    !settingsTakeover &&
    !mobileNavLayout;
  const initialConnection =
    (!runtime.warmBoot || settingsTakeover) &&
    !presentationScope.readyOnce &&
    !gatewaySnapshot.offlineStable &&
    (connectionStatus === "connecting" ||
      connectionStatus === "starting" ||
      connectionStatus === "restoring");
  const shellConnectionStatus = !nativeEmbed && !initialConnection ? connectionStatus : null;
  const gatewayStatus: GatewayStatusProps = {
    kind: shellConnectionStatus ?? (!nativeEmbed && gatewayConnected ? "connected" : null),
    lastError: shellConnectionStatus ? gatewaySnapshot.lastError : null,
    queuedCount: shellConnectionStatus
      ? (host.storedOutboxes?.total ?? 0) + (gatewaySnapshot.deferredIntentCount ?? 0)
      : 0,
    onRetry: callbacks.retryGateway,
  };
  const refreshNoticeVisible = controlUiRefreshRequired && !initialGatewayConnection;
  const chromeGatewayStatus = refreshNoticeVisible
    ? { ...gatewayStatus, kind: null }
    : gatewayStatus;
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
  const selectedRoute = (settingsTakeover && host.routeState.pendingSettingsRouteId) || activeRoute;
  const pageTitle = (route: RouteId) =>
    route === "custodian"
      ? currentThemeBranding().brandName
      : pageTitleForRoute(route, context.nativeDeviceSettings?.snapshot, registeredPluginTitle);
  const loadingSettings = floatingHeader && selectedRoute !== activeRoute;
  const settingsSidebarProps: SettingsSidebarFallbackProps = {
    get embeddedPluginTitle() {
      return nativeEmbed && activeRoute === "plugin" ? registeredPluginTitle() : undefined;
    },
    presentation: nativeEmbed ? (embedSettingsRoot ? "embed-list" : "embed-page") : "sidebar",
    activeRouteId: selectedRoute,
    pluginTabs: gatewaySnapshot.hello?.controlUiTabs?.filter((tab) => tab.placement === "settings"),
    activePluginTab:
      selectedRoute === "plugin"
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
  const readOnlyConfigNotice =
    runtime.readOnlyConfig &&
    uiSettings.dismissedReadOnlyConfigNotice !== JSON.stringify(runtime.readOnlyConfig)
      ? runtime.readOnlyConfig
      : undefined;
  return {
    readOnlyConfigNotice,
    nowMs: Date.now(),
    routeReady: host.routeState.routeId !== undefined || host.routeState.routeFailed,
    initialGatewayConnection,
    browserRestoreWidth,
    contentStyle: shellContentStyle({
      newSession: activeRoute === "new-session",
      mobileNavLayout,
      floatingHeader,
      nativeWebChrome,
      readOnlyConfigNotice: Boolean(readOnlyConfigNotice),
      browserRestoreWidth,
      sessionRoute,
    }),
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
      const title = pageTitle(selectedRoute);
      return loadingSettings ? t("common.loadingPage", { page: title }) : title;
    },
    get pageActionsLabel() {
      return loadingSettings
        ? t("common.pageActions", { page: pageTitle(activeRoute) })
        : undefined;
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
