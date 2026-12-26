import "../styles/sidebar-attention-floating.css";
import { getObserver } from "@solidjs/signals";
import type { JSX } from "@solidjs/web";
import {
  createDeferred,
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
import { selectRenderedRouteMatch } from "../app/router-outlet-presentation.ts";
import { ignoreOptionalImportFailure, retryControlUiImport } from "../app/stale-chunk-reload.ts";
import { projectApplicationConfig } from "../lib/reactive/application.ts";
import { useApplication, useOptionalApplication } from "../lib/reactive/context.ts";
import { i18nRevision } from "../lib/reactive/i18n.ts";
import { listen } from "../lib/reactive/listener.ts";
import { createParkedProjection } from "../lib/reactive/parked-projection.ts";
import { projectOwner, projectSource } from "../lib/reactive/projection.ts";
import { createTimeout } from "../lib/reactive/timers.ts";
import { existingPullRequests, observePullRequests } from "../lib/session-pull-request-source.ts";
import {
  areUiSessionKeysEquivalent,
  resolveUiSessionNavigationParentKey,
  scopedSessionArtifactKey,
} from "../lib/sessions/session-key.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../lib/solid-bridge.ts";
import { PluginSurface } from "../plugins/control-ui-view.solid.tsx";
import { navigationSectionForPage, pluginPageKeyForRoute } from "../plugins/navigation-sections.ts";
import { appSidebarProperties, type AppSidebarProps } from "./app-sidebar-base.ts";
import { AppSidebarOwner } from "./app-sidebar-owner.tsx";
import {
  NO_SIDEBAR_ROUTE_SELECTION,
  type SidebarRouteRowFlags,
} from "./app-sidebar-route-selection.ts";
import { sameSidebarZone } from "./app-sidebar-session-navigation-logic.ts";
import {
  loadStoredHiddenSessionCatalogIds,
  sidebarPullRequestAccess,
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

function promoteSidebarCreatedSession(host: HTMLElement, sessionKey: string): void {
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
    const pending = state.pendingMatches[0];
    const awaitingDestination =
      pending !== undefined && selectRenderedRouteMatch(state.matches[0], pending) !== pending;
    if (awaitingDestination && !hidePortals) {
      return;
    }
    const nextView =
      (view === "portals" && !alongside ? undefined : view) ??
      (hidePortals ? "sessions" : undefined);
    if (nextView && owner.navigationView !== nextView) {
      owner.navigationView = nextView;
      owner.invalidate();
    }
  };
  onSettled(() => {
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
    () => owner.sessionData.sidebarContinuation?.synchronize(true),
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
      const dismissOutside = (event: MouseEvent) => {
        if (!current.selectedSessionKeys.size) {
          return;
        }
        const path = event.composedPath();
        if (
          path.some(
            (node) =>
              node instanceof Element &&
              node.matches(':popover-open, [role="menu"], .confirm-dialog'),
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
                current.selectedSessionKeys.has(node.dataset.sessionKey ?? "")) ||
                (modifiedClick &&
                  node.matches(
                    ".sidebar-recent-session:not(.sidebar-recent-session--child) > a.sidebar-recent-session__link",
                  ))),
          )
        ) {
          return;
        }
        current.clearSessionSelection();
      };
      const stops = [
        current.subscribe(refresh),
        listen(host.ownerDocument, "click", dismissOutside, true),
        listen(host.ownerDocument, "contextmenu", dismissOutside, true),
        listen(host.ownerDocument, "keydown", (event) => {
          if (
            event.key === "Escape" &&
            !event.defaultPrevented &&
            !event.isComposing &&
            current.selectedSessionKeys.size
          ) {
            current.clearSessionSelection();
          }
        }),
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
      people.capture();
      snapshot.synchronize();
      owner.prepareRender();
      owner.sessionData.synchronize();
      owner.pinnedSessions.synchronize();
      return owner;
    },
    { equals: false },
  );
  // Route flags per row key, outside the row projection: a switch writes two keys, so only
  // the rows leaving and entering the route update.
  let appliedRoute = NO_SIDEBAR_ROUTE_SELECTION;
  owner.routeFlags = createProjection<Record<string, SidebarRouteRowFlags>>((draft) => {
    const selection = prepared().sidebarRouteSelection();
    if (selection === appliedRoute) {
      return;
    }
    for (const key of appliedRoute.rows.keys()) {
      if (!selection.rows.has(key)) {
        delete draft[key];
      }
    }
    for (const [key, flags] of selection.rows) {
      const current = draft[key];
      if (current?.active !== flags.active || current?.highlighted !== flags.highlighted) {
        draft[key] = flags;
      }
    }
    appliedRoute = selection;
  }, {});
  createSessionOwnerFilterQuery(owner.sessionOwnerFilter, prepared);
  const narrationEnabled = createMemo(() => {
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
    () => {
      const activity = narrationProjection()?.read();
      owner.sessionProjection.refreshSubtitles(activity);
      return activity;
    },
    () => {
      projection.revision();
      return props.navigationVisible && owner.sessionsShowPreview;
    },
  );
  onSettled(() => context.gateway.subscribeEvents(owner.narrationLoader.handleEvent));
  const applicationConfig = projectApplicationConfig(context.config);
  const presentationShell = () => [
    props.connected,
    props.router,
    props.activeRouteId,
    props.sessionKey,
    props.navigationView,
    props.sidebarAgentsMode,
  ];
  const presentationRevision = createParkedProjection(
    () => {
      Object.values(props);
      snapshotPending();
      snapshotModel();
      contextual()?.read();
      owner.attention.resolve();
      return projection.revision();
    },
    () => props.navigationVisible,
    () => presentationShell(),
  );
  // One zone per publication for the rail, page menus and pinned section, parked with the
  // presentation while navigation is hidden. Switching between listed rows rebuilds it once,
  // finds it unchanged and republishes nothing.
  const parkedZone = createParkedProjection(
    () => prepared().reconciledSidebarZone(),
    () => props.navigationVisible,
    () => presentationShell(),
  );
  owner.sidebarZone = createMemo(parkedZone, { equals: sameSidebarZone });
  const observed = new WeakMap<object, object>();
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
    return owner.readSessionMutationAccess(request);
  };
  const observe = <T extends object>(target: T): T => {
    const proxy = new Proxy(target, {
      get(current, key, receiver) {
        if (current === owner && key === "readSessionMutationAccess") {
          return readSessionMutationAccess;
        }
        // Route flags are a keyed projection: each row tracks its own key, not the revision.
        if (current === owner && key === "routeFlags") {
          return owner.routeFlags;
        }
        if (getObserver()) {
          if (current === owner && sidebarPreferenceKeys.has(key)) {
            return Reflect.get(preferences, key);
          }
          if (current === owner && key === "narration") {
            narrationState();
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
  onCleanup(
    owner.sidebarMenus.bindCatalogMenuView(owner.sidebarMenus.catalogMenu.createView(hostView)),
  );
  [owner.sessionData, owner.sessionOrganizer, owner.people].forEach(observe);
  const receipts = projectSource(context.gateway, {
    read: existingPullRequests,
    subscribe: observePullRequests,
    equality: "revision",
  });
  const selectedReceipt = createMemo(() => {
    if (!props.navigationVisible || props.activeRouteId !== "chat" || !props.sessionKey) {
      return undefined;
    }
    const key = scopedSessionArtifactKey(props.sessionKey, prepared().selectedAgentIdForSessions());
    return receipts.read()?.get(key)?.taskPullRequests?.length ? key : undefined;
  });
  const watchableRows = createMemo(() => {
    const sidebar = prepared();
    const rows = sidebar.readSessionPullRequestRows();
    const parents = new Set<string>();
    if (props.navigationVisible) {
      for (const row of sidebar.selectedAgentSessionResult()?.sessions ?? []) {
        const parent = resolveUiSessionNavigationParentKey(row);
        if (parent) {
          parents.add(parent);
        }
        if (row.childSessions?.length) {
          parents.add(row.key);
        }
      }
    }
    const selected = selectedReceipt();
    return rows.filter(
      (row) =>
        row.pullRequest ||
        row.worktreeId ||
        row.workspaceKind ||
        row.childLoadParentKeys?.length ||
        parents.has(row.key) ||
        (selected && areUiSessionKeysEquivalent(row.key, selected)),
    );
  });
  const needsIndicators = createMemo(
    () => props.connected && prepared().isConnected && watchableRows().length > 0,
  );
  const indicators = createDeferred(
    () =>
      needsIndicators()
        ? retryControlUiImport(() => import("./app-sidebar-session-pr-indicators.ts")).catch(
            (error: unknown) => {
              ignoreOptionalImportFailure(error);
              return null;
            },
          )
        : null,
    { loadingValue: null },
  );
  const live = createMemo(() =>
    indicators()?.createSessionPullRequestIndicators({
      getConnected: () => prepared().isConnected && props.connected,
      getPresented: () => props.navigationVisible && !prepared().sidebarSnapshot,
      getRows: watchableRows,
      getSelectedAgentId: () => prepared().selectedAgentIdForSessions(),
      getGateway: () => prepared().sessionDataContext?.gateway,
      getSessions: () => prepared().sessionDataContext?.sessions,
    }),
  );
  owner.sessionPullRequests = {
    count: (key) => live()?.count(key),
    summary(key, worktree, initial) {
      const current = live();
      if (current) {
        return current.summary(key, worktree, initial);
      }
      return !initial ||
        !worktree ||
        sidebarPullRequestAccess(prepared().sessionDataContext?.gateway) === "broad"
        ? initial
        : undefined;
    },
  };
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
  const content = hostView.renderSidebar(
    Sessions,
    scroll,
    {
      pending: snapshotPending,
      saved: () => {
        prepared();
        return snapshotProjection.read().saved;
      },
    },
    <Show when={applicationConfig.read().openclawIdEnabled}>
      <Loading>
        <OpenClawIdNotifications />
      </Loading>
    </Show>,
  );
  const subtitleRefresh = createTimeout(() => {
    const source = narration()?.();
    if (source) {
      source.refresh();
    } else {
      owner.invalidate();
    }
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
      const deadline = owner.sessionProjection.subtitleDeadline;
      if (owner.isConnected && owner.navigationVisible && Number.isFinite(deadline)) {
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
  return content;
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
