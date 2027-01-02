import { isIncognitoSessionKey } from "../../../src/shared/incognito-session-key.js";
import { parseSidebarEntry } from "../app-navigation.ts";
import type { ApplicationContext } from "../app/context.ts";
import { loadSettings } from "../app/settings.ts";
import type { AuthenticatedUser } from "../app/user-profile.ts";
import { presenceViewerLastActivity, profilePresenceViewer } from "../lib/presence-users.ts";
import { navigationDestination } from "../plugins/navigation-sections.ts";
import { sidebarVisibleRowsInOrder } from "./app-sidebar-personal-navigation.ts";
import { readSidebarBrandPresentation, type AppSidebarRenderHost } from "./app-sidebar-render.tsx";
import type { SidebarVisibleSections } from "./app-sidebar-session-projection.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";
import { hasSidebarListFilter } from "./session-data-events.ts";
import { sidebarSessionBadgeFacts } from "./session-row-badge-presentation.ts";
import { resolveSidebarSessionRowSubtitle } from "./session-row-subtitle.ts";
import { isIncognitoInboxEntry, newInboxCount } from "./sidebar-attention-entries.ts";
import { resolveSidebarOnline, sidebarOnlineOrder } from "./sidebar-online-state.ts";
import { groupedSidebarWindowKeys } from "./sidebar-session-window.tsx";
import {
  parseSidebarSnapshot,
  snapshotSections,
  snapshotSessions,
  snapshotIssuesCount,
  type SidebarSnapshotModel,
} from "./sidebar-snapshot-model.ts";

function displayUser(user: AuthenticatedUser | null | undefined) {
  return user
    ? {
        ...user,
        identity: user.identity?.type === "profile" ? user.identity : undefined,
      }
    : null;
}

export function isSidebarSnapshotSettled(host: AppSidebarRenderHost): boolean {
  const context = host.sessionDataContext;
  if (!host.connected || !context) {
    return false;
  }
  const sessions = context.sessions;
  const rootsSettled =
    !sessions.state.loading &&
    (Boolean(host.sessionData.sessionListError ?? sessions.state.error) ||
      (sessions.canonicalListReady &&
        Boolean(sessions.presentation.result) &&
        !sessions.presentation.resultCached));
  if (host.navigationView === "sessions" && !rootsSettled) {
    return false;
  }
  if (
    host.sessionData.sessionLineageVisible &&
    [...host.childSessionParents()].some(
      (key) =>
        host.sessionData.loadingChildSessionKeys.has(key) ||
        (!host.sessionData.loadedChildSessionKeys.has(key) &&
          !host.sessionData.childSessionErrorsByParent.has(key)),
    )
  ) {
    return false;
  }
  if (
    host.navigationView === "online" &&
    host.navigationVisible &&
    !host.navigationCollapsed &&
    resolveSidebarOnline(host).users.some((person) => person.identity?.type === "profile") &&
    host.sessionData.ownerCounts.counts === null &&
    host.sessionData.ownerCounts.error === null
  ) {
    return false;
  }
  if (host.sidebarAgentsMode === "roster") {
    if (host.sessionData.rosterLoadFailed) {
      return true;
    }
    const roster = host.sessionData.rosterSnapshot;
    return Boolean(
      roster &&
      (roster.membershipReady || roster.error !== null) &&
      !roster.loading &&
      roster.involvingMe === host.sidebarSessionOwnerFilter().involvingMe,
    );
  }
  if (hasSidebarListFilter(host)) {
    const query = host.sessionData.sessionListQuery(host.expandedAgentId());
    const selected = context.sessions.listSnapshot(query);
    return !selected.loading && (selected.readSucceeded === true || selected.error !== null);
  }
  return rootsSettled && !host.sessionData.sessionsLoading;
}

export function captureSidebarSnapshotModel(
  host: AppSidebarRenderHost,
  context: ApplicationContext,
  rows: SidebarRecentSession[],
  view: SidebarVisibleSections,
): SidebarSnapshotModel | null {
  if (host.sessionOrganizer.draggingSession) {
    return null;
  }
  const bootRoster = context.sessions.captureBootRoster();
  const agents = context.agents.state.agentsList;
  if (!bootRoster || !agents) {
    return null;
  }
  const ownerId = host.sessionOwnerFilterId;
  const roster = host.sessionData.rosterSnapshot;
  if (
    host.sidebarSnapshot ||
    host.sessionData.sessionListError !== null ||
    context.sessions.state.error !== null ||
    (host.navigationView === "online" && host.sessionData.ownerCounts.error !== null) ||
    (host.sidebarAgentsMode === "roster" && roster?.error !== null) ||
    (context.plugins.registryStatus !== "complete" && !host.sidebarPluginSnapshot)
  ) {
    return null;
  }
  const zone = host.reconciledSidebarZone(rows);
  const rowFloor = host.scroll?.rowFloor() ?? 32;
  const windowKeys = view.grouped
    ? groupedSidebarWindowKeys(
        host,
        sidebarVisibleRowsInOrder(zone, view.grouped.visibleRows, host),
        rowFloor,
      )
    : host.scroll?.windowKeys();
  if (!windowKeys) {
    return null;
  }
  const online = sidebarOnlineOrder(host);
  const plugins = [
    ...Array.from(zone.pluginTabs, ([key, tab]) => ({ ...tab, key })),
    ...host.pluginNavigation().map(navigationDestination),
  ];
  const presentation = (row: SidebarRecentSession) => ({
    childrenDisplayMode: host.sessionProjection.children.capture(row.key),
    snapshotSubtitle: row.snapshot
      ? row.snapshotSubtitle
      : resolveSidebarSessionRowSubtitle(host, row),
    state: sidebarSessionBadgeFacts(host.sessionPullRequests, row),
  });
  const attention = context.sidebarAttention;
  const seen = attention.seen;
  return parseSidebarSnapshot({
    routingDefaults: {
      mainKey: agents.mainKey,
      scope: agents.scope,
    },
    roster: { ...bootRoster, result: { ...bootRoster.result, ts: 0 } },
    mode: host.sidebarAgentsMode,
    grouping: host.effectiveSessionsGrouping(),
    navigationView: host.navigationView,
    pinnedSessions: snapshotSessions(
      zone.sidebarEntries.flatMap((value) => {
        const entry = parseSidebarEntry(value);
        const row = entry?.type === "session" ? zone.sessionRows.get(entry.key) : undefined;
        return row ? [row] : [];
      }),
      presentation,
    ),
    ...(ownerId && {
      ownerScopedPinKeys: zone.entries.flatMap((entry) =>
        entry.type === "session" && !entry.rail && !isIncognitoSessionKey(entry.key)
          ? [entry.key]
          : [],
      ),
    }),
    entries: zone.sidebarEntries.filter((value) => {
      const entry = parseSidebarEntry(value);
      return (
        entry?.type !== "session" ||
        (!isIncognitoSessionKey(entry.key) && !context.sessions.deletionState(entry.key))
      );
    }),
    issuesCount: snapshotIssuesCount(attention.entries),
    ...(seen && {
      issuesNewCount: newInboxCount(
        attention.entries.filter((entry) => !isIncognitoInboxEntry(entry)),
        seen,
      ),
    }),
    ...snapshotSections(
      (view.grouped ?? view).sections,
      host.collapsedSessionSections,
      presentation,
    ),
    cards: roster?.cards ?? [],
    collapsedAgentIds:
      loadSettings(context.gateway.connection.gatewayUrl).sidebarCollapsedAgentIds ?? [],
    plugins,
    onlineUsers: online.users.map((user) => {
      const lastActivityAt = presenceViewerLastActivity(user);
      return {
        ...displayUser(user),
        watchedSessions: [],
        entries: [{ ts: 0, lastActivityAt }],
      };
    }),
    onlineCounts: [...(online.counts ?? [])],
    peopleSortMode: host.people.sortMode,
    peopleStatusFilter: host.people.statusFilter,
    peoplePresenceFilter: host.people.presenceFilter,
    offlineUsers: (host.peopleView?.directory()?.result?.profiles ?? [])
      .filter((profile) => !profile.mergedInto)
      .map(profilePresenceViewer),
    ownerId,
    involvingMe: host.sessionInvolvingMeFilterActive,
    windowKeys: windowKeys.filter((key) => !isIncognitoSessionKey(key)),
    rowFloor,
    footer: displayUser(context.gateway.snapshot.selfUser),
    brand: readSidebarBrandPresentation(host),
  });
}
