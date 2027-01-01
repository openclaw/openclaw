import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { isSettingsTakeover } from "../app-navigation.ts";
import { isSessionRouteId, type RouteId } from "../app-route-paths.ts";
import type { AssistantDockOwner } from "../app/assistant-dock.ts";
import { chatInputOwnerForContext } from "../app/chat-input-owner.ts";
import type { ApplicationContext } from "../app/context.ts";
import { isNativeMobileHost } from "../app/native-web-chrome.ts";
import { listSelectableAgents } from "../lib/agents/display.ts";
import { focusComposerInput } from "../lib/composer-input.ts";
import { PRESENTATION_CHANGED_EVENT } from "../lib/presentation.ts";
import { listen } from "../lib/reactive/listener.ts";
import { MIN_PAGE_WIDTH } from "../lib/right-dock-width.ts";
import {
  prepareSessionNavigationHandoff,
  runSessionNavigationIntent,
} from "../lib/sessions/navigation-handoff.ts";
import { findUiSessionRow, sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import {
  buildAgentMainSessionKey,
  areUiSessionKeysEquivalent,
  normalizeAgentId,
  resolveUiConfiguredMainKey,
  resolveUiConversationIdentity,
  resolveUiDefaultAgentId,
} from "../lib/sessions/session-key.ts";
import type { SolidBridgeElement } from "../lib/solid-bridge.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import {
  CHAT_PANE_LIFECYCLE_CHANGED_EVENT,
  CHAT_ROUTE_READY_EVENT,
  CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT,
} from "../pages/chat/chat-history-events.ts";
import { unboundPanesWithin, type ChatPaneElement } from "../pages/chat/chat-pane-elements.ts";
import { CHAT_SPLIT_NARROW_QUERY } from "../pages/chat/split-layout-persistence.ts";
import type { CustodianSessionStore } from "../pages/custodian/custodian-session-store.ts";
import { subscribePluginHelp } from "../pages/custodian/plugin-help-state.ts";
import { ASSISTANT_SHEET_MAX_WIDTH, createDockLayout } from "./dock-layout.ts";
import { assistantPanelLayout } from "./dock-panel-layout.ts";
import { CUSTODIAN_PANEL_TOGGLE_EVENT, HOME_PANEL_TOGGLE_EVENT } from "./panel-toggle-contract.ts";
import "../styles/rail-header.css";
import "../styles/assistant-panel.css";

type AssistantDestination =
  | "home"
  | "custodian"
  | {
      params: Parameters<AssistantDockOwner["openSession"]>[0];
      activation: object;
    };

export type AssistantPanelProps = {
  context?: ApplicationContext;
  custodianAvailable: boolean;
  homeAvailable: boolean;
  custodianSuppressed: boolean;
  firstUse: boolean;
  pageSessionKey: string;
  onNavigate?: ApplicationContext["navigate"];
  onSheetOpen?: () => () => void;
  pageAgentId: string;
  pageRouteId: RouteId;
  pageRouteFailed: boolean;
  minimizeRequestId: number;
  store?: CustodianSessionStore;
};
export function createAssistantPanel(
  element: SolidBridgeElement<AssistantPanelProps>,
  scheduleAfterRender: (callback: () => void | (() => void)) => void,
) {
  const props = element;
  let application: ApplicationContext | undefined;
  let mounted = false;
  let initialized = false;
  let pendingRefresh: (() => void) | undefined;
  let stops: (() => void)[] = [];
  let sourceStops: ((() => void) | undefined)[] = [];
  let sources:
    | { context: ApplicationContext | undefined; store: CustodianSessionStore | undefined }
    | undefined;
  let homeStarted = false;
  let destination: AssistantDestination = "custodian";
  let builtInDestination: "home" | "custodian" = "custodian";
  let pendingPrimaryPane: { pane: ChatPaneElement } | null = null;
  let publishedSessionKey: string | null = null;
  let publishedHomeOpen = false;
  let handledMinimizeRequestId = 0;
  let firstUseHold: "none" | "held" | "released" = "none";
  const sidebarDefaults = { width: 400, minWidth: 360, maxWidth: 480, persist: persistTarget };
  const sidebars = { home: { ...sidebarDefaults }, custodian: { ...sidebarDefaults } };
  const narrowDock = matchMedia(
    `(${ASSISTANT_SHEET_MAX_WIDTH}px < width < ${MIN_PAGE_WIDTH + sidebars.home.minWidth}px)`,
  );
  const narrowSplit = matchMedia(CHAT_SPLIT_NARROW_QUERY);
  const sheet = document.documentElement.hasAttribute("data-ipad-browser");
  const wideSplits = () => !sheet && !narrowSplit.matches;
  const homeAsPage = () => !sheet && props.pageRouteId === "chat" && narrowDock.matches;
  let surface: HTMLElement;
  let returnFocus: (() => void) | undefined;
  let targetScope = "";
  let refreshing = false;
  let splitRestored = false;
  let homeDefaults: {
    agentsList?: ApplicationContext["agents"]["state"]["agentsList"];
    hello?: ApplicationContext["gateway"]["snapshot"]["hello"];
  } = {};
  let publish: (() => void) | undefined;
  const notify = () => publish?.();
  const getContext = () => props.context ?? application;
  const chatPanes = (): ChatPaneElement[] =>
    getContext()?.routeOutlet?.renderedElements?.("openclaw-chat-pane") ?? [];
  const primaryPane = (key = props.pageSessionKey) =>
    chatPanes().find(
      (pane) =>
        pane.classList.contains("chat-pane-cache__pane--active") &&
        pane.presented &&
        areUiSessionKeysEquivalent(pane.sessionKey, key),
    );
  const dockLayout = createDockLayout({
    layout: assistantPanelLayout,
    reservationPrefix: "assistant",
    sheet,
    rightSidebar: () => (typeof destination === "string" ? sidebars[destination] : undefined),
    isAvailable: available,
    notify,
  });
  function refresh(): void {
    if (refreshing) {
      return;
    }
    refreshing = true;
    try {
      const wasOpen = dockLayout.open;
      splitRestored ||= !isSessionRouteId(props.pageRouteId) || chatPanes().length > 0;
      const hadFocus = wasOpen && element.contains(document.activeElement);
      const scope = getContext()?.gateway.connection.gatewayUrl ?? "";
      if (scope !== targetScope) {
        targetScope = scope;
        homeStarted = false;
        pendingPrimaryPane = null;
        homeDefaults = {};
        let saved: Record<string, unknown> | null = null;
        try {
          saved = asNullableRecord(
            JSON.parse(getSafeLocalStorage()?.getItem(targetStorageKey()) ?? "null"),
          );
        } catch {}
        destination = saved?.destination === "home" ? "home" : "custodian";
        builtInDestination = destination;
        const restoreWidth = (width: unknown) =>
          typeof width === "number" && Number.isFinite(width)
            ? Math.min(sidebarDefaults.maxWidth, Math.max(sidebarDefaults.minWidth, width))
            : sidebarDefaults.width;
        sidebars.home.width = restoreWidth(saved?.homeWidth);
        sidebars.custodian.width = restoreWidth(saved?.askWidth);
      }
      const context = getContext();
      if (sources?.context !== context) {
        pendingPrimaryPane = null;
      }
      if (context?.gateway.snapshot.phase === "connected") {
        homeDefaults = {
          agentsList: context.agents.state.agentsList ?? homeDefaults.agentsList,
          hello: context.gateway.snapshot.hello,
        };
      }
      if (props.firstUse && firstUseHold === "none") {
        firstUseHold = "held";
      }
      dockLayout.setSuppressed(restoreSuppressed());
      if (
        props.minimizeRequestId > 0 &&
        props.minimizeRequestId !== handledMinimizeRequestId &&
        props.custodianAvailable &&
        props.store
      ) {
        handledMinimizeRequestId = props.minimizeRequestId;
        if (
          !sheet &&
          firstUseHold !== "held" &&
          typeof destination === "string" &&
          props.store.hasRealUserTurn()
        ) {
          openDestination("custodian");
        }
      }
      if (!available()) {
        dockLayout.hideWithoutPersisting();
      } else {
        dockLayout.restoreOpenState();
      }
      if (wasOpen && !dockLayout.open) {
        claimInput("page");
        if (hadFocus && destination === "home") {
          moveFocusToHomePane();
        }
      }
      startHomeAfterPrimaryChat();
      dockLayout.syncReservation();
      if (sheet) {
        element.toggleAttribute("data-assistant-sheet", dockLayout.open);
      }
      if (mounted) {
        subscribeSources();
      }
      publishDockState();
    } finally {
      refreshing = false;
    }
    notify();
  }

  function subscribeSources(): void {
    const context = getContext();
    const store = props.store;
    if (sources && sources.context === context && sources.store === store) {
      return;
    }
    sourceStops.forEach((stop) => stop?.());
    sources = { context, store };
    sourceStops = [
      context?.assistantDock?.attach(owner),
      context ? subscribePluginHelp(context, refresh) : undefined,
      context?.sessions?.subscribe(() => {
        if (isHomeOpen()) {
          notify();
        }
      }),
      ...[store, context?.agentSelection, context?.agents, context?.theme, context?.gateway].map(
        (source) => source?.subscribe(refresh),
      ),
    ];
  }

  function inputsChanged(): void {
    if (!mounted || pendingRefresh) {
      return;
    }
    const pending = () => {
      if (pendingRefresh !== pending) {
        return;
      }
      pendingRefresh = undefined;
      refresh();
    };
    pendingRefresh = pending;
    scheduleAfterRender(pending);
  }

  function attach(nextApplication?: ApplicationContext): void {
    application = nextApplication;
    scheduleAfterRender(() => {
      const open = dockLayout.open;
      dockLayout.connect();
      if (initialized) {
        dockLayout.setOpen(open, false);
      }
      initialized = mounted = true;
      stops = [
        listen(narrowDock, "change", refresh),
        listen(narrowSplit, "change", refresh),
        listen(document, CHAT_ROUTE_READY_EVENT, refresh),
        listen(document, CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT, refresh),
        listen(document, CHAT_PANE_LIFECYCLE_CHANGED_EVENT, inputsChanged, { capture: true }),
        listen(document, PRESENTATION_CHANGED_EVENT, inputsChanged, { capture: true }),
        listen(window, CUSTODIAN_PANEL_TOGGLE_EVENT, handleToggleRequest),
        listen(window, HOME_PANEL_TOGGLE_EVENT, handleToggleRequest),
      ];
      refresh();
      return detach;
    });
  }

  function detach(): void {
    mounted = false;
    pendingRefresh = undefined;
    pendingPrimaryPane = null;
    sourceStops.forEach((stop) => stop?.());
    sourceStops = [];
    sources = undefined;
    stops.forEach((stop) => stop());
    stops = [];
    dockLayout.dispose();
    if (!element.isConnected) {
      if (typeof destination !== "string") {
        closeSession();
      }
      claimInput("page");
    }
  }

  function startHomeAfterPrimaryChat(): void {
    if (homeStarted || !dockLayout.open || destination !== "home") {
      return;
    }
    const pane = primaryPane();
    if (props.pageRouteId !== "chat" || props.pageRouteFailed || (!pane && paneWithoutSession())) {
      homeStarted = true;
      return;
    }
    if (!pane?.transcriptReady || pendingPrimaryPane?.pane === pane) {
      return;
    }
    const pending = { pane };
    pendingPrimaryPane = pending;
    const currentContext = getContext();
    void Promise.resolve()
      .then(() => pane.updateComplete)
      .then(() => {
        if (pendingPrimaryPane !== pending) {
          return;
        }
        pendingPrimaryPane = null;
        if (
          element.isConnected &&
          getContext() === currentContext &&
          primaryPane() === pane &&
          pane.transcriptReady
        ) {
          homeStarted = true;
          refresh();
        }
      });
  }

  function targetStorageKey(): string {
    return `openclaw.assistant.panel.target.v1:${targetScope}`;
  }

  function persistTarget(): void {
    if (sheet || typeof destination !== "string") {
      return;
    }
    try {
      getSafeLocalStorage()?.setItem(
        targetStorageKey(),
        JSON.stringify({
          destination,
          homeWidth: sidebars.home.width,
          askWidth: sidebars.custodian.width,
        }),
      );
    } catch {}
  }

  function homeTarget() {
    const defaults = homeDefaults;
    const agents = listSelectableAgents(defaults.agentsList?.agents ?? []);
    const defaultId = resolveUiDefaultAgentId(defaults);
    const rawSelectedId = getContext()?.agentSelection.state.selectedId;
    const selectedId = rawSelectedId ? normalizeAgentId(rawSelectedId) : "";
    const agentId =
      agents.find((agent) => agent.id === selectedId)?.id ??
      agents.find((agent) => agent.id === defaultId)?.id ??
      agents[0]?.id ??
      defaultId;
    return {
      ...resolveUiConversationIdentity(
        defaults,
        buildAgentMainSessionKey({ agentId, mainKey: resolveUiConfiguredMainKey(defaults) }),
        agentId,
      ),
      agentId,
    };
  }

  function availableFor(target: AssistantDestination): boolean {
    return (
      typeof target !== "string" ||
      (target === "home" ? props.homeAvailable : props.custodianAvailable)
    );
  }

  function available(): boolean {
    return availableFor(destination);
  }

  function suppressed(): boolean {
    if (destination === "custodian") {
      return props.custodianSuppressed;
    }
    if (destination === "home" && homeAsPage()) {
      return true;
    }
    if (destination === "home") {
      return (
        homePane() !== undefined ||
        homeOpeningInSplit() ||
        (props.pageRouteId === "chat" &&
          !props.pageRouteFailed &&
          showingTargetSession("home") &&
          !homeLeftScreen())
      );
    }
    if (props.pageRouteId === "dashboard" && isNativeMobileHost() && !getContext()?.routeOutlet) {
      return false;
    }
    return isSessionRouteId(props.pageRouteId) && showingTargetSession(destination);
  }

  function matchesTarget(
    panelDestination: AssistantDestination,
    sessionKey: string,
    agentId: string,
  ): boolean {
    const page = resolveUiConversationIdentity(homeDefaults, sessionKey, agentId);
    const target =
      typeof panelDestination === "string"
        ? homeTarget()
        : resolveUiConversationIdentity(
            homeDefaults,
            panelDestination.params.sessionKey,
            panelDestination.params.agentId,
          );
    return (
      page.sessionKey === target.sessionKey &&
      normalizeAgentId(page.agentId) === normalizeAgentId(target.agentId)
    );
  }

  function showingTargetSession(panelDestination: AssistantDestination): boolean {
    return (
      Boolean(getContext()) &&
      matchesTarget(panelDestination, props.pageSessionKey, props.pageAgentId)
    );
  }

  const visiblePanes = () => chatPanes().filter((pane) => pane.visuallyPresented);
  const visibleHomePanes = () =>
    visiblePanes().filter((pane) =>
      matchesTarget("home", pane.sessionKey ?? "", pane.agentId ?? props.pageAgentId),
    );

  function homePane(): ChatPaneElement | undefined {
    return isSessionRouteId(props.pageRouteId)
      ? visibleHomePanes().find((pane) => !pane.conversationHidden)
      : undefined;
  }

  const paneWithoutSession = () => wideSplits() && unboundPanesWithin(document).length > 0;

  function homeLeftScreen(): boolean {
    if (visiblePanes().length === 0) {
      return paneWithoutSession();
    }
    const panes = visibleHomePanes();
    return (
      panes.length === 0 ||
      (wideSplits() &&
        panes.some(
          (pane) => pane.conversationHidden && pane.classList.contains("chat-split-view__pane"),
        ))
    );
  }

  function homeOpeningInSplit(): boolean {
    const layout = getContext()?.theme?.settings.chatSplitLayout;
    return (
      layout !== undefined &&
      wideSplits() &&
      !splitRestored &&
      !props.pageRouteFailed &&
      layout.columns.some(({ panes }) =>
        panes.some(
          ({ sessionKey }) => sessionKey !== "global" && matchesTarget("home", sessionKey, ""),
        ),
      )
    );
  }

  function focusHomePane(pane: ChatPaneElement): void {
    if (pane.composerElement?.disabled === false) {
      focusComposerInput(pane.composerElement, { preventScroll: true });
    } else {
      pane.headerElement?.focus({ preventScroll: true });
    }
  }

  function moveFocusToHomePane(): void {
    const pane = homePane();
    void pane?.composerRestored?.then(() => {
      const focused = document.activeElement;
      if (homePane() === pane && (focused === document.body || element.contains(focused))) {
        focusHomePane(pane);
      }
    });
  }

  function claimInput(region: "page" | "dock"): void {
    const context = getContext();
    if (context) {
      chatInputOwnerForContext(context).claim(region);
    }
  }

  function restoreSuppressed(): boolean {
    return (
      suppressed() ||
      firstUseHold === "held" ||
      (homeAsPage() && showingTargetSession("home")) ||
      (destination === "custodian" &&
        isSettingsTakeover(
          props.pageRouteId,
          props.context?.gateway.snapshot.hello?.controlUiTabs,
          props.context?.router.getState().location,
          props.context?.basePath,
        ))
    );
  }

  function openSession(
    params: Parameters<AssistantDockOwner["openSession"]>[0],
    activation: object,
  ): void {
    if (typeof destination === "string") {
      builtInDestination = destination;
    }
    const { context, label, focusComposer } = params;
    openDestination({
      params: structuredClone({
        ...params,
        context: context && { title: label, ...context, focusComposer },
      }),
      activation,
    });
  }

  function closeSession(activation?: object): void {
    if (activation && (typeof destination === "string" || destination.activation !== activation)) {
      return;
    }
    returnFocus = undefined;
    setOpen(false);
  }

  function openSessionKey(): string | null {
    return typeof destination !== "string" && dockLayout.open && !suppressed()
      ? destination.params.sessionKey
      : null;
  }

  function isHomeOpen(): boolean {
    return destination === "home" && dockLayout.open && available() && !suppressed();
  }

  function publishDockState(): void {
    const key = openSessionKey();
    const home = isHomeOpen();
    if (key !== publishedSessionKey || home !== publishedHomeOpen) {
      publishedSessionKey = key;
      publishedHomeOpen = home;
      getContext()?.assistantDock?.notify();
    }
  }

  function openDestination(nextDestination: AssistantDestination): void {
    if (nextDestination === "home" && homeAsPage()) {
      openHomePage();
      return;
    }
    destination = nextDestination;
    dockLayout.setSuppressed(restoreSuppressed());
    if (available()) {
      setOpen(true);
      if (suppressed()) {
        dockLayout.hideWithoutPersisting();
        claimInput("page");
        if (destination === "home") {
          openHomePage();
        } else if (typeof destination !== "string" && destination.params.context) {
          const pane = primaryPane();
          if (pane) {
            pane.workContextAttachment = destination.params.context;
          }
        }
      }
    }
    publishDockState();
    refresh();
  }

  function homePage() {
    const context = getContext();
    if (!context) {
      return undefined;
    }
    const { sessionKey, agentId } = homeTarget();
    const row = findUiSessionRow(context, sessionKey, agentId);
    return {
      sessionKey,
      agentId,
      row,
      ...sessionNavigationTarget({
        context,
        face: "chat",
        sessionKey,
        agentId,
        row: row ?? null,
        focusComposer: true,
      }),
    };
  }

  function resolveHomePageSelection(source: Node) {
    const inSplit = destination === "home" && dockLayout.restorable && homePane();
    if (
      (!sheet && !homeAsPage() && !inSplit) ||
      !props.homeAvailable ||
      !primaryPane()?.contains(source)
    ) {
      return undefined;
    }
    const target = homePage();
    if (!target) {
      return undefined;
    }
    return {
      sessionKey: target.sessionKey,
      agentId: target.agentId,
      session: target.row,
      sourceKey: props.pageSessionKey,
      pane: primaryPane,
      open: (onNavigate: (ready: Promise<void>) => void) => openHomePage(onNavigate, target),
    };
  }

  function openHomePage(onNavigate?: (ready: Promise<void>) => void, target = homePage()): void {
    const context = getContext();
    if (!context || !target) {
      return;
    }
    const pane = showingTargetSession("home") || !primaryPane() ? undefined : homePane();
    if (pane) {
      focusHomePane(pane);
      onNavigate?.(Promise.resolve());
      return;
    }
    const { sessionKey, agentId } = target;
    const { pageRouteId, pageSessionKey } = props;
    const { client, hello } = context.gateway.snapshot;
    runSessionNavigationIntent(element, {
      face: "chat",
      sessionKey,
      agentId,
      commit: () => {
        const current = homeTarget();
        if (
          getContext() !== context ||
          props.pageRouteId !== pageRouteId ||
          props.pageSessionKey !== pageSessionKey ||
          context.gateway.snapshot.client !== client ||
          context.gateway.snapshot.hello !== hello ||
          current.sessionKey !== sessionKey ||
          current.agentId !== agentId
        ) {
          return false;
        }
        if (homeAsPage() && dockLayout.open) {
          dockLayout.hideWithoutPersisting();
          claimInput("page");
        }
        prepareSessionNavigationHandoff(context.gateway, target.options.pathname, sessionKey);
        if (onNavigate) {
          onNavigate(context.navigateAndWait("chat", target.options));
        } else {
          (props.onNavigate ?? context.navigate)("chat", target.options);
        }
        return true;
      },
    });
  }

  function setOpen(open: boolean): void {
    if (firstUseHold === "held") {
      firstUseHold = "released";
    }
    if (open && destination === "home") {
      homeStarted = true;
    }
    persistTarget();
    const entering = sheet && open && !dockLayout.open;
    if (entering) {
      returnFocus = props.onSheetOpen?.();
    }
    dockLayout.setOpen(open);
    claimInput(open ? "dock" : "page");
    if (!open && typeof destination !== "string") {
      destination = builtInDestination;
    }
    publishDockState();
    refresh();
    if (entering) {
      scheduleAfterRender(() => surface.focus({ preventScroll: true }));
    } else if (!open) {
      returnFocus?.();
      returnFocus = undefined;
    }
  }

  function toggle(): void {
    if (!available()) {
      return;
    }
    if (suppressed()) {
      if (destination === "home") {
        openHomePage();
      }
      return;
    }
    setOpen(!dockLayout.open);
  }

  function handleToggleRequest(event: Event): void {
    const requestedDestination = event.type === HOME_PANEL_TOGGLE_EVENT ? "home" : "custodian";
    if (!availableFor(requestedDestination)) {
      return;
    }
    const detail = asNullableRecord(event instanceof CustomEvent ? event.detail : null);
    if (detail?.open === false) {
      if (destination === requestedDestination && firstUseHold !== "held") {
        setOpen(false);
      }
    } else if (destination !== requestedDestination || detail?.open === true) {
      openDestination(requestedDestination);
    } else {
      toggle();
    }
  }

  const owner = {
    props,
    context: getContext,
    destination: () => destination,
    homeStarted: () => homeStarted,
    homeTarget,
    available,
    contentDefined: () => customElements.get("openclaw-assistant-panel-content") !== undefined,
    shouldLoadContent: () =>
      (dockLayout.open && (destination !== "home" || homeStarted)) ||
      (props.custodianAvailable && props.minimizeRequestId > handledMinimizeRequestId),
    get openSessionKey() {
      return openSessionKey();
    },
    get homeOpen() {
      return isHomeOpen();
    },
    dockLayout,
    availableFor,
    claimInput,
    surfaceRef: (node: HTMLElement) => {
      surface = node;
    },
    openSession,
    closeSession,
    openDestination,
    homePage,
    resolveHomePageSelection,
    openHomePage,
    setOpen,
    toggle,
    handleToggleRequest,
    acceptStore(store: CustodianSessionStore) {
      element.store = store;
    },
    refresh,
    notify,
    attach,
    detach,
    inputsChanged,
    subscribe(listener: () => void) {
      publish = listener;
      return () => {
        publish = undefined;
      };
    },
  };
  return owner;
}

export type AssistantPanelOwner = ReturnType<typeof createAssistantPanel>;
