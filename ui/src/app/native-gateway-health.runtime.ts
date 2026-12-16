import type { GatewaySessionRow } from "../api/types.ts";
import type { SidebarSessionNavigationState } from "../components/app-sidebar-session-navigation-logic.ts";
import type {
  SidebarPinZone,
  SidebarRecentSession,
} from "../components/app-sidebar-session-types.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { SessionListScope } from "../lib/sessions/session-types.ts";
import type { ApplicationContext } from "./context-types.ts";
import type { NativeGateway } from "./native-gateways.runtime.ts";

const BADGE_OWNER_CHANGED_EVENT = "openclaw:native-unread-badge-changed";

type NativeGatewaysWindow = Window & {
  __OPENCLAW_NATIVE_UNREAD_BADGE__?: boolean;
  __OPENCLAW_NATIVE_GATEWAY_HEALTH__?: {
    gatewayUrl: string;
    health: NativeGateway["health"];
    unreadSessions?: number;
  };
};

type UnreadRow = {
  key: string;
  unread?: boolean;
  children: readonly UnreadRow[];
};

type HomeSessionHost<Row> = {
  expandedAgentId(): string;
  mainSessionRow(agentId: string): Row | null;
  projectHomeSession(row: Row, agentId: string): UnreadRow & { metadataVisible: boolean };
};

export interface UnreadSessionsSource extends HomeSessionHost<GatewaySessionRow> {
  readonly isConnected: boolean;
  readonly snapshot: { synchronize(): void };
  readonly sidebarSnapshot: object | null;
  readonly rosterSessionSource: { readonly agentIds: readonly string[] } | null;
  readonly gatewayPinTime?: number;
  readonly sidebarAgentsMode: "chip" | "roster";
  readonly sessionData: {
    synchronize(): void;
    readonly rowListQueries: readonly SessionListScope[];
    setRosterBackground(active: boolean): void;
  };
  schedulePinWake(zone: SidebarPinZone): void;
  getSessionNavigationState(): SidebarSessionNavigationState;
  selectedAgentSessionRows(state: SidebarSessionNavigationState): SidebarRecentSession[];
  catalogSessionRows(): ReadonlyMap<string, SidebarRecentSession>;
  visibleSessionCatalogs(): readonly unknown[];
  readonly catalogRendererImport: { load(): Promise<unknown> };
  reconciledSidebarZone(rows: SidebarRecentSession[]): SidebarPinZone;
  listedPinRows(zone: SidebarPinZone): SidebarRecentSession[];
  scheduleSnoozeWake(pins: readonly SidebarRecentSession[]): void;
}

function countUnreadSessions<Row>(
  host: HomeSessionHost<Row>,
  agentIds: readonly string[] | undefined,
  rows: readonly UnreadRow[],
): number {
  const seen = new Set<string>();
  const unread = new Set<string>();
  // A rail shortcut and a tree can hold the same session; only the tree leads to its children.
  const visited = new Set<UnreadRow>();
  const pending = [...rows];
  for (const row of pending) {
    if (visited.has(row)) {
      continue;
    }
    visited.add(row);
    seen.add(row.key);
    if (row.unread) {
      unread.add(row.key);
    }
    pending.push(...row.children);
  }
  for (const agentId of agentIds ?? [host.expandedAgentId()]) {
    const main = host.mainSessionRow(agentId);
    const home = main && host.projectHomeSession(main, agentId);
    if (home?.metadataVisible && home.unread && !seen.has(home.key)) {
      unread.add(home.key);
    }
  }
  return unread.size;
}

type ReportingContext = Pick<ApplicationContext, "gateway" | "unreadBadge"> & {
  sessions: Pick<
    ApplicationContext["sessions"],
    "archiveVisibility" | "setBackgroundLists" | "subscribeList"
  >;
};

function unreadCandidateRows(
  sidebar: UnreadSessionsSource,
  sessions: ReportingContext["sessions"],
  rows: SidebarRecentSession[],
  zone: SidebarPinZone,
): UnreadRow[] {
  const rail: UnreadRow[] = [];
  const listed: SidebarRecentSession[] = [];
  for (const entry of zone.entries) {
    const row = entry.type === "session" ? zone.sessionRows.get(entry.key) : undefined;
    if (!row || entry.type !== "session") {
      continue;
    }
    if (!entry.rail) {
      listed.push(row);
    } else if (row.archived !== true && !sessions.archiveVisibility(row.key)) {
      // A rail shortcut shows its own session, also while snoozed, and never its children.
      rail.push({ key: row.key, unread: row.unread, children: [] });
    }
  }
  if (sidebar.gatewayPinTime === undefined) {
    sidebar.scheduleSnoozeWake(listed);
  }
  return [
    ...rows,
    // All agents shows no catalog sections.
    ...(sidebar.sidebarAgentsMode === "chip" ? sidebar.catalogSessionRows().values() : []),
    ...sidebar.listedPinRows(zone),
    ...rail,
  ];
}

export function startNativeGatewayHealthReporting(context: ReportingContext): () => void {
  // SAFETY: The native document owns these optional globals; this reporter writes the typed health value.
  const nativeWindow = window as NativeGatewaysWindow;
  const { gateway } = context;
  const ownsBadge = () => nativeWindow["__OPENCLAW_NATIVE_UNREAD_BADGE__"] === true;
  let queued: UnreadSessionsSource | undefined;
  let latest: UnreadSessionsSource | undefined;
  let catalogSource: UnreadSessionsSource | undefined;
  let listKey: string | undefined;
  let agentListKey: string | undefined;
  let stopList: (() => void) | undefined;
  let client = gateway.snapshot.client;
  let user = gateway.snapshot.selfUser?.id;
  const publish = (health: NativeGateway["health"], unreadSessions?: number) => {
    const gatewayUrl = gateway.connection.gatewayUrl;
    const previous = nativeWindow["__OPENCLAW_NATIVE_GATEWAY_HEALTH__"];
    if (
      previous?.gatewayUrl === gatewayUrl &&
      previous.health === health &&
      previous.unreadSessions === unreadSessions
    ) {
      return;
    }
    nativeWindow["__OPENCLAW_NATIVE_GATEWAY_HEALTH__"] = { gatewayUrl, health, unreadSessions };
    window.dispatchEvent(new Event("openclaw:native-gateway-health-changed"));
  };
  const refresh = () => {
    const snapshot = gateway.snapshot;
    const previous = nativeWindow["__OPENCLAW_NATIVE_GATEWAY_HEALTH__"];
    const sameScope =
      client === snapshot.client &&
      user === snapshot.selfUser?.id &&
      previous?.gatewayUrl === gateway.connection.gatewayUrl;
    client = snapshot.client;
    user = snapshot.selfUser?.id;
    publish(
      snapshot.phase === "connected" ? "ok" : snapshot.lastError ? "error" : "unknown",
      snapshot.phase === "connected" && sameScope && ownsBadge()
        ? previous?.unreadSessions
        : undefined,
    );
  };
  const releaseLists = () => {
    stopList?.();
    stopList = undefined;
    agentListKey = undefined;
    listKey = undefined;
    latest?.sessionData.setRosterBackground(false);
    context.sessions.setBackgroundLists([]);
  };
  // The counted lists stay current while their page is closed or the window is covered.
  const retainLists = (sidebar: UnreadSessionsSource) => {
    const queries = sidebar.sessionData.rowListQueries;
    const key = JSON.stringify(queries);
    if (key !== listKey) {
      listKey = key;
      context.sessions.setBackgroundLists(queries);
      const agentList = sidebar.sidebarAgentsMode === "chip" ? queries[0] : undefined;
      const nextAgentListKey = agentList && JSON.stringify(agentList);
      if (nextAgentListKey !== agentListKey) {
        stopList?.();
        agentListKey = nextAgentListKey;
        stopList = agentList && context.sessions.subscribeList(agentList, () => undefined);
      }
    }
    sidebar.sessionData.setRosterBackground(true);
  };
  // Sessions loads the catalog rows when it mounts; the badge needs them on every page.
  const loadCatalogRows = (sidebar: UnreadSessionsSource) => {
    if (
      catalogSource === sidebar ||
      sidebar.sidebarAgentsMode !== "chip" ||
      sidebar.visibleSessionCatalogs().length === 0
    ) {
      return;
    }
    catalogSource = sidebar;
    void sidebar.catalogRendererImport.load().then(
      () => report(sidebar),
      () => {
        catalogSource = undefined;
      },
    );
  };
  const reportQueued = () => {
    const sidebar = queued;
    queued = undefined;
    if (!sidebar?.isConnected || !ownsBadge() || gateway.snapshot.phase !== "connected") {
      return;
    }
    retainLists(sidebar);
    sidebar.snapshot.synchronize();
    if (!sidebar.sidebarSnapshot) {
      loadCatalogRows(sidebar);
      const rows = sidebar.selectedAgentSessionRows(sidebar.getSessionNavigationState());
      const zone = sidebar.reconciledSidebarZone(rows);
      const count = countUnreadSessions(
        sidebar,
        sidebar.rosterSessionSource?.agentIds,
        unreadCandidateRows(sidebar, context.sessions, rows, zone),
      );
      publish("ok", count || undefined);
      sidebar.schedulePinWake(zone);
    }
  };
  const report = (sidebar: UnreadSessionsSource) => {
    latest = sidebar;
    if (!ownsBadge()) {
      return;
    }
    const scheduled = queued !== undefined;
    queued = sidebar;
    if (document.visibilityState === "hidden") {
      queueMicrotask(reportQueued);
    } else if (!scheduled) {
      requestAnimationFrame(reportQueued);
    }
  };
  const synchronizeOwner = () => {
    if (!ownsBadge()) {
      releaseLists();
    }
    refresh();
    if (latest?.isConnected) {
      latest.sessionData.synchronize();
      report(latest);
    }
  };
  const unsubscribe = gateway.subscribe(refresh);
  const stopOwner = listen(window, BADGE_OWNER_CHANGED_EVENT, synchronizeOwner);
  refresh();
  context.unreadBadge = {
    get active() {
      return ownsBadge();
    },
    report,
  };
  return () => {
    context.unreadBadge = undefined;
    queued = undefined;
    releaseLists();
    latest = undefined;
    catalogSource = undefined;
    stopOwner();
    unsubscribe();
    publish("unknown");
  };
}
