import type { ControlUiNavigationItem } from "../../../src/plugin-sdk/control-ui.js";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import type { PresencePayload } from "../app/user-profile.ts";
import type { SessionOwnerOption } from "../lib/session-owner.ts";
import {
  groupSidebarSessionRows,
  projectSessionGroupId,
  splitSidebarProjectRows,
  type SidebarSessionSection,
  type SidebarSessionsGrouping,
} from "../lib/sessions/grouping.ts";
import {
  areUiSessionKeysEquivalent,
  normalizeAgentId,
  normalizeDefaultMainSessionAliasForUi,
} from "../lib/sessions/session-key.ts";
import type { ControlUiRegistration } from "../plugins/control-ui-capability.ts";
import { SidebarChildExpansion } from "./app-sidebar-child-expansion.ts";
import { sidebarPresencePresentation, type SidebarPresenceScope } from "./app-sidebar-presence.ts";
import { sidebarRouteBelow, type SidebarRouteSelection } from "./app-sidebar-route-selection.ts";
import {
  catalogErrorMessages,
  catalogSessionActivity,
  runningSidebarCatalogs,
  type SidebarSessionCatalog,
} from "./app-sidebar-session-catalogs.ts";
import type { SidebarNarration } from "./app-sidebar-session-narration.ts";
import {
  sidebarPinnedSessionRows,
  sidebarSessionPagination,
  isListedInPinnedSection,
  isSidebarRunWorking,
  sidebarChildReadKeys,
  type SidebarPinZone,
  visibleSessionChildren,
  type SidebarEmptyGroupsMode,
  type SidebarRecentSession,
  type SidebarSessionSortMode,
  type SidebarSessionStatusFilter,
} from "./app-sidebar-session-types.ts";
import { sessionAttentionSubtitle } from "./session-attention-presentation.ts";
import { areSessionCatalogsSettled, type SessionDataInputs } from "./session-data-catalog.ts";
import type { SessionDataOwner } from "./session-data.ts";
import { showsSessionActivity } from "./session-leading-indicator.ts";
import { resolveSidebarSessionSubtitle } from "./session-row-subtitle.ts";
import { SidebarProjectionMemo, sameSidebarPresentation } from "./sidebar-projection-cache.ts";
import { summarizeTeamSessionSlots } from "./solid/session-presentation.tsx";

const SIDEBAR_CREATED_ORDER_CAP = 1_000;
const windowKeys = [
  "grouping",
  "sortMode",
  "statusFilter",
  "ownerFilter",
  "ownerFilterId",
] as const;
const SIDEBAR_SUBTITLE_MIN_DISPLAY_MS = 2_000;

type SidebarSubtitleParams = Parameters<typeof resolveSidebarSessionSubtitle>[0];
type SidebarSubtitleValue = ReturnType<typeof resolveSidebarSessionSubtitle>;

type RunningSubtitle = {
  session: SidebarRecentSession;
  value?: SidebarSubtitleValue;
  catalogValue?: SidebarSubtitleValue;
  until: number;
  pending: boolean;
};
type SidebarProjectionInput = {
  rows: SidebarRecentSession[];
  route: SidebarRouteSelection;
  referencedRows?: readonly SidebarRecentSession[];
  sections?: SidebarSessionSection<SidebarRecentSession>[];
  pinnedKeys?: ReadonlySet<string>;
  personalPins?: readonly SidebarRecentSession[];
  runningOnly?: boolean;
  pinTime?: number;
  grouping: SidebarSessionsGrouping;
  nestProjectGroups?: boolean;
  knownGroups: string[] | undefined;
  selfOwnerId?: string | null;
  catalogIds?: readonly string[];
  reserveOtherHeader?: boolean;
  loneOther?: boolean;
  sectionOrder?: readonly string[];
  collapsedSections: ReadonlySet<string>;
  emptyGroupsMode: SidebarEmptyGroupsMode;
  showEmptyOther: boolean;
  draggingPinToOther: boolean;
  ownerFilter: "owner" | "involvingMe" | null;
  ownerFilterId?: string | null;
  roster?: SessionsListResult | null;
  visibleSessionLimits: ReadonlyMap<string, number>;
  sortMode: SidebarSessionSortMode;
  statusFilter: SidebarSessionStatusFilter;
  agentId: string;
  connectionIdentity: object | null;
  listSource: object | null;
  listLoaded: boolean;
  subtitle: {
    sidebarLiveActivity: boolean;
    showPreview: boolean;
    activity?: Pick<ReturnType<SidebarNarration["read"]>, "lines" | "observerDigests">;
  };
};

type RunningChildParent = {
  session: SidebarRecentSession;
  matches: boolean;
  activityKeys: readonly string[];
};

export type SidebarVisibleSections = {
  grouping?: SidebarSessionsGrouping;
  sections: (SidebarSessionSection<SidebarRecentSession> & {
    totalRowCount: number;
    visibleRowCount: number;
    visibleLimit: number;
    collapsedVisibleRowCount: number;
    renderHeader: boolean;
    labelOnly?: boolean;
    continuesOnScroll?: boolean;
    hiddenIncognitoCount?: number;
    collapsedRunning?: boolean;
  })[];
  visibleRows: SidebarRecentSession[];
  needsListButton?: boolean;
  grouped?: SidebarVisibleSections;
  runningChildParents?: {
    sources: SidebarRecentSession[];
    checks: readonly RunningChildParent[];
  };
  /** The route kept a row the ordinary page window would not have shown. */
  routeShapedWindow?: boolean;
};

type SidebarPresentationHost = Pick<
  SessionDataInputs,
  | "connected"
  | "navigationView"
  | "contextualSidebar"
  | "sidebarAgentsMode"
  | "sessionCatalogRowsVisible"
  | "sessionDataContext"
  | "expandedAgentId"
> & {
  readonly sessionData: SessionDataOwner;
  readonly collapsedSessionSections: ReadonlySet<string>;
  readonly gatewayPinTime?: number;
  readonly sessionOwnershipVisibility: { filters: boolean; avatars: boolean };
  readonly sidebarMenus: { agentMenuPosition: { x: number; top: number } | null };
  readonly rosterSessionSource: {
    agentIds: readonly string[];
    collapsedAgentIds: ReadonlySet<string>;
  } | null;
  activeChipAgent(): {
    agents: readonly { id: string }[];
    identity: ReturnType<ApplicationContext["agentIdentity"]["get"]>;
    identities: ReadonlyMap<string, ReturnType<ApplicationContext["agentIdentity"]["get"]>>;
  };
  pluginNavigation(): readonly ControlUiRegistration<ControlUiNavigationItem>[];
  sessionPinZone(): SidebarPinZone | undefined;
  catalogSessionRows(): ReadonlyMap<string, SidebarRecentSession>;
  mainSessionRow(agentId: string): GatewaySessionRow | null;
  sessionNavigationAgentId(session: Pick<SidebarRecentSession, "key" | "agentId">): string;
  agentUnreadCount(agentId: string, ids: readonly string[] | null, expanded: string): number;
  otherAgentsHaveUnread(agents: readonly { id: string }[]): boolean;
  isSessionChildrenExpanded(session: SidebarRecentSession): boolean;
  isSessionChildrenFullyShown(key: string): boolean;
  sidebarRouteSelection(): SidebarRouteSelection;
};
type SidebarHomeHost<Navigation> = SidebarPresentationHost & {
  getSessionNavigationState(): Navigation;
  projectHomeSession(
    row: GatewaySessionRow,
    agentId: string,
    navigationState: Navigation,
  ): SidebarRecentSession;
};
type SidebarPresentationReaders = {
  groups(): SidebarVisibleSections;
  tree(): SidebarRecentSession[];
  catalogs(): SidebarSessionCatalog[];
  catalogSources(): SessionDataOwner["sessionCatalogs"];
  ownerOptions(): readonly SessionOwnerOption[];
};

export function runningChildFeedback(
  data: Pick<
    SessionDataOwner,
    "childSessionErrorsByParent" | "loadingChildSessionKeys" | "loadedChildSessionKeys"
  > &
    Partial<Pick<SessionDataOwner, "childSessionRowsByParent">>,
  reads?: SidebarVisibleSections["runningChildParents"],
) {
  if (!reads) {
    return { failed: [], pending: false };
  }
  const { sources, checks } = reads;
  const pending =
    checks.some(({ activityKeys }) =>
      activityKeys.some(
        (key) => !data.childSessionErrorsByParent.has(key) && !data.loadedChildSessionKeys.has(key),
      ),
    ) ||
    (data.loadingChildSessionKeys.size > 0 &&
      sources.some((session) =>
        sidebarChildReadKeys(session).branch.some((key) => data.loadingChildSessionKeys.has(key)),
      ));
  if (!data.childSessionErrorsByParent.size) {
    return { failed: [], pending };
  }
  const remaining = new Set(data.childSessionErrorsByParent.keys());
  const owners = checks.map(({ session, matches }) => ({
    session,
    matches,
    keys: new Array<string>(),
  }));
  const branch = owners.flatMap(({ session, matches, keys }) =>
    matches ? [{ session, keys }] : [],
  );
  const seen = new Set<string>();
  const collect = (session: SidebarRecentSession, keys: string[]) => {
    for (const key of sidebarChildReadKeys(session).branch) {
      if (remaining.delete(key)) {
        keys.push(key);
      }
    }
  };
  for (const { session, keys } of branch) {
    if (!remaining.size) {
      break;
    }
    if (seen.has(session.key)) {
      continue;
    }
    seen.add(session.key);
    collect(session, keys);
    for (const child of session.children) {
      branch.push({ session: child, keys });
    }
  }
  const failed: { label: string; keys: string[] }[] = [];
  for (const { session, matches, keys } of owners) {
    if (!matches && remaining.size && !seen.has(session.key)) {
      collect(session, keys);
    }
    if (keys.length) {
      failed.push({ label: session.label, keys });
    }
  }
  for (const session of sources) {
    if (!remaining.size) {
      break;
    }
    const readBranch =
      data.childSessionErrorsByParent.has(session.key) ||
      data.childSessionRowsByParent?.[session.key] !== undefined;
    const keys = sidebarChildReadKeys(session).branch.filter(
      (key) =>
        (readBranch || data.childSessionRowsByParent?.[key] !== undefined) && remaining.delete(key),
    );
    if (keys.length) {
      failed.push({ label: session.label, keys });
    }
  }
  return { failed, pending };
}

function sameVisibleRows(a: readonly SidebarRecentSession[], b: readonly SidebarRecentSession[]) {
  return (
    a.length === b.length &&
    a.every((row, index) => sameSidebarPresentation(row, b[index], "children"))
  );
}

export class SidebarSessionProjection {
  #mainRows: readonly GatewaySessionRow[] | undefined;
  #mainRowsByKey = new Map<string, GatewaySessionRow | null>();
  #mainRowKeys: string[] = [];
  #publishedSessionPresentation: readonly unknown[] | undefined;
  readonly #helloPresentation = new SidebarProjectionMemo<unknown>();
  readonly #pluginPresentation = new SidebarProjectionMemo<string>();
  readonly #rosterPresentation = new SidebarProjectionMemo<unknown>();
  readonly #catalogPresentation = new SidebarProjectionMemo<unknown>();
  readonly #sectionPresentation = new SidebarProjectionMemo<unknown>();
  readonly #rowPresentation = new SidebarProjectionMemo<readonly SidebarRecentSession[]>();
  readonly #homePresentation = new SidebarProjectionMemo<readonly SidebarRecentSession[]>();
  #mountedCatalogRevision = 0;
  #admittedPresencePresentation = "";
  readonly #mountedCatalogRows = new Set<{ key: string }>();

  mountCatalogRow(key: string): () => void {
    const row = { key };
    this.#mountedCatalogRows.add(row);
    this.#mountedCatalogRevision += 1;
    return () => {
      this.#mountedCatalogRows.delete(row);
      this.#mountedCatalogRevision += 1;
    };
  }

  mountedCatalogRows(rows: ReadonlyMap<string, SidebarRecentSession>) {
    return Array.from(this.#mountedCatalogRows, ({ key }) => rows.get(key));
  }

  shouldPublishSessionData<Navigation>(
    host: SidebarHomeHost<Navigation>,
    readers: SidebarPresentationReaders,
  ): boolean {
    const data = host.sessionData;
    const context = host.sessionDataContext;
    const zone = host.sessionPinZone();
    const railRows: Omit<SidebarRecentSession, "children">[] = [];
    if (zone) {
      for (const entry of zone.entries) {
        const session =
          entry.type === "session" && entry.rail ? zone.sessionRows.get(entry.key) : undefined;
        if (session) {
          const { children: _children, ...row } = session;
          railRows.push(row);
        }
      }
    }
    const sessionsVisible = host.navigationView === "sessions" && !host.contextualSidebar;
    const chip = host.sidebarAgentsMode === "chip" ? host.activeChipAgent() : null;
    const menu = host.sidebarMenus.agentMenuPosition ? (chip ?? host.activeChipAgent()) : null;
    const replacement =
      sessionsVisible && host.sessionDataContext?.plugins.selectedReplacement("session-list");
    const groups = sessionsVisible ? readers.groups() : undefined;
    const sections = groups?.sections ?? [];
    const roster =
      sessionsVisible && host.sidebarAgentsMode === "roster" ? host.rosterSessionSource : null;
    const rosterSnapshot =
      sessionsVisible && host.sidebarAgentsMode === "roster" && host.sessionDataContext
        ? host.sessionData.rosterSnapshot
        : null;
    const catalogs = host.sessionCatalogRowsVisible ? readers.catalogs() : null;
    const sources = groups?.grouped && catalogs ? readers.catalogSources() : undefined;
    const catalogsSettled = catalogs && areSessionCatalogsSettled(data, sources);
    const tree = sessionsVisible ? readers.tree() : [];
    let navigationState: Navigation | undefined;
    const homes: SidebarRecentSession[] = [];
    const expanded = host.expandedAgentId();
    for (const id of new Set([expanded, ...(roster?.agentIds ?? [])])) {
      const row = host.mainSessionRow(id);
      if (row) {
        navigationState ??= host.getSessionNavigationState();
        homes.push(host.projectHomeSession(row, id, navigationState));
      }
    }
    // Keep a missing summary explicit so every menu row uses the same fallback without rereading it.
    const unreadIds = menu?.agents.length ? (data.chipUnreadAgentIds ?? null) : null;
    let otherUnread = false;
    const menuRows = menu?.agents.map(({ id }) => {
      const agentId = normalizeAgentId(id);
      const count = host.agentUnreadCount(id, unreadIds, expanded);
      otherUnread ||= agentId !== expanded && count > 0;
      return [menu.identities.get(agentId), count];
    });
    const presentation = [
      host.navigationView,
      railRows,
      sessionsVisible &&
        host.collapsedSessionSections.has("pinned") &&
        (zone
          ? sidebarPinnedSessionRows(zone, context?.sessions.archiveVisibility, host.gatewayPinTime)
              .length
          : 0),
      host.connected,
      this.#helloPresentation.readRevision(
        () => [context?.gateway.snapshot.hello, context?.gateway.snapshot.pluginCapabilities],
        () => context?.gateway.snapshot.hello && { ...context.gateway.snapshot.hello },
        sameSidebarPresentation,
      ),
      host.sessionDataContext?.agents.state.agentsList,
      chip?.identity ?? null,
      chip !== null && (menu ? otherUnread : host.otherAgentsHaveUnread(chip.agents)),
      menuRows ?? null,
      host.sessionDataContext?.plugins.registryStatus,
      this.#pluginPresentation.readRevision(
        () => [context?.plugins, context?.plugins.revision],
        () => JSON.stringify(host.pluginNavigation().map(({ key, value }) => [key, value])),
      ),
      Boolean(replacement),
      replacement ? host.sessionDataContext?.sessions.state.result?.sessions : null,
      host.sessionDataContext?.sessions.groupsStatus(),
      host.sessionDataContext?.sessions.state.error,
      host.sessionDataContext?.sessions.eventSubscriptionError,
      host.sessionDataContext?.sessions.state.groupSettings,
      rosterSnapshot && [
        this.#rosterPresentation.readRevision(
          () => [rosterSnapshot.cards],
          () =>
            rosterSnapshot.cards.map(
              ({ id, name, avatar, textAvatar, activeNow, assistantPreview }) => [
                id,
                name,
                avatar,
                textAvatar,
                activeNow,
                assistantPreview,
              ],
            ),
          sameSidebarPresentation,
        ),
        rosterSnapshot.loading,
        rosterSnapshot.membershipReady,
        rosterSnapshot.result?.hasMore,
        rosterSnapshot.error,
        rosterSnapshot.subscriptionError,
      ],
      readers.ownerOptions(),
      host.sessionOwnershipVisibility,
      data.sessionsLoading,
      data.sessionsStartupPending,
      data.sessionsResult?.hasMore,
      data.rosterLoadFailed,
      data.sessionListError,
      data.sessionCatalogRefreshStatus,
      data.loadingMoreSessionCatalogIds,
      data.childSessionErrorsByParent,
      groups?.runningChildParents && runningChildFeedback(data, groups.runningChildParents),
      catalogs &&
        this.#catalogPresentation.readRevision(
          () => [
            catalogs,
            Boolean(sources),
            host.catalogSessionRows(),
            this.#mountedCatalogRevision,
            catalogsSettled,
            data.visibleSessionLimits,
          ],
          () => {
            const projectedRowsByKey = host.catalogSessionRows();
            const displayed = sources
              ? runningSidebarCatalogs(sources, catalogs, projectedRowsByKey)
              : catalogs;
            return [
              displayed.map(({ hosts, ...visible }) => [
                visible,
                sources
                  ? hosts.map(({ hostId, pending, nextCursor, error }) => [
                      hostId,
                      pending,
                      nextCursor,
                      error,
                    ])
                  : [
                      catalogErrorMessages({ ...visible, hosts }),
                      hosts.some(({ nextCursor }) => Boolean(nextCursor)),
                    ],
              ]),
              displayed.map((catalog) =>
                catalogSessionActivity(
                  catalog.visibleHosts.flatMap((catalogHost) => catalogHost.sessions),
                  projectedRowsByKey,
                ),
              ),
              this.mountedCatalogRows(projectedRowsByKey),
              catalogsSettled,
              data.visibleSessionLimits,
            ];
          },
          sameSidebarPresentation,
        ),
      data.ownerCounts.counts,
      data.ownerCounts.error,
      this.#admittedPresencePresentation,
      this.#rowPresentation.readRevision(
        () => tree,
        () => tree,
        sameVisibleRows,
      ),
      this.#sectionPresentation.readRevision(
        () => sections,
        () =>
          sections.map(({ rows, ...header }) => [
            header,
            summarizeTeamSessionSlots(rows, true),
            rows.reduce((count, row) => count + (row.workspaceConflictCount ?? 0), 0),
          ]),
        sameSidebarPresentation,
      ),
      this.#homePresentation.readRevision(
        () => homes,
        () => homes,
        sameVisibleRows,
      ),
    ];
    const changed = !sameSidebarPresentation(presentation, this.#publishedSessionPresentation);
    this.#publishedSessionPresentation = presentation;
    return changed;
  }

  samePresence(
    previous: PresencePayload | undefined,
    next: PresencePayload | undefined,
    scope: SidebarPresenceScope,
  ): boolean {
    this.#admittedPresencePresentation = sidebarPresencePresentation(next, scope);
    return (
      previous === next ||
      sidebarPresencePresentation(previous, scope) === this.#admittedPresencePresentation
    );
  }

  refreshPresencePresentation(host: SidebarPresentationHost, scope: SidebarPresenceScope): void {
    this.#admittedPresencePresentation = sidebarPresencePresentation(
      host.sessionData.presencePayload,
      scope,
    );
    host.sessionData.requestSessionDataUpdate();
  }

  visibleTree(
    roots: SidebarRecentSession[],
    host: Pick<
      SidebarPresentationHost,
      "isSessionChildrenExpanded" | "isSessionChildrenFullyShown" | "sidebarRouteSelection"
    >,
  ): SidebarRecentSession[] {
    const rows: SidebarRecentSession[] = [];
    const route = () => host.sidebarRouteSelection();
    const append = (session: SidebarRecentSession) => {
      rows.push(session);
      if (host.isSessionChildrenExpanded(session)) {
        visibleSessionChildren({
          session,
          fullyShown: host.isSessionChildrenFullyShown(session.key),
          route,
        }).forEach(append);
      }
    };
    roots.forEach(append);
    return rows;
  }

  childSessionParents<Navigation>(
    rows: SidebarRecentSession[],
    host: SidebarHomeHost<Navigation>,
    moved?: Set<string>,
  ): Set<string> {
    const grouped = host.sidebarAgentsMode === "roster" ? host.rosterSessionSource : null;
    const homeAgents = grouped
      ? grouped.agentIds.filter((id) => !grouped.collapsedAgentIds.has(id))
      : [host.expandedAgentId()];
    const revalidating = new Set<string>();
    const { highlightedKey } = host.sidebarRouteSelection();
    const shown = new Set(rows.map((session) => session.key));
    for (const [parentKey, childRows] of Object.entries(
      host.sessionData.childSessionRowsByParent,
    )) {
      if (
        host.sessionData.loadedChildSessionKeys.has(parentKey) &&
        childRows.some((row) => shown.has(row.key))
      ) {
        revalidating.add(parentKey);
      }
    }
    const pending = [...rows];
    for (const session of pending) {
      for (const child of session.children) {
        if (!shown.has(child.key)) {
          pending.push(child);
        }
      }
      if (session.hasSidebarMoves) {
        moved?.add(session.key);
      }
      // A pin's own membership loads while collapsed; nested lookups wait for expansion.
      for (const key of session.involvementParentKeys ?? []) {
        if (key === session.key || host.isSessionChildrenExpanded(session)) {
          revalidating.add(key);
        }
      }
      if (
        session.childLoadParentKeys?.length &&
        (session.key === highlightedKey || host.isSessionChildrenExpanded(session))
      ) {
        for (const key of session.childLoadParentKeys) {
          revalidating.add(key);
        }
      }
    }
    let navigationState: Navigation | undefined;
    for (const agentId of homeAgents) {
      const mainRow = host.mainSessionRow(agentId);
      if (mainRow?.sidebarMoves) {
        moved?.add(mainRow.key);
      }
      if (mainRow?.childSessions?.length || mainRow?.sidebarMoves) {
        navigationState ??= host.getSessionNavigationState();
        const home = host.projectHomeSession(mainRow, agentId, navigationState);
        for (const key of home.childLoadParentKeys ?? []) {
          revalidating.add(key);
        }
      }
    }
    return revalidating;
  }

  mainSessionRow(
    mainKey: string,
    rows: readonly GatewaySessionRow[],
    lineage: GatewaySessionRow | null,
  ): GatewaySessionRow | null {
    // Team cards alternate Home keys on the same roster. Cache only roster
    // hits and misses so a routed lineage change can still supply a new row.
    if (this.#mainRows !== rows) {
      this.#mainRows = rows;
      this.#mainRowKeys = [];
      this.#mainRowsByKey = new Map();
    }
    let row = this.#mainRowsByKey.get(mainKey);
    if (row === undefined) {
      let normalized: string | undefined;
      row = null;
      let index = 0;
      for (const candidate of rows) {
        let key = this.#mainRowKeys[index];
        if (key === undefined) {
          const raw = candidate.key;
          if (raw === mainKey && raw.trim()) {
            row = candidate;
            break;
          }
          key = normalizeDefaultMainSessionAliasForUi(raw);
          this.#mainRowKeys[index] = key;
        }
        normalized ??= normalizeDefaultMainSessionAliasForUi(mainKey);
        if (normalized && key === normalized) {
          row = candidate;
          break;
        }
        index++;
      }
      this.#mainRowsByKey.set(mainKey, row);
    }
    return row ?? (lineage && areUiSessionKeysEquivalent(lineage.key, mainKey) ? lineage : null);
  }

  agentUnreadCount(
    agentId: string,
    rows: readonly GatewaySessionRow[],
    host: SidebarPresentationHost,
  ): number {
    return rows.filter(
      (row) => row.unread && !row.archived && host.sessionNavigationAgentId(row) === agentId,
    ).length;
  }

  revision = 0;
  createdOrderRevision = 0;
  #observedResults: readonly { sessions: readonly { key: string }[] }[] = [];
  readonly #observedOrder = new Map<string, number>();
  #nextCreatedOrder = 0;
  #stickySections = new Map<string, Set<string>>();
  readonly children = new SidebarChildExpansion(() => {
    this.revision += 1;
  });
  readonly #heldSubtitles = new Map<string, RunningSubtitle>();
  #previousInput: SidebarProjectionInput | null = null;

  get createdOrder(): ReadonlyMap<string, number> {
    return this.#observedOrder;
  }

  observeRows(results: readonly { sessions: readonly { key: string }[] }[]): void {
    if (
      results.length === this.#observedResults.length &&
      results.every((value, index) => Object.is(value, this.#observedResults[index]))
    ) {
      return;
    }
    this.#observedResults = results;
    const previousOrder = this.#nextCreatedOrder;
    for (const result of results) {
      for (const { key } of result.sessions) {
        if (key && !this.#observedOrder.has(key)) {
          this.#observedOrder.set(key, this.#nextCreatedOrder++);
        }
      }
    }
    if (previousOrder !== this.#nextCreatedOrder) {
      this.createdOrderRevision += 1;
      this.revision += 1;
    }
    if (this.#observedOrder.size <= SIDEBAR_CREATED_ORDER_CAP) {
      return;
    }
    const retainedKeys = new Set(
      results.flatMap((result) => result.sessions.map(({ key }) => key)),
    );
    for (const key of this.#observedOrder.keys()) {
      if (this.#observedOrder.size <= SIDEBAR_CREATED_ORDER_CAP) {
        break;
      }
      if (!retainedKeys.has(key)) {
        this.#observedOrder.delete(key);
      }
    }
  }

  promoteCreatedSession(key: string): boolean {
    const currentOrder = this.#observedOrder.get(key);
    if (currentOrder === 0) {
      return false;
    }
    for (const [existingKey, order] of this.#observedOrder) {
      if (existingKey !== key && (currentOrder === undefined || order < currentOrder)) {
        this.#observedOrder.set(existingKey, order + 1);
        this.#nextCreatedOrder = Math.max(this.#nextCreatedOrder, order + 2);
      }
    }
    this.#observedOrder.set(key, 0);
    this.#nextCreatedOrder = Math.max(this.#nextCreatedOrder, 1);
    this.createdOrderRevision += 1;
    this.revision += 1;
    return true;
  }

  project(input: SidebarProjectionInput): SidebarVisibleSections {
    this.revision += 1;
    const previous = this.#previousInput;
    const changed = (key: keyof SidebarProjectionInput) =>
      previous !== null && previous[key] !== input[key];
    const scopeChanged =
      changed("agentId") || changed("connectionIdentity") || changed("listSource");
    if (scopeChanged || windowKeys.some(changed)) {
      this.resetMembership();
    }
    this.children.beginPass(input, previous);
    if (scopeChanged) {
      this.#heldSubtitles.clear();
    }
    for (const sectionId of input.collapsedSections) {
      if (!previous?.collapsedSections.has(sectionId)) {
        this.resetMembership(sectionId);
      }
    }
    this.#previousInput = { ...input, subtitle: { ...input.subtitle } };

    const observed = new Set<string>();
    const runningChildParents: RunningChildParent[] | undefined = input.runningOnly
      ? []
      : undefined;
    const running: SidebarRecentSession[] | undefined = input.runningOnly ? [] : undefined;
    const sources = [...input.rows, ...(input.referencedRows ?? [])];
    for (const session of sources) {
      if (observed.has(session.key)) {
        continue;
      }
      observed.add(session.key);
      if (running) {
        const directlyRunning = isSidebarRunWorking(session);
        const matches = directlyRunning || session.subagentSummary?.hasRunningDescendant;
        const checkActivity = session.hasActiveSubagentRun && !directlyRunning;
        if (
          matches ||
          checkActivity ||
          this.children.isExpanded(session.key) ||
          session.key === input.route.highlightedKey
        ) {
          runningChildParents?.push({
            session,
            matches: Boolean(matches),
            activityKeys: checkActivity ? sidebarChildReadKeys(session).parents : [],
          });
        }
        if (matches) {
          running.push(
            session.childSessionKeys.length || session.children.length
              ? { ...session, childSessionKeys: [], children: [] }
              : session,
          );
        }
      }
      if (session.hasActiveRun && input.subtitle.showPreview) {
        const held = this.#heldSubtitles.get(session.key) ?? { session, until: 0, pending: false };
        held.session = session;
        this.#heldSubtitles.set(session.key, held);
        this.#observeSubtitle(held, input.subtitle);
      } else {
        this.#heldSubtitles.delete(session.key);
      }
      sources.push(...session.children);
    }
    const pinnedKeys = input.pinnedKeys ?? new Set<string>();
    const pinsSettled =
      input.listLoaded &&
      !input.referencedRows?.some((row) => row.loadingChildren && pinnedKeys.has(row.key));
    if (input.ownerFilter !== "involvingMe" || !pinnedKeys.size || pinsSettled) {
      for (const key of this.children.keys()) {
        if (!observed.has(key)) {
          this.children.delete(key);
        }
      }
    }
    for (const key of this.#heldSubtitles.keys()) {
      if (!observed.has(key)) {
        this.#heldSubtitles.delete(key);
      }
    }

    const { grouping, roster } = input;
    const grouped = !input.sections && grouping !== "none";
    const hideEmptyGroups =
      input.listLoaded &&
      (input.emptyGroupsMode === "always" ||
        (input.emptyGroupsMode === "filtering" &&
          (input.ownerFilter !== null || input.statusFilter !== "all")));
    const previousWindows = this.#stickySections;
    const sections =
      input.sections ??
      groupSidebarSessionRows(
        pinnedKeys.size > 0
          ? input.rows.filter(
              (row) => !isListedInPinnedSection(row, pinnedKeys, input.pinTime ?? Date.now()),
            )
          : input.rows,
        input,
      ).filter(
        (section) =>
          section.id !== "pinned" &&
          (section.rows.length > 0 ||
            (section.id === "ungrouped" && input.draggingPinToOther) ||
            (section.id !== "work" &&
              (section.id !== "ungrouped" || input.showEmptyOther) &&
              (!hideEmptyGroups || section.id.startsWith("catalog:")))),
      );
    const { route } = input;
    const required = (row: SidebarRecentSession) =>
      row.pinned || row.key === route.activeKey || sidebarRouteBelow(row, route);
    this.#stickySections = new Map();
    const soloOwnerSectionId =
      input.grouping === "person" && input.ownerFilter === "owner"
        ? sections.find((section) => section.id.startsWith("person:"))?.id
        : undefined;
    const ungroupedHasPeerHeader =
      pinnedKeys.size > 0 ||
      (grouping !== "none" &&
        sections.some(
          ({ id }) =>
            id !== "ungrouped" &&
            id !== soloOwnerSectionId &&
            (!id.startsWith("catalog:") || input.collapsedSections.has("ungrouped")),
        ));
    const visibleRows: SidebarRecentSession[] = [];
    let needsListButton = roster?.hasMore === true;
    let routeShapedWindow = false;
    const limitedSections = sections.map((section) => {
      const { initialLimit, key } = sidebarSessionPagination(grouping, section.id);
      const limit = input.visibleSessionLimits.get(key) ?? initialLimit;
      const visibleLimit = grouped ? Math.max(initialLimit, limit) : limit;
      const requiredRowCount = section.rows.filter(required).length;
      const totalRowCount = section.rows.length;
      const labelOnly = section.id === "ungrouped" && !ungroupedHasPeerHeader && input.loneOther;
      const renderHeader =
        section.id === "agent:multi" ||
        (!section.id.startsWith("agent:") &&
          section.id !== soloOwnerSectionId &&
          (section.id !== "ungrouped" ||
            ungroupedHasPeerHeader ||
            input.reserveOtherHeader === true));
      const collapsed =
        !labelOnly &&
        (renderHeader || section.id.startsWith("agent:")) &&
        input.collapsedSections.has(section.id);
      const initialCount = Math.min(totalRowCount, initialLimit);
      let hiddenIncognitoCount = 0;
      if (!collapsed) {
        const sticky = previousWindows.get(section.id);
        let optionalSlots = visibleLimit - requiredRowCount;
        let retainedSlots = visibleLimit;
        // The same window without the route, to tell whether the route changed it.
        let ordinarySlots = visibleLimit - section.rows.filter((row) => row.pinned).length;
        let ordinaryRetainedSlots = visibleLimit;
        section.rows = section.rows.filter((row) => {
          const shown =
            required(row) || optionalSlots-- > 0 || (sticky?.has(row.key) && retainedSlots-- > 0);
          const ordinary =
            row.pinned ||
            ordinarySlots-- > 0 ||
            (sticky?.has(row.key) && ordinaryRetainedSlots-- > 0);
          if (!shown && row.incognito) {
            hiddenIncognitoCount++;
          }
          routeShapedWindow ||= shown !== ordinary;
          return shown;
        });
      }
      const visible = collapsed ? [] : section.rows;
      const flatOther = !input.sections && grouping === "none" && section.id === "ungrouped";
      needsListButton &&= collapsed
        ? !flatOther || input.sortMode === "people"
        : visible.length === totalRowCount;
      if (input.nestProjectGroups && section.project && visible.length > 0) {
        const { direct, groups } = splitSidebarProjectRows(visible);
        visibleRows.push(...direct);
        for (const [category, rows] of groups) {
          if (!input.collapsedSections.has(projectSessionGroupId(section.project.path, category))) {
            visibleRows.push(...rows);
          }
        }
      } else {
        visibleRows.push(...visible);
      }
      this.#stickySections.set(section.id, new Set(visible.map((row) => row.key)));
      return Object.assign(section, {
        totalRowCount,
        visibleRowCount: visible.length,
        visibleLimit,
        collapsedVisibleRowCount: Math.max(initialCount, requiredRowCount),
        renderHeader,
        labelOnly,
        continuesOnScroll: flatOther,
        hiddenIncognitoCount,
        collapsedRunning:
          collapsed && section.id === "ungrouped" && section.rows.some(showsSessionActivity),
      });
    });
    const ordinary = {
      grouping,
      sections: limitedSections,
      visibleRows,
      needsListButton,
      routeShapedWindow,
    };
    if (!running) {
      return ordinary;
    }
    return {
      grouped: ordinary,
      sections: [
        {
          id: "running",
          rows: running,
          renderHeader: false,
          totalRowCount: running.length,
          visibleRowCount: running.length,
          visibleLimit: running.length,
          collapsedVisibleRowCount: running.length,
        },
      ],
      visibleRows: running,
      runningChildParents: { sources, checks: runningChildParents ?? [] },
      needsListButton: roster?.hasMore === true,
    };
  }

  resetMembership(sectionId?: string): void {
    this.revision += 1;
    if (sectionId === undefined) {
      this.#stickySections.clear();
    } else {
      this.#stickySections.get(sectionId)?.clear();
    }
  }

  invalidate(): void {
    this.revision += 1;
  }

  resolveSubtitle(params: SidebarSubtitleParams): SidebarSubtitleValue {
    return this.heldSubtitle(params) ?? resolveSidebarSessionSubtitle(params);
  }

  heldSubtitle(params: SidebarSubtitleParams): SidebarSubtitleValue | undefined {
    const held =
      params.session.hasActiveRun && params.showPreview && !params.toolActivity
        ? this.#heldSubtitles.get(params.session.key)
        : undefined;
    return params.hasDisplay ? held?.catalogValue : held?.value;
  }

  get subtitleDeadline() {
    let deadline = Infinity;
    for (const held of this.#heldSubtitles.values()) {
      if (held.pending) {
        deadline = Math.min(deadline, held.until);
      }
    }
    return deadline;
  }

  refreshSubtitles(activity: SidebarProjectionInput["subtitle"]["activity"]) {
    const environment = this.#previousInput?.subtitle;
    if (!environment) {
      return;
    }
    const previous = environment.activity;
    environment.activity = activity;
    for (const [key, held] of this.#heldSubtitles) {
      if (
        (held.pending && held.until <= Date.now()) ||
        previous?.lines.get(key) !== activity?.lines.get(key) ||
        previous?.observerDigests.get(key) !== activity?.observerDigests.get(key)
      ) {
        this.#observeSubtitle(held, environment);
      }
    }
  }

  #observeSubtitle(held: RunningSubtitle, environment: SidebarProjectionInput["subtitle"]) {
    const { session } = held;
    const { activity, sidebarLiveActivity, showPreview } = environment;
    held.pending = false;
    if (
      (!sidebarLiveActivity && held.value?.narration) ||
      session.attention.kind === "question" ||
      session.attention.kind === "error"
    ) {
      held.value = held.catalogValue = undefined;
    }
    const params = {
      session,
      sidebarLiveActivity,
      showPreview,
      hasDisplay: true,
      narrationLine: activity?.lines.get(session.key),
      observerDigest: activity?.observerDigests.get(session.key),
    };
    const catalog = resolveSidebarSessionSubtitle(params);
    const value =
      catalog.subtitle || !session.workSession
        ? catalog
        : resolveSidebarSessionSubtitle({ ...params, hasDisplay: false });
    if (!value.subtitle) {
      return;
    }
    if (held.value?.subtitle !== value.subtitle) {
      const now = Date.now();
      if (
        held.value &&
        now < held.until &&
        !sessionAttentionSubtitle(session.attention) &&
        !session.agentStatusNote &&
        session.status !== "queued"
      ) {
        held.pending = true;
        return;
      }
      held.until = now + SIDEBAR_SUBTITLE_MIN_DISPLAY_MS;
    }
    held.value = value;
    held.catalogValue = catalog.subtitle ? catalog : undefined;
  }
}
