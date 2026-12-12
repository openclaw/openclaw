import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { isSessionRouteId, type RouteId } from "../app-route-paths.ts";
import type { AssistantDockOwner } from "../app/assistant-dock.ts";
import { chatInputOwnerForContext } from "../app/chat-input-owner.ts";
import type { ApplicationContext } from "../app/context.ts";
import { listen } from "../lib/reactive/listener.ts";
import { resolveSessionTitleText } from "../lib/session-display.ts";
import { selectedHomeTarget } from "../lib/sessions/home-session.ts";
import {
  prepareSessionNavigationHandoff,
  runSessionNavigationIntent,
} from "../lib/sessions/navigation-handoff.ts";
import { findUiSessionRow, sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import { normalizeAgentId, resolveUiConversationIdentity } from "../lib/sessions/session-key.ts";
import type { SolidBridgeElement } from "../lib/solid-bridge.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import {
  CHAT_ROUTE_READY_EVENT,
  CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT,
} from "../pages/chat/chat-history-events.ts";
import type { ChatPaneElement } from "../pages/chat/chat-pane-elements.ts";
import { createDockLayout } from "./dock-layout.ts";
import { assistantPanelLayout } from "./dock-panel-layout.ts";
import { HOME_PANEL_TOGGLE_EVENT } from "./panel-toggle-contract.ts";
import "../styles/rail-header.css";
import "../styles/assistant-panel.css";

type AssistantDestination =
  | "home"
  | {
      params: Parameters<AssistantDockOwner["openSession"]>[0];
      activation: object;
    };

export type AssistantPanelProps = {
  context?: ApplicationContext;
  homeAvailable: boolean;
  /** First-use setup ran on this page; only an explicit action opens the dock. */
  firstUse: boolean;
  pageSessionKey: string;
  getPrimaryChatPane?: (sessionKey: string) => ChatPaneElement | undefined;
  pageAgentId: string;
  pageRouteId: RouteId;
  pageRouteFailed: boolean;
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
  let sources: { context: ApplicationContext | undefined } | undefined;
  // Navigation and plugin actions read their own writes before Solid commits.
  let homeStarted = false;
  let destination: AssistantDestination = "home";
  let pendingPrimaryPane: { pane: ChatPaneElement } | null = null;
  let publishedSessionKey: string | null = null;
  let publishedHomeOpen = false;
  // Explicit opens and closes release the first-use hold; the saved choice returns on the next page.
  let firstUseHold: "none" | "held" | "released" = "none";
  const sidebarDefaults = { width: 400, minWidth: 360, maxWidth: 480, persist: persistTarget };
  const homeSidebar = { ...sidebarDefaults };
  let targetScope = "";
  let refreshing = false;
  let homeDefaults: {
    agentsList?: ApplicationContext["agents"]["state"]["agentsList"];
    hello?: ApplicationContext["gateway"]["snapshot"]["hello"];
  } = {};
  let publish: (() => void) | undefined;
  const notify = () => publish?.();
  const getContext = () => props.context ?? application;
  const dockLayout = createDockLayout({
    layout: assistantPanelLayout,
    reservationPrefix: "assistant",
    rightSidebar: () => (typeof destination === "string" ? homeSidebar : undefined),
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
        } catch {
          // Missing or invalid saved presentation preferences use the default destination.
        }
        destination = "home";
        if (saved?.destination === "custodian") {
          dockLayout.setOpen(false);
        }
        const restoreWidth = (width: unknown) =>
          typeof width === "number" && Number.isFinite(width)
            ? Math.min(sidebarDefaults.maxWidth, Math.max(sidebarDefaults.minWidth, width))
            : sidebarDefaults.width;
        homeSidebar.width = restoreWidth(saved?.homeWidth);
      }
      const context = getContext();
      if (sources?.context !== context) {
        pendingPrimaryPane = null;
      }
      if (context?.gateway.snapshot.phase === "connected") {
        // Roster/hello disappear during reconnect; keep the captured Home identity with its outbox.
        homeDefaults = {
          agentsList: context.agents.state.agentsList ?? homeDefaults.agentsList,
          hello: context.gateway.snapshot.hello,
        };
      }
      if (props.firstUse && firstUseHold === "none") {
        firstUseHold = "held";
      }
      dockLayout.setSuppressed(restoreSuppressed());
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
    if (sources && sources.context === context) {
      return;
    }
    sourceStops.forEach((stop) => stop?.());
    sources = { context };
    // Source receipts synchronously retire target scopes and reconcile dock reservations.
    sourceStops = [
      context?.assistantDock?.attach(owner),
      context?.sessions?.subscribe(() => {
        if (isHomeOpen()) {
          notify();
        }
      }),
      ...[context?.agentSelection, context?.agents, context?.theme, context?.gateway].map(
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
      // Restore geometry before route suppression; remounts retain explicit dock intent.
      const open = dockLayout.open;
      dockLayout.connect();
      if (initialized) {
        dockLayout.setOpen(open, false);
      }
      initialized = mounted = true;
      stops = [
        listen(document, CHAT_ROUTE_READY_EVENT, refresh),
        listen(document, CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT, refresh),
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
    // A context-only remount retains activation-owned targets and input custody.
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
    const pane = props.getPrimaryChatPane?.(props.pageSessionKey);
    if (!pane?.transcriptReady || pendingPrimaryPane?.pane === pane) {
      return;
    }
    const pending = { pane };
    pendingPrimaryPane = pending;
    const currentContext = getContext();
    // The loading edge precedes the pane's render invalidation. Wait for that
    // commit before a restored Home starts its competing transcript request.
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
          props.getPrimaryChatPane?.(props.pageSessionKey) === pane &&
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
    // Plugin targets belong to their activation, never to browser persistence.
    if (typeof destination !== "string") {
      return;
    }
    try {
      getSafeLocalStorage()?.setItem(
        targetStorageKey(),
        JSON.stringify({
          destination,
          homeWidth: homeSidebar.width,
        }),
      );
    } catch {
      // Storage can be unavailable; the current panel selection still takes effect.
    }
  }

  function homeTarget() {
    return selectedHomeTarget(getContext(), homeDefaults);
  }

  function availableFor(target: AssistantDestination): boolean {
    // The chat pane owns access errors and read-only composition. Always show
    // explicitly requested sessions so a denied read has its normal visible outcome.
    return typeof target !== "string" || props.homeAvailable;
  }

  function available(): boolean {
    return availableFor(destination);
  }

  function suppressed(): boolean {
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
    return suppressed() || firstUseHold === "held";
  }

  function openSession(
    params: Parameters<AssistantDockOwner["openSession"]>[0],
    activation: object,
  ): void {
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
    setOpen(false);
  }

  function openSessionKey(): string | null {
    return dockLayout.open && !suppressed() && typeof destination !== "string"
      ? destination.params.sessionKey
      : null;
  }

  function isHomeOpen(): boolean {
    return dockLayout.open && available() && !suppressed() && destination === "home";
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
    destination = nextDestination;
    dockLayout.setSuppressed(restoreSuppressed());
    if (available()) {
      // Keep explicit open intent even when the same Home conversation owns the page.
      setOpen(true);
      if (suppressed()) {
        dockLayout.hideWithoutPersisting();
        claimInput("page");
        if (destination === "home") {
          openHomePage();
        } else if (typeof destination !== "string" && destination.params.context) {
          const pane = props.getPrimaryChatPane?.(props.pageSessionKey);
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
      title: resolveSessionTitleText(sessionKey, row),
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

  function openHomePage(): void {
    const context = getContext();
    const target = homePage();
    if (!context || !target) {
      return;
    }
    const { sessionKey, agentId } = target;
    const { pageRouteId, pageSessionKey } = props;
    const { client, hello } = context.gateway.snapshot;
    // Full-page Home is explicit selection, even when its URL already owns an unbound split.
    runSessionNavigationIntent(element, {
      face: "chat",
      sessionKey,
      agentId,
      commit: () => {
        if (
          getContext() !== context ||
          props.pageRouteId !== pageRouteId ||
          props.pageSessionKey !== pageSessionKey ||
          context.gateway.snapshot.client !== client ||
          context.gateway.snapshot.hello !== hello ||
          homeTarget().sessionKey !== sessionKey ||
          homeTarget().agentId !== agentId
        ) {
          return false;
        }
        prepareSessionNavigationHandoff(context.gateway, target.options.pathname, sessionKey);
        context.navigate("chat", target.options);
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
      // Closing discards the activation-owned target without reopening a dock; the
      // operator's built-in Home/Ask choice and its persisted value stay untouched.
      destination = "home";
    }
    publishDockState();
    refresh();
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
    const requestedDestination = "home";
    if (!availableFor(requestedDestination)) {
      return;
    }
    const detail = asNullableRecord(event instanceof CustomEvent ? event.detail : null);
    if (detail?.open === false) {
      // A held dock is already closed; an automatic close keeps the saved choice.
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
    shouldLoadContent: () => dockLayout.open && (destination !== "home" || homeStarted),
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
    homePage,
    openHomePage,
    setOpen,
    toggle,
    handleToggleRequest,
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
