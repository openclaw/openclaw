import "../styles/sidebar-attention-floating.css";
import { getObserver } from "@solidjs/signals";
import type { JSX } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createProjection,
  lazy,
  Loading,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import { sidebarViewForPage } from "../app-navigation.ts";
import { pluginTabKey, pluginTabRefFromSearch } from "../app-route-paths.ts";
import { selectShellRouteState } from "../app/app-host-route-state.ts";
import { projectApplicationConfig } from "../lib/reactive/application.ts";
import { useApplication, useOptionalApplication } from "../lib/reactive/context.ts";
import { i18nRevision } from "../lib/reactive/i18n.ts";
import { listen } from "../lib/reactive/listener.ts";
import { createParkedProjection } from "../lib/reactive/parked-projection.ts";
import { projectOwner, projectSource } from "../lib/reactive/projection.ts";
import { createTimeout } from "../lib/reactive/timers.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../lib/solid-bridge.ts";
import { PluginSurface } from "../plugins/control-ui-view.solid.tsx";
import { navigationSectionForPage, pluginPageKeyForRoute } from "../plugins/navigation-sections.ts";
import { appSidebarProperties, type AppSidebarProps } from "./app-sidebar-base.ts";
import { AppSidebarOwner } from "./app-sidebar-owner.tsx";
import { createSessionPullRequestIndicators } from "./app-sidebar-session-pr-indicators.ts";
import {
  loadStoredHiddenSessionCatalogIds,
  SIDEBAR_HIDDEN_SESSION_CATALOGS_CHANGED_EVENT,
} from "./app-sidebar-session-types.ts";
import { createSessionAttention } from "./session-attention.ts";
import { createSessionOwnerFilterQuery } from "./session-owner-filter.ts";
import { createSidebarScroll } from "./sidebar-context-controller.ts";
import { equalSidebarContext, selectSidebarContext } from "./sidebar-context-state.ts";
import { createSidebarPeople } from "./sidebar-people.ts";

const OpenClawIdNotifications = lazy(() => import("./openclaw-id/notifications.tsx"), {
  export: "OpenClawIdNotifications",
});

export { AppSidebarOwner } from "./app-sidebar-owner.tsx";

const sidebarOwners = new WeakMap<HTMLElement, AppSidebarOwner>();
// Testing a projection's own keys would subscribe every reader to property presence.
const sidebarPreferenceKeys = new Set<PropertyKey>([
  "sidebarAgentsMode",
  "sessionsGrouping",
  "sessionsShowPreview",
  "sidebarLiveActivity",
  "sessionInvolvingMeFilterActive",
  "sessionOwnerFilterId",
]);

export function getAppSidebarOwner(host: HTMLElement): AppSidebarOwner | undefined {
  return sidebarOwners.get(host);
}

export function dismissSidebarTransientMenus(host: HTMLElement): boolean {
  return sidebarOwners.get(host)?.dismissTransientMenus() ?? false;
}

export function promoteSidebarCreatedSession(host: HTMLElement, sessionKey: string): void {
  sidebarOwners.get(host)?.promoteCreatedSession(sessionKey);
}

function disconnectSidebarOwner(host: HTMLElement): void {
  if (host.isConnected) {
    return;
  }
  const owner = sidebarOwners.get(host);
  if (owner) {
    sidebarOwners.delete(host);
    owner.detach();
    owner.disposeMenus();
  }
}

function AppSidebarContent(
  props: AppSidebarProps,
  host: HTMLElement & AppSidebarProps,
): JSX.Element {
  host.style.display = "contents";
  const context = useApplication();
  const owner = sidebarOwners.get(host) ?? new AppSidebarOwner(context, host);
  sidebarOwners.set(host, owner);
  owner.bindContext(context);
  let previousSelection = "";
  const synchronizePage = () => {
    const state = context.router.getState();
    const destination = state.pendingMatches[0] ?? state.matches[0];
    const presented = selectShellRouteState(state);
    const route = presented.routeId;
    if (!route) {
      return;
    }
    const pluginRef =
      route === "plugin"
        ? pluginTabRefFromSearch(
            presented.location?.search ?? "",
            presented.location?.pathname,
            context.basePath,
          )
        : undefined;
    const pluginKey = pluginPageKeyForRoute(
      route,
      pluginRef && pluginTabKey(pluginRef),
      context.gateway.snapshot.hello?.controlUiTabs ?? [],
    );
    const section = Boolean(
      navigationSectionForPage(context.plugins.registrations("navigation"), pluginKey),
    );
    const navigationInFlight =
      destination?.cause === "navigation" &&
      (destination.isFetching !== false || destination.preload);
    const view = sidebarViewForPage(route, section);
    const alongside = props.sidebarAlongsidePage;
    const hidePortals = !alongside && owner.navigationView === "portals";
    const selection = `${destination?.id}\n${state.pendingMatches.length > 0}\n${navigationInFlight}\n${route}\n${pluginKey}\n${section}\n${view === "portals" && alongside}`;
    if (selection === previousSelection && !hidePortals) {
      return;
    }
    previousSelection = selection;
    const nextView =
      (view === "portals" && !alongside ? undefined : view) ??
      (hidePortals ? "sessions" : undefined);
    if (nextView && owner.navigationView !== nextView) {
      owner.navigationView = nextView;
      owner.invalidate();
    }
  };
  onSettled(() => {
    // Observe each logical transition even when a cold destination keeps the current page.
    // Navigation settlement repairs preview restoration; background revalidation keeps manual views.
    synchronizePage();
    const stops = [
      context.router.subscribe(synchronizePage),
      context.plugins.subscribe(synchronizePage),
      context.gateway.subscribe(synchronizePage),
    ];
    return () => stops.forEach((stop) => stop());
  });
  owner.attention = createSessionAttention(
    context,
    owner.attentionQuestions,
    host,
    () => props.navigationVisible,
  );
  const scroll = (owner.scroll = createSidebarScroll(owner));
  const contextual = createMemo(() => {
    const router = props.router;
    return router
      ? projectSource(router, {
          read: (current) => selectSidebarContext(current.getState()),
          subscribe: (current, notify) =>
            current.subscribeSelector(selectSidebarContext, notify, equalSidebarContext),
          equality: equalSidebarContext,
        })
      : undefined;
  });
  const projection = projectSource(owner, {
    read: (current) => current,
    subscribe: (current, notify) => {
      const refresh = () => {
        const accepted = context.chatSubmissions.readAcceptedCreate();
        const selected = context.gateway.snapshot.sessionKey;
        if (
          accepted &&
          ((selected && !areUiSessionKeysEquivalent(selected, accepted.creation.sessionKey)) ||
            current.sessionData.sessionsResult?.sessions.some((row) =>
              areUiSessionKeysEquivalent(row.key, accepted.creation.sessionKey),
            ))
        ) {
          context.chatSubmissions.retireAcceptedCreate();
        }
        notify();
      };
      const stops = [
        current.subscribe(refresh),
        context.chatSubmissions.subscribeCreate(refresh),
        context.gateway.subscribe(refresh),
        context.theme.subscribe(notify),
        context.config.subscribe(notify),
        context.agentIdentity.subscribe(current.sessionData.requestSessionDataUpdate),
        context.plugins.subscribe(current.sessionData.requestSessionDataUpdate),
        listen(window, SIDEBAR_HIDDEN_SESSION_CATALOGS_CHANGED_EVENT, () => {
          current.hiddenSessionCatalogIds = loadStoredHiddenSessionCatalogIds();
          current.invalidate();
        }),
        listen(window, "openclaw:native-gateways-changed", () => {
          if (current.isConnected) {
            current.sidebarMenus.closeSessionMenu();
            notify();
          }
        }),
        current.catalogRendererImport.dispose,
      ];
      return () => stops.forEach((stop) => stop());
    },
    equality: "revision",
  });
  const snapshot = owner.snapshot;
  const snapshotProjection = projectOwner(snapshot, (current) => current.read());
  const snapshotPending = createMemo(() => snapshotProjection.read().pending);
  const snapshotModel = createMemo(() => snapshotProjection.read().model);
  const people = (owner.peopleView = createSidebarPeople(
    owner,
    owner.people,
    () => {
      Object.values(props);
      return projection.read();
    },
    context,
  ));
  const prepared = createMemo(
    () => {
      projection.revision();
      snapshotPending();
      snapshotModel();
      Object.values(props);
      contextual()?.read();
      // Arm presence deadlines before preparation can project a row.
      people.capture();
      // Synchronous owners release boot snapshots and restore query state before row consumers read.
      snapshot.synchronize();
      owner.prepareRender();
      owner.sessionData.synchronize();
      owner.pinnedSessions.synchronize();
      return owner;
    },
    { equals: false },
  );
  createSessionOwnerFilterQuery(owner.sessionOwnerFilter, prepared);
  const narrationEnabled = createMemo(() => {
    // Preparation reads narration while synchronizing the session projection.
    projection.revision();
    snapshotModel();
    Object.values(props);
    contextual()?.read();
    const input = owner.narrationSyncInput();
    return input.enabled && input.connected && input.rows.some((row) => row.hasActiveRun);
  });
  const narration = createMemo(() => {
    if (!narrationEnabled()) {
      return null;
    }
    const loaded = createMemo(owner.narrationLoader.load, { loadingValue: null });
    return loaded;
  });
  const narrationProjection = createMemo(() => {
    const source = narration()?.();
    return source ? projectOwner(source, (current) => current.read()) : null;
  });
  const narrationState = createParkedProjection(
    () => narrationProjection()?.read(),
    () => {
      projection.revision();
      // Preserve live narration for reactivation without preparing hidden previews.
      return props.navigationVisible && owner.sessionsShowPreview;
    },
  );
  onSettled(() => context.gateway.subscribeEvents(owner.narrationLoader.handleEvent));
  const applicationConfig = projectApplicationConfig(context.config);
  const presentationRevision = createParkedProjection(
    () => {
      Object.values(props);
      snapshotPending();
      snapshotModel();
      // Router context can reveal parked rows without an owner publication.
      contextual()?.read();
      narrationState();
      owner.attention.resolve();
      return projection.revision();
    },
    () => props.navigationVisible,
    // Connection and selection prepare a hidden view; cosmetic shell writes keep it parked.
    () => [
      props.connected,
      props.router,
      props.activeRouteId,
      props.sessionKey,
      props.navigationView,
      props.sidebarAgentsMode,
    ],
  );
  const observed = new WeakMap<object, object>();
  // Stable primitive preferences need one comparison, not one rerun per visible row.
  const preferences = createProjection(() => {
    presentationRevision();
    return {
      sidebarAgentsMode: owner.sidebarAgentsMode,
      sessionsGrouping: owner.sessionsGrouping,
      sessionsShowPreview: owner.sessionsShowPreview,
      sidebarLiveActivity: owner.sidebarLiveActivity,
      sessionInvolvingMeFilterActive: owner.sessionInvolvingMeFilterActive,
      sessionOwnerFilterId: owner.sessionOwnerFilterId,
    };
  });
  const mutationInputs = createMemo(
    () => {
      presentationRevision();
      const gateway = context.gateway.snapshot;
      return [
        owner.connected,
        Boolean(owner.sidebarSnapshot),
        gateway.phase,
        gateway.client,
        gateway.client?.offlineRecoveryRetired,
        JSON.stringify([gateway.hello?.auth, gateway.hello?.features?.methods]),
      ];
    },
    { equals: (previous, next) => previous.every((value, index) => value === next[index]) },
  );
  const readSessionMutationAccess: AppSidebarOwner["readSessionMutationAccess"] = (request) => {
    if (getObserver()) {
      mutationInputs();
      i18nRevision();
    }
    // Only presentation dependencies are narrowed; actions still read the synchronous owner.
    return owner.readSessionMutationAccess(request);
  };
  const observe = <T extends object>(target: T): T => {
    const proxy = new Proxy(target, {
      get(current, key, receiver) {
        if (current === owner && key === "readSessionMutationAccess") {
          return readSessionMutationAccess;
        }
        if (getObserver()) {
          if (current === owner && sidebarPreferenceKeys.has(key)) {
            return Reflect.get(preferences, key);
          }
          presentationRevision();
        }
        const value = Reflect.get(current, key, receiver);
        return value && typeof value === "object" ? (observed.get(value) ?? value) : value;
      },
    });
    observed.set(target, proxy);
    return proxy;
  };
  const hostView = observe(owner);
  createEffect(
    () => hostView.selectedSessionKeys.size > 0,
    (selected) => {
      if (!selected) {
        return undefined;
      }
      const dismissOutside = (event: MouseEvent) => {
        const path = event.composedPath();
        if (
          path.some(
            (node) => node instanceof Element && node.matches(':popover-open, [role="menu"]'),
          )
        ) {
          return;
        }
        const modifiedClick = event.type === "click" && (event.altKey || event.shiftKey);
        if (
          path.includes(host) &&
          path.some(
            (node) =>
              node instanceof HTMLElement &&
              ((node.classList.contains("sidebar-recent-session") &&
                owner.selectedSessionKeys.has(node.dataset.sessionKey ?? "")) ||
                (modifiedClick &&
                  node.matches(
                    ".sidebar-recent-session:not(.sidebar-recent-session--child) > a.sidebar-recent-session__link",
                  ))),
          )
        ) {
          return;
        }
        owner.clearSessionSelection();
      };
      const listeners = new AbortController();
      const options = { capture: true, signal: listeners.signal };
      host.ownerDocument.addEventListener("click", dismissOutside, options);
      host.ownerDocument.addEventListener("contextmenu", dismissOutside, options);
      host.ownerDocument.addEventListener(
        "keydown",
        (event) => {
          if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
            owner.clearSessionSelection();
          }
        },
        { signal: listeners.signal },
      );
      return () => listeners.abort();
    },
  );
  onCleanup(
    owner.sidebarMenus.bindCatalogMenuView(owner.sidebarMenus.catalogMenu.createView(hostView)),
  );
  [owner.sessionData, owner.sessionOrganizer, owner.people].forEach(observe);
  owner.sessionPullRequests = createSessionPullRequestIndicators({
    getConnected: () => prepared().isConnected && props.connected,
    getPresented: () => props.navigationVisible && !prepared().sidebarSnapshot,
    getRows: () => prepared().readSessionPullRequestRows(),
    getSelectedAgentId: () => prepared().selectedAgentIdForSessions(),
    getGateway: () => prepared().sessionDataContext?.gateway,
    getSessions: () => prepared().sessionDataContext?.sessions,
  });
  const SessionBody = () => hostView.renderSessionsBody();
  const Sessions = () => (
    <PluginSurface
      surface="session-list"
      props={{
        sessionKey: hostView.sessionKey,
        agentId: hostView.getSessionNavigationState().selectedAgentId,
        sessions: hostView.sessionDataContext?.sessions.state.result?.sessions ?? [],
      }}
      presented={hostView.navigationVisible}
      renderDefault={() => <SessionBody />}
    />
  );
  const content = hostView.renderSidebar(Sessions, scroll, {
    pending: snapshotPending,
    saved: () => {
      // Preparation can clear a receipt without publishing another model.
      prepared();
      return snapshotProjection.read().saved;
    },
  });
  const subtitleRefresh = createTimeout(() => {
    owner.sessionProjection.invalidate();
    owner.invalidate();
  });
  createEffect(
    () => {
      prepared();
      narration()?.();
      narrationState();
      scroll.capture();
      return props.sidebarAlongsidePage;
    },
    (alongside, previous) => {
      owner.sessionData.refreshPresentation();
      owner.commitRender();
      owner.narrationLoader.sync();
      snapshot.capture();
      people.syncRendered();
      scroll.restore();
      if (alongside !== previous) {
        synchronizePage();
      }
      // The projection owns the display deadline; this mounted view owns its timer.
      const deadline = owner.sessionProjection.subtitleDeadline;
      if (owner.isConnected && Number.isFinite(deadline)) {
        subtitleRefresh.schedule(Math.max(0, deadline - Date.now()));
        return subtitleRefresh.cancel;
      }
      return undefined;
    },
  );
  onSettled(() => {
    if (host.isConnected && !owner.isConnected) {
      owner.attach();
    } else {
      owner.sessionData.connect();
    }
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => host.classList.add("sidebar-r"));
    });
    return () => {
      cancelAnimationFrame(frame);
      owner.sessionData.disconnect(owner.isConnected);
      disconnectSidebarOwner(host);
    };
  });
  return (
    <>
      {content}
      <Show when={applicationConfig.read().openclawIdEnabled}>
        <Loading>
          <OpenClawIdNotifications />
        </Loading>
      </Show>
    </>
  );
}

export type AppSidebarMethods = {
  activeNavigationViewElement(): HTMLElement | undefined;
  dismissTransientMenus(): boolean;
  expandedAgentId(): string;
  findSidebarHovercardRowByKey(
    sessionKey: string,
  ): ReturnType<AppSidebarOwner["findSidebarHovercardRowByKey"]> | undefined;
  promoteCreatedSession(sessionKey: string): void;
  snapshotCaptureStatus(): string | undefined;
};
export type AppSidebarElement = SolidBridgeElement<AppSidebarProps, AppSidebarMethods>;

export const AppSidebar = defineSolidBridge<AppSidebarProps, AppSidebarMethods>(
  "openclaw-app-sidebar",
  (props, host) => (useOptionalApplication() ? AppSidebarContent(props, host) : props.children),
  {
    properties: appSidebarProperties,
    connected: (host) => sidebarOwners.get(host)?.attach(),
    disconnected: (host) => {
      dismissSidebarTransientMenus(host);
      // Match the bridge's retained view when native layout reparents its host.
      queueMicrotask(() => {
        if (!host.isConnected) {
          sidebarOwners.get(host)?.detach();
        }
      });
    },
    methods: {
      snapshotCaptureStatus: (host) => sidebarOwners.get(host)?.snapshot.read().captureStatus,
      activeNavigationViewElement: (host) => sidebarOwners.get(host)?.activeNavigationViewElement(),
      dismissTransientMenus: dismissSidebarTransientMenus,
      expandedAgentId: (host) => sidebarOwners.get(host)?.expandedAgentId() ?? "",
      findSidebarHovercardRowByKey: (host, key) =>
        sidebarOwners.get(host)?.findSidebarHovercardRowByKey(key),
      promoteCreatedSession: promoteSidebarCreatedSession,
    },
  },
);
