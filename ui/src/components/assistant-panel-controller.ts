import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { isSettingsTakeover } from "../app-navigation.ts";
import { isSessionRouteId, type RouteId } from "../app-route-paths.ts";
import type { AssistantDockOwner } from "../app/assistant-dock.ts";
import { chatInputOwnerForContext } from "../app/chat-input-owner.ts";
import type { ApplicationContext } from "../app/context.ts";
import { sessionParticipationBlocked } from "../app/operator-access.ts";
import { t } from "../i18n/index.ts";
import { listSelectableAgents } from "../lib/agents/display.ts";
import type { ChatSelectionSource } from "../lib/chat/chat-types.ts";
import { formatUiError, UserFacingError } from "../lib/format-error.ts";
import { listen } from "../lib/reactive/listener.ts";
import { MIN_PAGE_WIDTH } from "../lib/right-dock-width.ts";
import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import {
  prepareSessionNavigationHandoff,
  runSessionNavigationIntent,
} from "../lib/sessions/navigation-handoff.ts";
import { findUiSessionRow, sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import {
  buildAgentMainSessionKey,
  normalizeAgentId,
  resolveUiConfiguredMainKey,
  resolveUiConversationIdentity,
  resolveUiDefaultAgentId,
} from "../lib/sessions/session-key.ts";
import type { SolidBridgeElement } from "../lib/solid-bridge.ts";
import { showToast } from "../lib/toast.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import {
  CHAT_ROUTE_READY_EVENT,
  CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT,
} from "../pages/chat/chat-history-events.ts";
import { ownedChatPaneSessionKey } from "../pages/chat/chat-page-navigation.ts";
import type { ChatPaneElement } from "../pages/chat/chat-pane-elements.ts";
import { buildHomeWorkContext } from "../pages/chat/chat-work-context.ts";
import type { CustodianSessionStore } from "../pages/custodian/custodian-session-store.ts";
import { subscribePluginHelp } from "../pages/custodian/plugin-help-state.ts";
import { ASSISTANT_SHEET_MAX_WIDTH, createDockLayout } from "./dock-layout.ts";
import { assistantPanelLayout } from "./dock-panel-layout.ts";
import { CUSTODIAN_PANEL_TOGGLE_EVENT, HOME_PANEL_TOGGLE_EVENT } from "./panel-toggle-contract.ts";
import "../styles/rail-header.css";
import "../styles/assistant-panel.css";

type PluginSession = Parameters<AssistantDockOwner["openSession"]>[0];

type PluginDestination = {
  params: PluginSession;
  activation: object;
  page?: { paneKey?: string; close: () => void };
};
type AssistantDestination = "home" | "custodian" | PluginDestination;

export type AssistantPanelProps = {
  context?: ApplicationContext;
  custodianAvailable: boolean;
  homeAvailable: boolean;
  custodianSuppressed: boolean;
  firstUse: boolean;
  pageSessionKey: string;
  onNavigate?: ApplicationContext["navigate"];
  getPrimaryChatPane?: (sessionKey: string) => ChatPaneElement | undefined;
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
  const portrait = matchMedia("(orientation: portrait)");
  const opensAsPage = (target: AssistantDestination) =>
    narrowDock.matches &&
    (props.pageRouteId === "chat"
      ? target === "home" || portrait.matches
      : props.pageRouteId === "custodian" && portrait.matches);
  let targetScope = "";
  let refreshing = false;
  let homeDefaults: {
    agentsList?: ApplicationContext["agents"]["state"]["agentsList"];
    hello?: ApplicationContext["gateway"]["snapshot"]["hello"];
  } = {};
  let publish: (() => void) | undefined;
  const notify = () => publish?.();
  const getContext = () => props.context ?? application;
  const primaryPane = (key = props.pageSessionKey) => props.getPrimaryChatPane?.(key);
  const dockLayout = createDockLayout({
    layout: assistantPanelLayout,
    reservationPrefix: "assistant",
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
      if (typeof destination !== "string" && destination.page?.paneKey && !openSessionKey()) {
        destination = builtInDestination;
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
          firstUseHold !== "held" &&
          !opensAsPage("custodian") &&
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
      }
      startHomeAfterPrimaryChat();
      dockLayout.syncReservation();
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
        listen(portrait, "change", refresh),
        listen(document, CHAT_ROUTE_READY_EVENT, refresh),
        listen(document, CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT, refresh),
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
    if (props.pageRouteId !== "chat" || props.pageRouteFailed) {
      homeStarted = true;
      return;
    }
    const pane = primaryPane();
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
    if (typeof destination !== "string") {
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
    if (opensAsPage(destination)) {
      return true;
    }
    if (destination === "custodian") {
      return props.custodianSuppressed;
    }
    const context = getContext();
    const sessionPage =
      destination === "home" ? props.pageRouteId === "chat" : isSessionRouteId(props.pageRouteId);
    if (!context || !sessionPage) {
      return false;
    }
    const page = resolveUiConversationIdentity(
      homeDefaults,
      props.pageSessionKey,
      props.pageAgentId,
    );
    const target =
      typeof destination === "string"
        ? homeTarget()
        : resolveUiConversationIdentity(
            homeDefaults,
            destination.params.sessionKey,
            destination.params.agentId,
          );
    return (
      page.sessionKey === target.sessionKey &&
      normalizeAgentId(page.agentId) === normalizeAgentId(target.agentId)
    );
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
      (destination === "custodian" &&
        isSettingsTakeover(
          props.pageRouteId,
          props.context?.gateway.snapshot.hello?.controlUiTabs,
          props.context?.router.getState().location,
          props.context?.basePath,
        ))
    );
  }

  function openSession(params: PluginSession, activation: object): void {
    if (typeof destination === "string") {
      builtInDestination = destination;
    }
    const { context, label } = params;
    openDestination({
      params: structuredClone({ ...params, context: context && { title: label, ...context } }),
      activation,
    });
  }

  function closeSession(activation?: object): void {
    if (activation && (typeof destination === "string" || destination.activation !== activation)) {
      return;
    }
    if (typeof destination !== "string" && destination.page) {
      const { close } = destination.page;
      destination = builtInDestination;
      publishDockState();
      if (mounted) {
        close();
      }
      return;
    }
    setOpen(false);
  }

  function openSessionKey(): string | null {
    if (typeof destination === "string") {
      return null;
    }
    const visible = destination.page
      ? destination.page.paneKey &&
        props.pageRouteId === "chat" &&
        primaryPane(destination.page.paneKey)
      : dockLayout.open && !suppressed();
    return visible ? destination.params.sessionKey : null;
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
    if (opensAsPage(nextDestination) && !dockLayout.open) {
      if (nextDestination === "custodian") {
        if (props.pageRouteId === "chat") {
          (props.onNavigate ?? getContext()?.navigate)?.("custodian", { search: "?from=chat" });
        }
      } else {
        openChatPage(nextDestination === "home" ? undefined : nextDestination);
      }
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
          openChatPage();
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

  function chatPage({ sessionKey, agentId } = homeTarget()) {
    const context = getContext();
    if (!context) {
      return undefined;
    }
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

  function resolveHomePageSelection(source: Node | null) {
    const context = getContext();
    if (
      !context ||
      props.pageRouteId !== "chat" ||
      !opensAsPage("home") ||
      !props.homeAvailable ||
      dockLayout.open
    ) {
      return undefined;
    }
    const target = chatPage();
    const pane = primaryPane();
    if (!target || !pane?.contains(source) || primaryPane(target.sessionKey)) {
      return undefined;
    }
    const session = target.row;
    const access = { method: "chat.send", sessionScope: true, session };
    if (
      session?.archived ||
      session?.providerReview ||
      (session && sessionParticipationBlocked(session)) ||
      session?.sendDisabledReason ||
      !readSessionMethodAccess(context.gateway.snapshot, access).allowed
    ) {
      return undefined;
    }
    return (selection: ChatSelectionSource) => openChatPage(undefined, selection, target);
  }

  function openChatPage(
    plugin?: PluginDestination,
    selection?: ChatSelectionSource,
    target = chatPage(plugin?.params),
  ): void {
    const context = getContext();
    if (!context || !target) {
      return;
    }
    const { sessionKey, agentId } = target;
    const paneKey = plugin ? ownedChatPaneSessionKey(context, sessionKey, agentId) : sessionKey;
    const { pageRouteId, pageSessionKey, pageAgentId } = props;
    if (plugin) {
      const pane = primaryPane(paneKey);
      if (pane) {
        if (plugin.params.context) {
          pane.workContext = undefined;
          pane.workContextAttachment = plugin.params.context;
        }
        return;
      }
      const origin = context.router.getState().location;
      plugin.page = {
        close: () => {
          if (context.router.getState().location.pathname === target.options.pathname) {
            context.replace(pageRouteId, origin);
          }
        },
      };
      destination = plugin;
    }
    const pageReference =
      plugin && !plugin.params.context
        ? buildHomeWorkContext(context, pageRouteId, pageSessionKey, pageAgentId)
        : undefined;
    const { client, hello } = context.gateway.snapshot;
    runSessionNavigationIntent(element, {
      face: "chat",
      sessionKey,
      agentId,
      commit: () => {
        const current = plugin?.params ?? homeTarget();
        if (
          (plugin && destination !== plugin) ||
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
        prepareSessionNavigationHandoff(context.gateway, target.options.pathname, sessionKey);
        if (selection || plugin) {
          void context
            .navigateAndWait("chat", target.options)
            .then(async () => {
              await context.routeOutlet?.settlePresentation();
              const pane = primaryPane(paneKey);
              await pane?.updateComplete;
              await pane?.composerRestored;
              const currentPane =
                context.gateway.snapshot.client === client && primaryPane(paneKey) === pane;
              if (plugin?.page) {
                if (destination !== plugin) {
                  return;
                }
                if (!pane || !currentPane) {
                  destination = builtInDestination;
                  return;
                }
                plugin.page.paneKey = paneKey;
                if (pane.composerElement?.disabled === false) {
                  pane.workContext = pageReference;
                  pane.workContextAttachment = plugin.params.context;
                }
                publishDockState();
              } else if (selection) {
                const attached =
                  currentPane &&
                  pane?.composerElement?.disabled === false &&
                  pane.stageSelectionComment?.({
                    ...selection,
                    sessionKey: pageSessionKey,
                    comment: "",
                  });
                if (!attached) {
                  throw new UserFacingError(t("chat.messages.homeQuoteFailed"));
                }
              }
            })
            .catch((error: unknown) =>
              showToast({ severity: "error", message: formatUiError(error) }),
            );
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
    dockLayout.setOpen(open);
    claimInput(open ? "dock" : "page");
    if (!open && typeof destination !== "string") {
      destination = builtInDestination;
    }
    publishDockState();
    refresh();
  }

  function toggle(): void {
    if (!available()) {
      return;
    }
    if (opensAsPage(destination)) {
      openDestination(destination);
    } else if (!suppressed()) {
      setOpen(!dockLayout.open);
    } else if (destination === "home") {
      openChatPage();
    }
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
    openSession,
    closeSession,
    openDestination,
    homePage: chatPage,
    resolveHomePageSelection,
    openHomePage: openChatPage,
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
