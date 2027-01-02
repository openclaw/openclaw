import type { JSX as SolidJSX } from "@solidjs/web";
import { onSettled, Show, untrack } from "solid-js";
import { formatDocumentTitle, isSettingsTakeover, pageTitleForRoute } from "../app-navigation.ts";
import { isSessionRouteId, navigationUsesSessionRoster } from "../app-route-paths.ts";
import type { RouteId } from "../app-routes.ts";
import { sessionRefFromPath } from "../app-session-route-paths.ts";
import "../components/app-topbar-solid.tsx";
import "../components/assistant-panel-solid.tsx";
import type { AppSidebarElement } from "../components/app-sidebar.tsx";
import "../components/resizable-divider.ts";
import type { CommandPaletteTargetDetail } from "../components/command-palette-contract.ts";
import { activeElement } from "../components/focus-navigation.ts";
import { askBrandLabel } from "../components/theme-brand-label.ts";
import { normalizeAgentLabel } from "../lib/agents/display.ts";
import { createIdleImport } from "../lib/idle-import.ts";
import { subscribeI18n } from "../lib/reactive/i18n.ts";
import { listen } from "../lib/reactive/listener.ts";
import { resolveSessionDisplayName } from "../lib/session-display.ts";
import {
  isUiGlobalSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
  resolveUiConfiguredMainKey,
  resolveUiKnownSelectedGlobalAgentId,
} from "../lib/sessions/session-key.ts";
import { pluginPageLabel } from "../pages/plugin/route.tsx";
import { equalShellRouteState, selectShellRouteState } from "./app-host-route-state.ts";
import { ShellChromeOwner, type ShellChromeHost } from "./app-shell-chrome.ts";
import type { ShellOwnedElements } from "./app-shell-components.ts";
import {
  ShellGatewayOwner,
  type OutboxStoreRuntime,
  type ShellGatewayHost,
  type StoredOutboxScopeHost,
} from "./app-shell-gateway.ts";
import { ShellNavigationOwner, type ShellNavigationHost } from "./app-shell-navigation.ts";
import { ShellPresentation } from "./app-shell-presentation.ts";
import "./app-shell-locale-recovery.ts";
import { createShellViewCallbacks } from "./app-shell-view-callbacks.ts";
import { readShellView, type ShellView } from "./app-shell-view-state.ts";
import { ApplicationShell, type ShellViewHost } from "./app-shell-view.tsx";
import type { ApplicationRuntime } from "./bootstrap.ts";
import type { ApplicationContext } from "./context.ts";
import { syncControlUiSystemChrome } from "./control-ui-presentation.ts";
import type { SolidReadinessShell } from "./control-ui-readiness-solid.ts";
import type { ControlUiReadiness, ControlUiReadinessOutlet } from "./control-ui-readiness.ts";
import { createGatewayControlUiReloadOptions } from "./gateway-control-ui-reload.ts";
import { gatewayPresentationScope } from "./gateway-presentation-scope.ts";
import { usesBrowserDrawer } from "./mobile-nav-layout.ts";
import { postNativeNavState, type NativeNavState } from "./native-nav-state.ts";
import { isNativeEmbedHost } from "./native-web-chrome.ts";
import { NAVIGATION_AUTO_COLLAPSE_IDLE } from "./navigation-auto-collapse.ts";
import { resolveOnboardingMode } from "./onboarding-mode.ts";
import { RouteElements, type RouteElementEvent } from "./route-elements.ts";
import { changedServerUiPrefs } from "./server-prefs-intent.ts";
import { isApplyingServerUiPrefs, pushServerUiPrefs } from "./server-prefs.ts";
import { setSettingsChangeListener } from "./settings.ts";
import { ShellLayoutOwner } from "./shell-layout-owner.ts";
import { retryStaleChunkReloadWhenReachable } from "./stale-chunk-reload.ts";

export class ShellOwner
  extends ShellPresentation
  implements ShellChromeHost, ShellGatewayHost, ShellNavigationHost, ShellViewHost
{
  runtime: ApplicationRuntime | undefined;
  readiness: ControlUiReadiness | undefined;
  onboarding = false;
  private readonly cleanups: Array<() => void> = [];
  readonly shellLayout = new ShellLayoutOwner();
  readonly renderedShellElements = new RouteElements();
  readonly queryRenderedElement = (tagName: string): Element | null =>
    [...Object.values(this.elements), this.terminalPanel].find(
      (element) => element?.isConnected && element.localName === tagName,
    ) ??
    this.renderedShellElements.renderedElement(tagName) ??
    this.routeOutlet?.renderedElement?.(tagName) ??
    null;
  queryRenderedElements<K extends keyof HTMLElementTagNameMap>(tag: K): HTMLElementTagNameMap[K][];
  queryRenderedElements(tag: string): HTMLElement[];
  queryRenderedElements(tag: string): HTMLElement[] {
    return this.renderedShellElements
      .renderedElements(tag)
      .concat(this.routeOutlet?.renderedElements?.(tag) ?? []);
  }
  readonly elements: ShellOwnedElements = {};
  get browserRestoreWidth() {
    return this.shellChrome.panels.browserRestoreWidth;
  }
  readonly finishBrowserRestore = () => {
    this.shellChrome.panels.finishBrowserRestore();
    this.invalidate();
  };
  commandPaletteTarget: CommandPaletteTargetDetail | undefined;
  navDrawerTrigger: HTMLElement | null = null;
  shellElement?: HTMLElement;
  routeOutlet?: ControlUiReadinessOutlet;
  terminalPanel?: HTMLElement & { readonly available?: boolean };
  navDrawerElement?: HTMLElement;
  navBackdropElement?: HTMLElement;
  contentElement?: HTMLElement;
  toastElement?: HTMLElement;
  readonly navigationSidebar: ShellChromeHost["navigationSidebar"] &
    Partial<
      Pick<
        AppSidebarElement,
        | "newSessionInRail"
        | "connectionFlagAllowed"
        | "navigationVisible"
        | "navigationCollapsed"
        | "sidebarAlongsidePage"
        | "updateComplete"
        | "findSidebarHovercardRowByKey"
      >
    > = document.createElement("openclaw-app-sidebar");
  lastWorkspaceLocation: ShellNavigationHost["lastWorkspaceLocation"] = null;
  custodianMinimizeRequestId = 0;
  firstUse = false;
  lastConcreteRouteId: RouteId | undefined;
  lastLocalePrefSignature: string | null = null;
  outboxStoreRuntime: OutboxStoreRuntime | null = null;
  get storedOutboxes() {
    const context = this.context;
    return context ? this.outboxStoreRuntime?.read(this.storedOutboxScopeHost(context)) : undefined;
  }
  private outboxStoreUnsubscribe: (() => void) | null = null;
  readonly outboxStoreImport = createIdleImport(
    () =>
      import("../lib/chat/outbox-store-projection.ts").then((module) =>
        module.createStoredChatOutboxReader(),
      ),
    (runtime) => this.installOutboxStoreRuntime(runtime),
  );
  private lastNativeNavState: NativeNavState | undefined;
  didConsiderNativeRouteRestore = false;
  pendingNativeNewSession = false;
  readonly shellNavigation = new ShellNavigationOwner(this);
  private readonly shellChrome = new ShellChromeOwner(this);
  private readonly shellGateway = new ShellGatewayOwner(this);
  readonly viewCallbacks = createShellViewCallbacks(this);

  get context(): ApplicationContext | undefined {
    return this.runtime?.context;
  }

  get onboardingMode(): boolean {
    const routeSearch = this.routeState.location?.search;
    return routeSearch === undefined ? this.onboarding : resolveOnboardingMode(routeSearch);
  }

  get initialConnectionPending(): boolean {
    const runtime = this.runtime;
    if (
      !runtime ||
      this.routeState.routeId !== undefined ||
      isNativeEmbedHost() ||
      runtime.warmBoot
    ) {
      return false;
    }
    const { gateway, basePath } = runtime.context;
    const { phase, lastError } = gateway.snapshot;
    return (
      phase !== "connected" &&
      !gatewayPresentationScope(gateway).readyOnce &&
      (phase !== "connecting" ||
        lastError !== null ||
        sessionRefFromPath(location.pathname, basePath)?.namespace !== "chat")
    );
  }

  get workspaceChromeVisible(): boolean {
    const routeId = this.routeState.routeId;
    return (
      !isSettingsTakeover(
        routeId,
        this.context?.gateway.snapshot.hello?.controlUiTabs,
        this.routeState.location,
        this.context?.basePath,
      ) && !this.onboardingMode
    );
  }

  storedOutboxScopeHost(context: ApplicationContext): StoredOutboxScopeHost {
    const gatewaySnapshot = context.gateway.snapshot;
    return {
      client: gatewaySnapshot.client,
      connected: gatewaySnapshot.phase === "connected",
      settings: { gatewayUrl: context.gateway.connection.gatewayUrl },
      assistantAgentId: gatewaySnapshot.assistantAgentId,
      agentsList: context.agents.state.agentsList,
      hello: gatewaySnapshot.hello,
    };
  }

  private chatTitleContext(
    context: ApplicationContext,
    outboxScopeHost: StoredOutboxScopeHost,
  ): string {
    const sessionKey = this.activeSessionKey;
    const parsed = parseAgentSessionKey(sessionKey);
    const mainAgentId = isUiGlobalSessionKey(sessionKey)
      ? resolveUiKnownSelectedGlobalAgentId(outboxScopeHost)
      : parsed?.rest === resolveUiConfiguredMainKey(outboxScopeHost)
        ? normalizeAgentId(parsed.agentId)
        : undefined;
    const agent = mainAgentId
      ? context.agents.state.agentsList?.agents.find(
          (candidate) => normalizeAgentId(candidate.id) === mainAgentId,
        )
      : undefined;
    return agent
      ? normalizeAgentLabel(agent)
      : resolveSessionDisplayName(
          sessionKey,
          context.sessions.presentation.result?.sessions.find(
            (session) => session.key === sessionKey,
          ),
        );
  }

  constructor(
    public element: HTMLElement,
    runtime?: ApplicationRuntime,
    readiness?: ControlUiReadiness,
    onboarding = false,
  ) {
    super();
    this.runtime = runtime;
    this.readiness = readiness;
    this.onboarding = onboarding;
  }

  get isConnected() {
    return this.element.isConnected;
  }

  replaceRuntime(runtime: ApplicationRuntime): void {
    if (runtime.context !== this.context) {
      this.shellChrome.abandonPendingLazyActionForContext();
      this.resetShellState();
    }
    this.runtime = runtime;
  }

  override invalidate(): void {
    this.readiness?.invalidate();
    super.invalidate();
  }

  connect(): void {
    const context = this.context;
    this.resumePresentation();
    const runtime = this.runtime;
    if (context && runtime) {
      const watch = (
        source: { subscribe(listener: () => void): () => void },
        synchronize?: () => void,
      ) => {
        const publish = () => {
          synchronize?.();
          this.invalidate();
        };
        this.cleanups.push(source.subscribe(publish));
        publish();
      };
      watch(context.gateway, () => {
        this.shellChrome.synchronizeCommandPaletteScope();
        this.shellGateway.synchronizeGateway(context.gateway.snapshot);
        this.publishStoredOutboxSessionFacts();
      });
      watch(context.config);
      watch(context.navigation);
      watch(context.agentSelection);
      watch(context.settingsAgentSelection);
      watch(context.agents, () => {
        this.publishStoredOutboxSessionFacts();
        this.ensureAgentsList(context.gateway.snapshot, context.agents);
      });
      watch(context.overlays);
      watch({ subscribe: subscribeI18n });
      watch(context.theme);
      watch(context.runtimeConfig, () => {
        void this.shellGateway
          .ensureRuntimeConfig(context.gateway.snapshot, context.runtimeConfig)
          .catch(() => undefined);
        void this.shellGateway.reconcileServerUiPrefs(context.runtimeConfig);
      });
      const cancelDraftFocus = () => {
        context.newSessionFocus = undefined;
      };
      const updateRoute = () => {
        const state = runtime.router.getState();
        const next = selectShellRouteState(state);
        const destination = state.pendingMatches[0] ?? state.matches[0];
        if (
          destination?.routeId !== "new-session" ||
          (typeof context.newSessionFocus === "object" &&
            context.newSessionFocus.composerSearch !== destination.location.search) ||
          destination.status === "error" ||
          destination.status === "notFound"
        ) {
          cancelDraftFocus();
        }
        if (!equalShellRouteState(this.routeState, next)) {
          if (
            next.routeId === "new-session" &&
            !next.routeFailed &&
            next.routeId !== this.routeState.routeId &&
            this.routeState.committedRouteId &&
            !this.navDrawerOpen &&
            activeElement(this.element) !== document.body
          ) {
            context.newSessionFocus ??= () => {
              if (
                !this.navDrawerOpen &&
                !document.openClawModalLayers?.size &&
                activeElement(this.element) === document.body
              ) {
                this.shellChrome.restoreFocusTo(this.contentElement);
              }
            };
          }
          this.shellNavigation.updateRouteState(next);
        } else if (this.routeState.sessionUrlPending !== next.sessionUrlPending) {
          this.routeState = next;
          this.shellNavigation.synchronizeSessionUrl();
        } else if (this.routeState.pendingSettingsRouteId !== next.pendingSettingsRouteId) {
          this.routeState = next;
        }
      };
      this.cleanups.push(
        cancelDraftFocus,
        runtime.router.subscribe(updateRoute),
        listen(document, "focusin", cancelDraftFocus, { capture: true }),
        listen(this.element, "click", cancelDraftFocus, { capture: true }),
      );
      this.shellNavigation.updateRouteState(selectShellRouteState(runtime.router.getState()));
      for (const source of [context.plugins, context.agentIdentity, context.nativeDeviceSettings]) {
        if (source) {
          this.cleanups.push(source.subscribe(() => this.invalidate()));
        }
      }
      this.cleanups.push(
        context.gateway.subscribeEvents(this.handleGatewayEvent),
        this.shellGateway.observeSessions(context.sessions, () => this.syncDocumentTitle()),
        context.placementStartup.subscribe(() =>
          this.shellNavigation.recoverDeletedActiveSession(),
        ),
      );
      let active = true;
      const startedAt = Date.now();
      const idle = createIdleImport(
        () => import("./app-shell-idle.runtime.ts"),
        ({ connectShellIdle }) => {
          if (active) {
            this.cleanups.push(connectShellIdle(this, context, startedAt));
          }
        },
      );
      idle.schedule();
      this.cleanups.push(() => {
        active = false;
        idle.dispose();
      });
      if (this.pendingNativeNewSession) {
        this.pendingNativeNewSession = false;
        this.handleNativeNewSession();
      }
    }
    if (this.outboxStoreRuntime) {
      this.installOutboxStoreRuntime(this.outboxStoreRuntime);
    }
    this.outboxStoreImport.schedule();
    this.shellChrome.connect();
    setSettingsChangeListener((previous, next) => {
      if (isApplyingServerUiPrefs()) {
        return;
      }
      const prefs = changedServerUiPrefs(previous, next);
      const runtimeConfig = this.context?.runtimeConfig;
      if (prefs && runtimeConfig) {
        pushServerUiPrefs(runtimeConfig, prefs, {
          profile: this.context?.gateway.snapshot,
          afterCommit: ({ needsRefresh, retainedLocal }) => {
            void this.shellGateway.reconcileCommittedServerUiPrefs(
              runtimeConfig,
              needsRefresh,
              retainedLocal,
            );
          },
        });
      }
    });
  }

  disconnect(): void {
    this.suspendPresentation();
    for (const cleanup of this.cleanups.splice(0).toReversed()) {
      cleanup();
    }
    this.shellLayout.dispose();
    this.shellChrome.disconnect();
    syncControlUiSystemChrome(false, { contentCanvas: false, navScrim: false });
    this.outboxStoreImport.dispose();
    this.outboxStoreUnsubscribe?.();
    this.outboxStoreUnsubscribe = null;
    this.lastLocalePrefSignature = null;
    setSettingsChangeListener(null);
    this.shellChrome.preservePendingLazyActionForReload();
    this.resetShellState();
  }

  private installOutboxStoreRuntime(runtime: OutboxStoreRuntime) {
    this.outboxStoreRuntime = runtime;
    runtime.invalidate();
    if (!this.isConnected) {
      return;
    }
    this.outboxStoreUnsubscribe?.();
    this.outboxStoreUnsubscribe = runtime.subscribe(this.refreshStoredOutboxPresentation);
    this.refreshStoredOutboxPresentation();
  }

  private publishStoredOutboxSessionFacts() {
    this.context?.nativeConversation?.publishSessionFacts(this.storedOutboxes?.sessions ?? null);
  }

  private readonly refreshStoredOutboxPresentation = () => {
    this.publishStoredOutboxSessionFacts();
    this.invalidate();
  };

  private resetShellState() {
    this.resetConnectionFeedback();
    this.outboxStoreRuntime?.invalidate();
    this.navDrawerOpen = false;
    this.desktopNavigationExpanded = false;
    this.navigationAutoCollapse = NAVIGATION_AUTO_COLLAPSE_IDLE;
    this.navDrawerTrigger = null;
    this.lastWorkspaceLocation = null;
    this.activeSessionKey = "";
    this.settingsSearchQuery = "";
    this.commandPaletteTarget = undefined;
    this.shellGateway.reset();
  }

  private readonly handleGatewayEvent = this.shellGateway.handleGatewayEvent.bind(
    this.shellGateway,
  );

  readonly toggleNavigationSurface = this.shellChrome.toggleNavigationSurface;

  readonly closeNavDrawer = this.shellChrome.closeNavDrawer;

  readonly openAssistantSheet = () => {
    const trigger = this.navDrawerOpen ? this.navDrawerTrigger : activeElement(this.element);
    if (this.navDrawerOpen) {
      this.closeNavDrawer();
    }
    return () => this.shellChrome.restoreFocusTo(trigger);
  };

  readonly handleNativeNewSession = this.shellChrome.handleNativeNewSession;
  get pendingDebugOverlayMode() {
    return this.shellChrome.pendingDebugOverlayMode;
  }
  readonly togglePendingDebugOverlayMode = this.shellChrome.togglePendingDebugOverlayMode.bind(
    this.shellChrome,
  );
  get pendingShellAction() {
    return this.shellChrome.pendingShellAction;
  }
  readonly isShellComponentRequested = this.shellChrome.isShellComponentRequested;
  get terminalActivationReady(): boolean {
    return this.shellChrome.terminalActivationReady;
  }
  readonly cancelShellComponentRequest = this.shellChrome.cancelShellComponentRequest;
  readonly retryPendingLazyAction = this.shellChrome.retryPendingLazyAction.bind(this.shellChrome);
  readonly shellComponentMounted = (element: HTMLElement): void => {
    queueMicrotask(() => {
      if (this.isConnected && element.isConnected) {
        if (element === this.elements.browserPanel) {
          this.shellChrome.panels.finishBrowserRestore();
        }
        this.invalidate();
        this.readiness?.invalidate();
      }
    });
  };
  readonly openPalette = this.shellChrome.openPalette;
  readonly closePendingPalette = this.shellChrome.closePendingPalette;
  get commandPaletteLoading() {
    return this.shellChrome.commandPaletteLoading;
  }
  readonly refreshControlUi = (): Promise<boolean> => {
    const context = this.context;
    if (!context) {
      return Promise.resolve(false);
    }
    return retryStaleChunkReloadWhenReachable({
      timeoutMs: 0,
      ...createGatewayControlUiReloadOptions(
        context.gateway,
        () => this.context === context && context.overlays.snapshot.controlUiRefreshRequired,
      ),
    });
  };
  readonly handleCommandPaletteSlashCommand = this.shellChrome.handleCommandPaletteSlashCommand;
  readonly restorePendingLazyAction = this.shellChrome.restorePendingLazyAction;
  readonly nativeNavCollapsed = this.shellChrome.nativeNavCollapsed;
  readonly showNavigation = this.shellChrome.showNavigation;
  readonly fitNavigationToContent = this.shellChrome.fitNavigationToContent;
  private syncDocumentTitle() {
    const routeId = this.routeState.routeId;
    const context = this.context;
    if (!routeId || !context) {
      return;
    }
    const outboxScopeHost = this.storedOutboxScopeHost(context);
    let primaryContext =
      routeId === "custodian"
        ? askBrandLabel()
        : pageTitleForRoute(routeId, context.nativeDeviceSettings?.snapshot, () =>
            pluginPageLabel(context, this.routeState.location),
          );
    if (isSessionRouteId(routeId) && this.activeSessionKey) {
      primaryContext = this.chatTitleContext(context, outboxScopeHost) || primaryContext;
    }
    const { phase } = context.gateway.snapshot;
    let title = formatDocumentTitle({
      context: primaryContext,
      brandName: context.theme.branding.brandName,
      attentionCount: phase === "connected" ? context.overlays.snapshot.approvalQueue.length : 0,
    });
    const environment = context.config?.current.environment;
    if (environment) {
      title += ` · ${environment.label}`;
    }
    if (document.title !== title) {
      document.title = title;
    }
  }

  override afterCommit(): void {
    this.commitPresentation();
    if (this.context && this.runtime) {
      const state = readShellView(this);
      this.syncConnectionFeedback(state.gatewayStatus.kind);
      if ((!state.settingsTakeover || state.railAvailable) && !state.nativeEmbed) {
        Object.assign(this.navigationSidebar, state.sidebarProperties, {
          gatewayStatus: state.chromeGatewayStatus,
          connectionRecovery: this.connectionRecovery,
          connectionFlagVisible: this.connectionFlagVisible,
          connectionFlagAllowed: state.navCollapsed && !state.mobileNavLayout,
        });
      }
      this.syncNavigationPresentation(state);
    }
    this.syncDocumentTitle();
    this.restorePendingLazyAction();
    const context = this.context;
    if (!context) {
      return;
    }
    if (this.workspaceChromeVisible) {
      this.shellChrome.panels.restore();
    }
    if ((context.overlays?.snapshot.approvalQueue.length ?? 0) > 0) {
      this.shellChrome.requestShellComponent("approvals");
    }
    this.publishNativeNavState(context);
  }

  private publishNativeNavState(context: ApplicationContext): void {
    const navState = {
      collapsed: this.nativeNavCollapsed(),
      width: context.navigation.snapshot.navWidth,
    } satisfies NativeNavState;
    if (
      navState.collapsed === this.lastNativeNavState?.collapsed &&
      navState.width === this.lastNativeNavState.width
    ) {
      return;
    }
    this.lastNativeNavState = navState;
    postNativeNavState(navState);
  }

  protected override afterNavigationCommit(state: ShellView): void {
    this.commitPresentation();
    if (!this.context || !this.runtime) {
      return;
    }
    if (!state.settingsTakeover && !state.nativeEmbed) {
      this.navigationSidebar.navigationVisible = !state.navigationSurfaceHidden;
      this.navigationSidebar.navigationCollapsed = state.navCollapsed;
      this.navigationSidebar.sidebarAlongsidePage = state.sidebarProperties.sidebarAlongsidePage;
      this.navigationSidebar.newSessionInRail = state.sidebarProperties.newSessionInRail;
      this.navigationSidebar.connectionFlagAllowed = state.navCollapsed && !state.mobileNavLayout;
    }
    this.syncNavigationPresentation(state);
    this.publishNativeNavState(this.context);
  }

  private syncNavigationPresentation(state: ShellView): void {
    if (this.routeState.routeId !== undefined) {
      this.context?.sessions.setNavigationRosterVisible(
        navigationUsesSessionRoster(state.activeRoute) &&
          (!usesBrowserDrawer(state.mobileNavLayout) || !state.navigationSurfaceHidden),
      );
    }
    this.mobileGatewayStatus = state.mobileGatewayStatus;
    const shell = this.shellElement?.isConnected === true ? this.shellElement.classList : undefined;
    syncControlUiSystemChrome(false, {
      contentCanvas:
        shell?.contains("shell--chat") === true &&
        this.contentElement?.classList.contains("content--workbench") !== true,
      navScrim:
        shell?.contains("shell--mobile-nav") === true && shell.contains("shell--nav-drawer-open"),
    });
    const chatPage = this.routeOutlet?.renderedElement?.("openclaw-chat-page");
    if (chatPage) {
      chatPage.navDrawerOpen = state.navDrawerOpen;
      chatPage.gatewayStatus = this.mobileGatewayStatus;
    }
    const newSessionPage = this.routeOutlet?.renderedElement?.("openclaw-new-session-page");
    if (newSessionPage) {
      newSessionPage.navDrawerOpen = state.navDrawerOpen;
      newSessionPage.gatewayStatus = this.mobileGatewayStatus;
    }
  }

  ensureAgentsList(
    snapshot: ApplicationContext["gateway"]["snapshot"],
    agents = this.context?.agents,
  ) {
    void this.shellGateway.ensureAgentsList(snapshot, agents).catch(() => undefined);
  }
}

export type OpenClawShellProps = {
  runtime: ApplicationRuntime;
  getReadiness?: () => ControlUiReadiness | undefined;
  onboarding?: boolean;
  onShell?: (shell: SolidReadinessShell | undefined) => void;
};

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-app-shell": HTMLAttributes<HTMLElement> & {
        "onOpenclaw-route-element"?: (event: RouteElementEvent) => void;
      };
    }
  }
}

export function OpenClawShell(props: OpenClawShellProps): SolidJSX.Element {
  return (
    <Show when={props.runtime} keyed>
      {(runtime): SolidJSX.Element => {
        const element = document.createElement("openclaw-app-shell");
        const initialShellOptions = untrack(() => ({
          readiness: props.getReadiness?.(),
          onboarding: props.onboarding,
        }));
        const owner = new ShellOwner(
          element,
          runtime,
          initialShellOptions.readiness,
          initialShellOptions.onboarding,
        );
        const view = <ApplicationShell host={owner} />;
        onSettled(() => {
          const initialOnShell = props.onShell;
          owner.connect();
          const unmountPresentation = owner.mountPresentation();
          initialOnShell?.(owner);
          return () => {
            if (props.runtime.context !== runtime.context) {
              owner.replaceRuntime(props.runtime);
            }
            unmountPresentation();
            owner.disconnect();
            initialOnShell?.(undefined);
          };
        });
        return (
          <openclaw-app-shell
            onOpenclaw-route-element={owner.renderedShellElements.register}
            ref={(host) => {
              owner.element = host;
              Object.defineProperties(host, {
                readiness: {
                  get: () => owner.readiness,
                  set: (value: ControlUiReadiness | undefined) => {
                    owner.readiness = value;
                  },
                },
                updateComplete: { get: () => owner.updateComplete },
                navigationSidebar: { get: () => owner.navigationSidebar },
                activeSessionKey: { get: () => owner.activeSessionKey },
              });
            }}
          >
            {view}
          </openclaw-app-shell>
        );
      }}
    </Show>
  );
}
