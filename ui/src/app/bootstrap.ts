import "./boot-capabilities.ts";
import {
  DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
  gatewayCredentialScope,
} from "@openclaw/gateway-client/browser";
import type { RouteLocation, RouterHistory } from "@openclaw/uirouter";
import { ConnectErrorDetailCodes } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { isSettingsTakeover } from "../app-navigation.ts";
import { navigationUsesSessionRoster, sameRouteLocation } from "../app-route-paths.ts";
import {
  createApplicationRouter,
  locationForRoute,
  routeIdFromPath,
  startApplicationRouter,
  warmApplicationRouteModule,
  type RouteId,
} from "../app-routes.ts";
import { sessionRefFromPath } from "../app-session-route-paths.ts";
import { isGitHubHost } from "../components/github-link-eligibility.ts";
import { i18n, isSupportedLocale } from "../i18n/index.ts";
import { createAgentIdentityCapability } from "../lib/agents/identity.ts";
import { createAgentCapability } from "../lib/agents/index.ts";
import type { ChannelCapability, createChannelCapability } from "../lib/channels/index.ts";
import { createRuntimeConfigCapability } from "../lib/config/runtime-config-capability.ts";
import { landDueMemberOnNewSession } from "../lib/openclaw-id/member-welcome.ts";
import { homeVisibleAtStartup } from "../lib/sessions/home-session.ts";
import { createSessionCapability } from "../lib/sessions/index.ts";
import { openPreferredApplicationSession } from "../lib/sessions/route-navigation.ts";
import { parseAgentSessionKey, resolveUiConfiguredMainKey } from "../lib/sessions/session-key.ts";
import { sendSessionObserverVisibility } from "../pages/chat/chat-observer.ts";
import {
  isDefaultChatLanding,
  startModelSetupFirstRunRedirectAfterLocation,
} from "../pages/model-setup/first-run.ts";
import { ControlUiPluginRuntime } from "../plugins/control-ui-runtime.ts";
import { createAgentSelectionCapability } from "./agent-selection.ts";
import { selectShellRouteState } from "./app-host-route-state.ts";
import { AssistantDock } from "./assistant-dock.ts";
import { finishBootFrame } from "./boot-composer.ts";
import { prepareApplicationStartup } from "./bootstrap-connection.ts";
import {
  applicationRouteLocation,
  createInitialApplicationLocationResolver,
  createPluginLanding,
  isPersistedSessionLanding,
  isResolvedDefaultLanding,
  navigateApplicationLink,
  normalizeInitialApplicationLocation,
  resolveBootstrapModelCatalogTarget,
  resolveInitialApplicationLocation,
  subscribeForegroundChatBootstrap,
} from "./bootstrap-location.ts";
import { createApplicationNavigationPreferences } from "./bootstrap-navigation-preferences.ts";
import { createApplicationTheme } from "./bootstrap-theme.ts";
import {
  subscribeBootRecordPersistence,
  subscribeWarmBootConnection,
} from "./bootstrap-warm-boot.ts";
import { startBrowserAuthRecovery } from "./browser-auth-recovery.tsx";
import { startBrowserTelemetryWhenEnabled } from "./browser-telemetry.ts";
import { createChatAttachmentHandoff } from "./chat-attachment-handoff.ts";
import { createChatSubmissions } from "./chat-submissions.ts";
import { createApplicationConfigCapability } from "./config.ts";
import {
  createConnectionBootstrapCoordinator,
  pendingReconnectReply,
} from "./connection-bootstrap.ts";
import type { CanonicalHistoryWrite, MountedApplicationShell } from "./context-types.ts";
import type { ApplicationNavigationOptions, ApplicationContext } from "./context.ts";
import { createScopeUpgradeCapability } from "./device-scope-upgrade.ts";
import type { EarlyApplicationGateway } from "./early-gateway.ts";
import { startGatewayPageActivation } from "./gateway-page-activation.ts";
import { startGatewayPresenceActivity } from "./gateway-presence-activity.ts";
import { createApplicationGateway } from "./gateway-store.ts";
import type { ApplicationGatewayOptions } from "./gateway.ts";
import { createGuestWelcome } from "./guest-welcome-handle.ts";
import { startControlUiInteractionTiming } from "./interaction-timing.ts";
import { startLinkReaderRouting } from "./link-reader-routing.ts";
import { startMcpAppRouting } from "./mcp-app-link-routing.ts";
import { isMobileNavLayout, usesBrowserDrawer } from "./mobile-nav-layout.ts";
import { createNativeChatDrafts } from "./native-bridge.ts";
import type { NativeConversationBridge } from "./native-conversation-types.ts";
import { prepareNativeUpdateFallback, startNativeLinkRouting } from "./native-link-routing.ts";
import { setNativeControlHost } from "./native-web-chrome.ts";
import { createApplicationOverlays } from "./overlays.ts";
import { isBrowserPanelAvailable } from "./panel-availability.ts";
import {
  rememberProfileAppearanceIdentity,
  seedProfileAppearancePrefs,
} from "./server-prefs-profile.ts";
import { applyServerUiPrefs } from "./server-prefs-reconcile.ts";
import { extractProfileUiPrefs, PROFILE_UI_PREFERENCE_KEYS } from "./server-prefs-state.ts";
import { createApplicationPlacementStartup } from "./session-placement-startup.ts";
import {
  loadGatewaySessionSelection,
  loadSettings,
  patchSettings,
  resolveGatewayCredentialsForUrlEdit,
} from "./settings.ts";
import { createSidebarAttentionStore } from "./sidebar-attention-store.ts";
import { createStartupLifecycle, type StartupStep } from "./startup-lifecycle.ts";
import { bindUpdateConfigWriteInterlock } from "./update-config-interlock.ts";
import { bindUpdateToast } from "./update-toast.ts";
import { openUpdateFailureTriage } from "./update-triage.ts";
import { seedUserPreferences } from "./user-prefs-cache.ts";
import { createWebPushCapability } from "./web-push.ts";

export type { ApplicationRuntime } from "./application-runtime.ts";

export function bootstrapApplication(
  initial = prepareApplicationStartup(),
  earlyGateway?: EarlyApplicationGateway,
): import("./application-runtime.ts").ApplicationRuntime {
  const {
    history,
    basePath,
    resourceBasePath,
    documentGatewayScope,
    documentMode,
    startup,
    settings,
    applicationLocation,
    focusLocation,
    startsApplicationRouter,
    ownsWarmBoot,
    hasPendingGateway,
  } = initial;
  const firstRunDefaultLanding =
    startsApplicationRouter && isDefaultChatLanding(applicationLocation, basePath);
  const connectionBootstrap = createConnectionBootstrapCoordinator();
  const pendingNativeControlAuth = startup.pendingNativeControlAuth ?? null;
  const deferredNativeStart = pendingNativeControlAuth?.deferBrowserStart === true;
  const connectionClientOptions: ApplicationGatewayOptions["clientOptions"] =
    startup.nativeClient ?? (pendingNativeControlAuth ? {} : undefined);
  const gateway = createApplicationGateway(
    settings,
    startup.password ?? "",
    hasPendingGateway ? "" : (startup.pendingBootstrapToken ?? ""),
    {
      earlyGateway,
      connectionBootstrap,
      persistDefaultConnectionSettings: documentMode === null,
      deferConnectionStart: pendingNativeControlAuth?.deferBrowserStart === true,
      ownsWarmBoot,
      resourceBasePath,
      get chatTimeouts() {
        return initial.chatTimeoutsFor(gateway.connection.gatewayUrl, config.current);
      },
      getModelCatalogTarget: (gatewayUrl) => {
        const { hello } = gateway.snapshot;
        return resolveBootstrapModelCatalogTarget(history.location(), basePath, gatewayUrl, {
          visible: homeVisibleAtStartup(hello, initial.bootRecord),
          mainKey: resolveUiConfiguredMainKey({ hello, agentsList: initial.bootRecord?.agents }),
        });
      },
      ...(!hasPendingGateway && startup.pendingBootstrapProfile
        ? { bootstrapProfile: startup.pendingBootstrapProfile }
        : {}),
      ...(connectionClientOptions ? { clientOptions: connectionClientOptions } : {}),
    },
  );
  const getGatewayAuth = () => ({
    hello: gateway.snapshot.phase === "connected" ? gateway.snapshot.hello : null,
    settings: { token: gateway.connection.token },
    password: gateway.connection.password,
  });
  const isDocumentGateway = () =>
    gatewayCredentialScope(gateway.connection.gatewayUrl) === documentGatewayScope;
  const stopBrowserAuthRecovery = startBrowserAuthRecovery(resourceBasePath, () =>
    isDocumentGateway() ? getGatewayAuth() : {},
  );
  const chatSubmissions = createChatSubmissions();
  const router = createApplicationRouter();
  const bootRecord = initial.bootRecord;
  let warmBoot = bootRecord !== null;
  const warmBootConnectionRevision = gateway.connectionRevision;
  initial.prewarmChatSnapshot();
  if (startsApplicationRouter && !firstRunDefaultLanding) {
    warmApplicationRouteModule(router, applicationLocation, basePath);
  }
  const stopWarmBootConnection = ownsWarmBoot
    ? subscribeWarmBootConnection(gateway, bootRecord, () => {
        warmBoot = false;
        finishBootFrame();
      })
    : undefined;
  const agents = createAgentCapability(gateway);
  const startupLifecycle = createStartupLifecycle();
  const parsedInitialSession = deferredNativeStart
    ? null
    : parseAgentSessionKey(settings.sessionKey);
  const deferInitialLocationUntilGateway = firstRunDefaultLanding && !parsedInitialSession;
  let resolveInitialFirstRunDecision: (() => void) | null = null;
  const initialFirstRunDecision = firstRunDefaultLanding
    ? new Promise<void>((resolve) => {
        resolveInitialFirstRunDecision = resolve;
      })
    : null;
  const resolveInitialLocation = createInitialApplicationLocationResolver({
    fallback: applicationLocation,
    signal: startupLifecycle.signal,
    resolve: () =>
      documentMode || focusLocation
        ? Promise.resolve(applicationLocation)
        : resolveInitialApplicationLocation({
            location: applicationLocation,
            basePath,
            sessionKey: deferredNativeStart
              ? () => loadGatewaySessionSelection(gateway.connection.gatewayUrl).sessionKey
              : settings.sessionKey,
            gateway,
            agentsList: () => agents.state.agentsList,
            ensureAgentsList: () => agents.ensureList(),
            selectedAgentId: deferredNativeStart
              ? () => loadGatewaySessionSelection(gateway.connection.gatewayUrl).selectedAgentId
              : settings.selectedAgentId,
            signal: startupLifecycle.signal,
          }),
  });
  const initialRoutingLocation =
    firstRunDefaultLanding && parsedInitialSession
      ? normalizeInitialApplicationLocation(
          applicationLocation,
          basePath,
          settings.sessionKey,
          parsedInitialSession.agentId,
        )
      : applicationLocation;
  const initialRoutingLocationReady = firstRunDefaultLanding
    ? Promise.resolve(initialRoutingLocation)
    : resolveInitialLocation();
  const config = createApplicationConfigCapability({
    resourceBasePath,
    embedded: initial.embedded,
    getAuth: getGatewayAuth,
  });
  const documentPreferences = isDocumentGateway() ? config.preferences : undefined;
  if (documentPreferences) {
    const scope = gateway.connection.gatewayUrl;
    const { profileId, entries } = documentPreferences;
    rememberProfileAppearanceIdentity(scope, profileId ?? null);
    if (profileId && entries) {
      seedProfileAppearancePrefs(scope, profileId, extractProfileUiPrefs(entries));
    }
    applyServerUiPrefs(documentPreferences.config ?? {}, {
      scope,
      profileId,
      navigationConfirmed: entries !== undefined,
      onApplied: (patch) => Object.assign(settings, patch),
    });
    if (isSupportedLocale(settings.locale)) {
      void i18n.setLocale(settings.locale);
    }
  }
  let firstPreferencesConnection = true;
  const stopBootstrapPreferences = gateway.subscribe((snapshot) => {
    if (snapshot.phase !== "connected" || !snapshot.client || !firstPreferencesConnection) {
      return;
    }
    firstPreferencesConnection = false;
    const { profileId, entries } = documentPreferences ?? {};
    if (isDocumentGateway() && profileId === snapshot.selfUser?.id && profileId && entries) {
      seedUserPreferences(snapshot.client, profileId, PROFILE_UI_PREFERENCE_KEYS, entries);
    }
  });
  const theme = createApplicationTheme(settings, gateway);
  const agentSelection = createAgentSelectionCapability(
    gateway,
    agents,
    startsApplicationRouter
      ? {
          load: (gatewayUrl) => loadGatewaySessionSelection(gatewayUrl).selectedAgentId ?? null,
          save: (gatewayUrl, selectedAgentId) => {
            if (gateway.connection.gatewayUrl === gatewayUrl) {
              patchSettings({ selectedAgentId: selectedAgentId ?? undefined });
            }
          },
        }
      : undefined,
    {
      get settings() {
        return theme.settings;
      },
      subscribe: theme.subscribe,
      patch: patchSettings,
    },
  );
  const settingsAgentSelection = createAgentSelectionCapability(
    gateway,
    agents,
    undefined,
    undefined,
    { requireConfiguredAgent: true },
  );
  let channels: ChannelCapability | undefined;
  const acquireChannels = (create: typeof createChannelCapability): ChannelCapability => {
    startupLifecycle.signal.throwIfAborted();
    if (!channels) {
      const owner = create(gateway);
      channels = owner;
      startupLifecycle.addDisposer(() => owner.dispose());
    }
    return channels;
  };
  const stopForegroundBootstrap = subscribeForegroundChatBootstrap({
    router,
    chatSubmissions,
    gateway,
    agents,
    agentSelection,
    connectionBootstrap,
    initialChatRoute:
      startsApplicationRouter &&
      sessionRefFromPath(applicationLocation.pathname, basePath) !== null,
  });
  const scopeUpgrade = createScopeUpgradeCapability(gateway);
  const sessions = createSessionCapability(gateway, agentSelection, {
    initialRosterVisible:
      !startsApplicationRouter ||
      (!usesBrowserDrawer(isMobileNavLayout()) &&
        navigationUsesSessionRoster(routeIdFromPath(applicationLocation.pathname, basePath))),
    bootRecord,
    connectionBootstrap,
  });
  const bootRecordPersistence = ownsWarmBoot
    ? subscribeBootRecordPersistence({ gateway, agents, sessions }, bootRecord)
    : undefined;
  const runtimeConfig = createRuntimeConfigCapability(gateway, {
    current: () => {
      const preferences = config.preferences;
      return isDocumentGateway() &&
        (gateway.snapshot.phase !== "connected" ||
          preferences?.profileId === gateway.snapshot.selfUser?.id)
        ? (preferences?.config ?? null)
        : null;
    },
    subscribe: config.subscribe,
    scheduleBackground: (task) => {
      const client = gateway.snapshot.client;
      return client && pendingReconnectReply(client)
        ? connectionBootstrap.run(task, task, { background: true })
        : task();
    },
  });
  const overlays = createApplicationOverlays(gateway, {
    connectionBootstrap,
    drainConfigWrites: () => runtimeConfig.waitForPendingWrites(),
    onUpdateFailure: (failure, admission) =>
      void openUpdateFailureTriage(context, failure, admission),
  });
  const sidebarAttention = createSidebarAttentionStore({
    acquireChannels,
    gateway,
    config,
    agentSelection,
    agents,
    overlays,
    connectionBootstrap,
  });
  const stopConfigWriteSuspension = bindUpdateConfigWriteInterlock(overlays, runtimeConfig);
  const stopUpdateToast = bindUpdateToast(gateway, overlays);
  const navigation = createApplicationNavigationPreferences(theme);
  const nativeChatDrafts = createNativeChatDrafts();
  let shell: MountedApplicationShell | undefined;
  const shouldOpenExternally = (hostname: string) => {
    const { openGitHubLinksExternally, openLinksExternally } = theme.settings;
    if (
      openGitHubLinksExternally !== undefined &&
      (isGitHubHost(hostname) ||
        gateway.snapshot.pluginCapabilities?.controlUiLinkReaders?.some(
          (reader) => reader.pluginId === "github" && reader.linkReader.hosts.includes(hostname),
        ))
    ) {
      return openGitHubLinksExternally;
    }
    return openLinksExternally === true;
  };
  const mcpAppRouting = startMcpAppRouting({
    navigate: (route, options) => context.navigate(route, options),
  });
  const linkReaderRouting = startLinkReaderRouting(() => gateway.snapshot, {
    shouldOpenExternally,
  });
  const nativeLinkRouting = startNativeLinkRouting({
    shouldOpenExternally: (hostname) =>
      theme.settings.openLinksExternally === true || shouldOpenExternally(hostname),
    signal: startupLifecycle.signal,
    canPresentBrowserPanel: () => {
      return (
        shell?.element.isConnected === true &&
        !isSettingsTakeover(
          selectShellRouteState(router.getState()).routeId,
          gateway.snapshot.hello?.controlUiTabs,
          selectShellRouteState(router.getState()).location,
          basePath,
        )
      );
    },
    prepareNativeUpdateFallback: () => prepareNativeUpdateFallback(overlays),
    shouldOpenInControlUiBrowser: () =>
      loadSettings().openLinksInControlUiBrowser === true &&
      isBrowserPanelAvailable(gateway.snapshot) &&
      shell?.element.isConnected === true,
  });
  let nativeDeviceSettings: ApplicationContext["nativeDeviceSettings"] = null;
  let nativeNotifications: ApplicationContext["nativeNotifications"] = null;
  const webPush = createWebPushCapability(gateway, { connectionBootstrap });
  const placementStartup = createApplicationPlacementStartup({
    gateway,
    sessions,
    chatSubmissions,
  });
  const chatAttachmentHandoff = createChatAttachmentHandoff(gateway);
  let canonicalRequest: CanonicalHistoryWrite | undefined;
  let canonicalHistoryWrite: CanonicalHistoryWrite | undefined;
  const writeHistory = (mode: "push" | "replace", next: RouteLocation) => {
    const request = canonicalRequest;
    canonicalRequest = undefined;
    const previous = canonicalHistoryWrite;
    // Only this delegated write carries the continuation; nested ordinary writes
    // must retire pending focus, and cached route publication must not inherit it.
    canonicalHistoryWrite =
      mode === "replace" &&
      request &&
      sameRouteLocation(history.location(), request.source) &&
      sameRouteLocation(next, request.destination)
        ? request
        : undefined;
    try {
      history[mode](next);
    } finally {
      canonicalHistoryWrite = previous;
    }
  };
  const routerHistory: RouterHistory = {
    location: () => history.location(),
    listen: (listener) => history.listen(listener),
    push: (next) => writeHistory("push", next),
    replace: (next) => writeHistory("replace", next),
  };
  let routerStarted = false;
  let pendingRouterStartNavigation: { location: RouteLocation; mode: "push" | "replace" } | null =
    null;
  let pendingGatewayConnection =
    startup.pendingGatewayUrl !== null
      ? {
          gatewayUrl: startup.pendingGatewayUrl,
          token: startup.pendingGatewayToken,
          bootstrapToken: startup.pendingBootstrapToken ?? "",
          ...(startup.pendingBootstrapProfile
            ? { bootstrapProfile: startup.pendingBootstrapProfile }
            : {}),
        }
      : null;
  let lastPostConnectClient: GatewayBrowserClient | null = null;
  let lastRecoveryClient: GatewayBrowserClient | null = null;
  let browserBootstrapAttempted = Boolean(
    hasPendingGateway || startup.nativeClient || startup.pendingBootstrapToken,
  );
  const initialConnectionRevision = gateway.connectionRevision;
  let firstConfigConnection = true;
  const stopPostConnect = gateway.subscribe((snapshot) => {
    if (snapshot.phase === "connected") {
      browserBootstrapAttempted = true;
    }
    if (
      !browserBootstrapAttempted &&
      snapshot.phase === "stopped" &&
      (snapshot.lastErrorCode === ConnectErrorDetailCodes.AUTH_TOKEN_MISSING ||
        snapshot.lastErrorCode === ConnectErrorDetailCodes.AUTH_PASSWORD_MISSING)
    ) {
      browserBootstrapAttempted = true;
      startupLifecycle.trackDisposer(
        import("./browser-bootstrap.runtime.ts").then(({ startBrowserBootstrapRecovery }) =>
          gateway.snapshot.client === snapshot.client &&
          gateway.connectionRevision === initialConnectionRevision &&
          !startupLifecycle.signal.aborted
            ? startBrowserBootstrapRecovery(gateway, basePath)
            : () => {},
        ),
        () => {},
      );
    }
    if (snapshot.phase !== "connected" || !snapshot.client) {
      lastPostConnectClient = null;
      lastRecoveryClient = null;
      return;
    }
    const client = snapshot.client;
    if (lastPostConnectClient !== client) {
      lastPostConnectClient = client;
      const ifNeeded = firstConfigConnection;
      firstConfigConnection = false;
      void config.refresh({ ifNeeded, signal: startupLifecycle.signal });
      void connectionBootstrap.run(
        "session-observer",
        () => sendSessionObserverVisibility(gateway.snapshot),
        { background: Boolean(pendingReconnectReply(client)) },
      );
    }
    if (!client.recoveryScopeReady || lastRecoveryClient === client) {
      return;
    }
    lastRecoveryClient = client;
    placementStartup.resumeRecovery();
  });
  const confirmPendingGatewayConnection = () => {
    const pending = pendingGatewayConnection;
    if (!pending) {
      return false;
    }
    if (gateway.isConnectionDeferred?.()) {
      return false;
    }
    pendingGatewayConnection = null;
    const credentials = resolveGatewayCredentialsForUrlEdit(
      gateway.connection.gatewayUrl,
      pending.gatewayUrl,
      gateway.connection,
    );
    gateway.connect({
      gatewayUrl: pending.gatewayUrl,
      token: pending.bootstrapToken ? "" : (pending.token ?? credentials.token),
      password: credentials.password,
      bootstrapToken: pending.bootstrapToken,
      bootstrapProfile: pending.bootstrapProfile,
    });
    return true;
  };
  const cancelPendingGatewayConnection = () => {
    pendingGatewayConnection = null;
  };
  const pluginLanding =
    firstRunDefaultLanding && !initial.startupLocationChanged
      ? createPluginLanding({
          startup: applicationLocation,
          history,
          basePath,
          initialRoutingLocation,
          setupDecision: initialFirstRunDecision,
          resolveInitialLocation,
          signal: startupLifecycle.signal,
          replace: (route, location) => context.replace(route, location),
        })
      : undefined;
  const navigateWithMode = (
    routeId: RouteId,
    options: ApplicationNavigationOptions | undefined,
    requested: "push" | "replace",
    canonicalSource?: Readonly<RouteLocation>,
  ) => {
    pluginLanding?.cancel();
    const location = applicationRouteLocation(router, basePath, routeId, options);
    if (!routerStarted) {
      pendingRouterStartNavigation = { location, mode: requested };
    }
    const samePage = routerStarted && sameRouteLocation(history.location(), location);
    const historyMode = samePage ? "replace" : requested;
    const previousRequest = canonicalRequest;
    // Only context.replace supplies canonicalSource; the history delegate still validates the write.
    canonicalRequest =
      canonicalSource && sameRouteLocation(history.location(), canonicalSource)
        ? { source: { ...canonicalSource }, destination: { ...location } }
        : undefined;
    try {
      const navigationPromise = router.navigate(
        routeId,
        context,
        { history: historyMode },
        location,
      );
      void navigationPromise.catch((error: unknown) => {
        console.error("[openclaw] route navigation failed", error);
      });
      return navigationPromise;
    } finally {
      canonicalRequest = previousRequest;
    }
  };
  const navigateAndWait = (routeId: RouteId, options?: ApplicationNavigationOptions) =>
    navigateWithMode(routeId, options, "push");
  const plugins = new ControlUiPluginRuntime(() => context, pluginLanding?.offer);
  const guestWelcome = startsApplicationRouter
    ? createGuestWelcome({
        gateway,
        isHomeLanding: async () =>
          firstRunDefaultLanding &&
          isResolvedDefaultLanding(resolveInitialLocation(), history, basePath),
        openSession: (sessionKey, agentId) =>
          openPreferredApplicationSession(context, sessionKey, agentId),
      })
    : undefined;
  let nativeConversation: NativeConversationBridge | null = null;
  const context: ApplicationContext = {
    basePath,
    resourceBasePath,
    lifecycleAbortSignal: startupLifecycle.signal,
    router,
    get routeOutlet() {
      return shell?.routeOutlet;
    },
    gateway,
    connectionBootstrap,
    agents,
    get offlineSessionDefaults() {
      return warmBoot && gateway.connectionRevision === warmBootConnectionRevision
        ? (bootRecordPersistence?.readSessionDefaults() ?? null)
        : null;
    },
    agentIdentity: createAgentIdentityCapability(gateway, bootRecordPersistence?.readAgentIdentity),
    agentSelection,
    settingsAgentSelection,
    acquireChannels,
    config,
    scopeUpgrade,
    sidebarAttention,
    runtimeConfig,
    sessions,
    placementStartup,
    plugins,
    guestWelcome,
    assistantDock: new AssistantDock(),
    overlays,
    navigation,
    theme,
    nativeChatDrafts,
    get nativeConversation() {
      return nativeConversation;
    },
    get nativeDeviceSettings() {
      return nativeDeviceSettings;
    },
    get nativeNotifications() {
      return nativeNotifications;
    },
    webPush,
    chatSubmissions,
    chatAttachmentHandoff,
    navigate: (routeId, options) => {
      void navigateAndWait(routeId, options);
    },
    navigateAndWait,
    get canonicalHistoryWrite() {
      return canonicalHistoryWrite;
    },
    replace: (routeId, options, canonicalSource) => {
      void navigateWithMode(routeId, options, "replace", canonicalSource);
    },
    revalidate: (routeId) => router.revalidate(context, routeId),
    preload: (routeId) => router.preloadLocation(locationForRoute(routeId, basePath), context),
  };
  if (pendingNativeControlAuth) {
    const pending = pendingNativeControlAuth;
    const timeout = pending.deferBrowserStart
      ? setTimeout(() => {
          if (startupLifecycle.signal.aborted) {
            return;
          }
          gateway.failDeferredConnection?.();
        }, DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS)
      : null;
    startupLifecycle.addDisposer(() => {
      if (timeout !== null) {
        clearTimeout(timeout);
      }
    });
    void pending.admitted.then((admittedGatewayUrl) => {
      if (startupLifecycle.signal.aborted || !connectionClientOptions) {
        return;
      }
      if (pending.deferBrowserStart && gateway.isConnectionDeferred?.() === false) {
        return;
      }
      if (timeout !== null) {
        clearTimeout(timeout);
      }
      const previousGatewayUrl = gateway.connection.gatewayUrl;
      const admittedSelection = loadGatewaySessionSelection(admittedGatewayUrl);
      connectionClientOptions.nativeConnectAuth = pending.nativeConnectAuth;
      setNativeControlHost(true);
      gateway.releaseDeferredConnection?.();
      gateway.connect({
        gatewayUrl: admittedGatewayUrl,
        token: "",
        password: "",
      });
      if (
        !deferredNativeStart &&
        isPersistedSessionLanding(applicationLocation, basePath) &&
        gatewayCredentialScope(admittedGatewayUrl) !== gatewayCredentialScope(previousGatewayUrl) &&
        isPersistedSessionLanding(history.location(), basePath)
      ) {
        void resolveInitialApplicationLocation({
          location: history.location(),
          basePath,
          sessionKey: admittedSelection.sessionKey,
          gateway,
          agentsList: () => agents.state.agentsList,
          ensureAgentsList: () => agents.ensureList(),
          selectedAgentId: admittedSelection.selectedAgentId,
          signal: startupLifecycle.signal,
        })
          .then((resolved) => {
            if (
              startupLifecycle.signal.aborted ||
              gateway.connection.gatewayUrl !== admittedGatewayUrl ||
              !isPersistedSessionLanding(history.location(), basePath) ||
              sameRouteLocation(history.location(), resolved)
            ) {
              return;
            }
            const routeId = routeIdFromPath(resolved.pathname, basePath);
            if (routeId) {
              context.replace(routeId, resolved);
            }
          })
          .catch((error: unknown) => {
            console.error("[openclaw] admitted Gateway session resolution failed", error);
          });
      }
    });
  }
  return {
    context,
    router,
    documentMode,
    navigateAppLink: (url) => navigateApplicationLink(context, url),
    get readOnlyConfig() {
      return isDocumentGateway() ? config.current.readOnlyConfig : undefined;
    },
    get warmBoot() {
      return warmBoot && gateway.connectionRevision === warmBootConnectionRevision;
    },
    focusLocation,
    get pendingGatewayConnection() {
      return pendingGatewayConnection;
    },
    confirmPendingGatewayConnection,
    cancelPendingGatewayConnection,
    setShell: (owner) => {
      shell = owner;
    },
    start: () => {
      const { bootstrapToken, token, password } = gateway.connection;
      const waitForHello =
        (bootstrapToken || gateway.hasStoredDeviceToken?.()) &&
        !token &&
        !password &&
        isDocumentGateway();
      if (
        !startupLifecycle.signal.aborted &&
        !waitForHello &&
        !pendingNativeControlAuth?.deferBrowserStart
      ) {
        void config.refresh({ ifNeeded: true, signal: startupLifecycle.signal });
      }
      const stopRouter = () => router.stop();
      const earlyNewConnection = earlyGateway !== undefined && !earlyGateway.credentials;
      if (startsApplicationRouter) {
        startupLifecycle.addDisposer(stopRouter);
      }
      const steps: StartupStep[] = [
        () => {
          if (!pendingNativeControlAuth?.deferBrowserStart) {
            gateway.start();
          }
          return () => {
            if (earlyNewConnection && !gateway.snapshot.client) {
              earlyGateway.transport.client.stop();
            }
            gateway.stop();
          };
        },
        () => {
          const refresh = () => gateway.snapshot.client?.refreshChatTimeouts();
          refresh();
          return config.subscribe(refresh);
        },
        () => startGatewayPageActivation(gateway, document, window),
        () => startGatewayPresenceActivity(gateway, document),
        () => startBrowserTelemetryWhenEnabled(gateway, config, basePath, isDocumentGateway),
        () => startControlUiInteractionTiming(gateway, router, basePath, isDocumentGateway),
        () => guestWelcome?.start(),
        () => {
          let stopLanding: (() => void) | undefined;
          const start = () => {
            if (!stopLanding && startsApplicationRouter && config.current.openclawIdEnabled) {
              stopLanding = landDueMemberOnNewSession(gateway, {
                isDefaultLanding: async () =>
                  firstRunDefaultLanding &&
                  isResolvedDefaultLanding(resolveInitialLocation(), history, basePath),
                openNewSession: () => void navigateWithMode("new-session", undefined, "replace"),
              });
            }
          };
          const stopConfig = config.subscribe(start);
          start();
          return () => {
            stopConfig();
            stopLanding?.();
          };
        },
        () => {
          plugins.start();
          return () => plugins.dispose();
        },
      ];
      // SAFETY: WebKit supplies the optional handler map; the native initializer checks each callable.
      const nativeWindow = window as Window & { webkit?: { messageHandlers?: unknown } };
      if (nativeWindow.webkit?.messageHandlers) {
        steps.unshift(async () => {
          const { startNativeCapabilities } = await import("./native-startup.runtime.ts");
          return startNativeCapabilities(context, startupLifecycle, (capabilities) => {
            nativeConversation = capabilities.conversation;
            nativeDeviceSettings = capabilities.deviceSettings;
            nativeNotifications = capabilities.notifications;
          });
        });
      }
      steps.push(() =>
        startModelSetupFirstRunRedirectAfterLocation({
          context,
          enabled: firstRunDefaultLanding,
          history,
          initialLocationReady: initialRoutingLocationReady,
          onInitialDecision: () => resolveInitialFirstRunDecision?.(),
          ...(deferInitialLocationUntilGateway
            ? {
                redirect: () =>
                  history.replace({
                    ...locationForRoute("model-providers", basePath),
                    search: "?firstRun=1",
                  }),
              }
            : {}),
        }),
      );
      if (startsApplicationRouter) {
        if (deferInitialLocationUntilGateway && initialFirstRunDecision) {
          steps.push(() => initialFirstRunDecision);
        }
        steps.push(async () => {
          const pendingNavigation = pendingRouterStartNavigation;
          pendingRouterStartNavigation = null;
          routerStarted = true;
          if (pendingNavigation) {
            history[pendingNavigation.mode](pendingNavigation.location);
          }
          await startApplicationRouter(router, routerHistory, basePath, context);
          return stopRouter;
        });
      }
      if (firstRunDefaultLanding) {
        steps.push(() => {
          startupLifecycle.trackDisposer(
            startModelSetupFirstRunRedirectAfterLocation({
              context,
              enabled: false,
              history,
              initialLocationReady: resolveInitialLocation(),
              installLocation: async (location) => {
                const routeId = routeIdFromPath(location.pathname, basePath);
                if (routeId) {
                  await router.navigate(routeId, context, { history: "replace" }, location);
                } else {
                  history.replace(location);
                }
              },
              shouldInstallLocation: () =>
                parsedInitialSession
                  ? sameRouteLocation(history.location(), initialRoutingLocation)
                  : deferredNativeStart
                    ? isPersistedSessionLanding(applicationLocation, basePath) &&
                      isPersistedSessionLanding(history.location(), basePath)
                    : isDefaultChatLanding(history.location(), basePath),
            }),
            (error) => {
              console.error("[openclaw] initial session location failed", error);
            },
          );
        });
      }
      return startupLifecycle.run(steps);
    },
    stop: () => {
      stopBrowserAuthRecovery();
      startupLifecycle.stop();
      stopWarmBootConnection?.();
      bootRecordPersistence?.dispose();
      stopPostConnect();
      stopForegroundBootstrap();
      connectionBootstrap.reset();
      agents.dispose();
      agentSelection.dispose();
      settingsAgentSelection.dispose();
      scopeUpgrade.dispose();
      sidebarAttention.dispose();
      placementStartup.dispose();
      sessions.dispose();
      stopConfigWriteSuspension();
      stopUpdateToast();
      stopBootstrapPreferences();
      runtimeConfig.dispose();
      overlays.dispose();
      theme.dispose();
      nativeChatDrafts.dispose();
      linkReaderRouting.dispose();
      mcpAppRouting.dispose();
      nativeLinkRouting.dispose();
      webPush.dispose();
      chatSubmissions.clear();
      chatAttachmentHandoff.dispose();
    },
  };
}
