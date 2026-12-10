import type { SessionObserverDigest } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import type { ControlUiNavigationItem } from "../../../src/plugin-sdk/control-ui.js";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import type { PresencePayload } from "../app/user-profile.ts";
import { rosterActivityStore } from "../lib/agents/roster-activity-store.ts";
import type { SessionOwnerOption } from "../lib/session-owner.ts";
import {
  groupSidebarSessionRows,
  projectSessionGroupId,
  splitSidebarProjectRows,
  type SidebarSessionSection,
  type SidebarSessionsGrouping,
} from "../lib/sessions/grouping.ts";
import { areUiSessionKeysEquivalent, normalizeAgentId } from "../lib/sessions/session-key.ts";
import type { ControlUiRegistration } from "../plugins/control-ui-capability.ts";
import { SidebarChildExpansion } from "./app-sidebar-child-expansion.ts";
import { sidebarPresencePresentation, type SidebarPresenceScope } from "./app-sidebar-presence.ts";
import {
  catalogErrorMessages,
  catalogSessionActivity,
  type SidebarSessionCatalog,
} from "./app-sidebar-session-catalogs.ts";
import {
  sidebarPinnedSessionRows,
  sidebarSessionPagination,
  isListedInPinnedSection,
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
// Ambient subtitle sources (observer digest, narration, work path) race at
// event rate; without a floor the line swaps A->B->A within a second. Matches
// the narration throttle so replacement cadence stays consistent.
const SIDEBAR_SUBTITLE_MIN_DISPLAY_MS = 2_000;

type SidebarSubtitleParams = Parameters<typeof resolveSidebarSessionSubtitle>[0];
type SidebarSubtitleValue = ReturnType<typeof resolveSidebarSessionSubtitle>;

type SidebarProjectionInput = {
  rows: SidebarRecentSession[];
  selectedSessionKey: string | null;
  /** Catalog references share disclosure lifetime, not canonical grouping. */
  referencedRows?: readonly SidebarRecentSession[];
  sections?: SidebarSessionSection<SidebarRecentSession>[];
  /** Personal pins render in the Pinned section above these sections, never twice. */
  pinnedKeys?: ReadonlySet<string>;
  personalPins?: readonly SidebarRecentSession[];
  pinTime?: number;
  grouping: SidebarSessionsGrouping;
  nestProjectGroups?: boolean;
  knownGroups: string[] | undefined;
  selfOwnerId?: string | null;
  catalogIds?: readonly string[];
  sectionOrder?: readonly string[];
  collapsedSections: ReadonlySet<string>;
  emptyGroupsMode: SidebarEmptyGroupsMode;
  /** Empty Other still renders as a target for rows that can arrive or be dropped there. */
  showEmptyOther: boolean;
  draggingPinToOther: boolean;
  /** "owner" selects exactly one owner; "involvingMe" can span several. */
  ownerFilter: "owner" | "involvingMe" | null;
  ownerFilterId?: string | null;
  roster?: SessionsListResult | null;
  visibleSessionLimits: ReadonlyMap<string, number>;
  sortMode: SidebarSessionSortMode;
  statusFilter: SidebarSessionStatusFilter;
  agentId: string;
  connectionIdentity: object | null;
  listSource: object | null;
  /** False while rows are only route placeholders, before the session list arrives. */
  listLoaded: boolean;
  subtitle: {
    sidebarLiveActivity: boolean;
    showPreview: boolean;
    narrationLines: ReadonlyMap<string, string>;
    observerDigests: ReadonlyMap<string, SessionObserverDigest>;
  };
};

export type SidebarVisibleSections = {
  sections: (SidebarSessionSection<SidebarRecentSession> & {
    totalRowCount: number;
    visibleRowCount: number;
    visibleLimit: number;
    collapsedVisibleRowCount: number;
    renderHeader: boolean;
    canReadRoster?: boolean;
    reading?: boolean;
    revealOnOpen?: boolean;
    /** Only the native, ungrouped Other section reveals held rows on scroll. */
    continuesOnScroll?: boolean;
  })[];
  visibleRows: SidebarRecentSession[];
  needsListButton?: boolean;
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
  reconciledSidebarZone(): SidebarPinZone;
  catalogSessionRows(): ReadonlyMap<string, SidebarRecentSession>;
  mainSessionRow(agentId: string): GatewaySessionRow | null;
  projectHomeSession(row: GatewaySessionRow, agentId: string): SidebarRecentSession;
  sessionNavigationAgentId(session: Pick<SidebarRecentSession, "key" | "agentId">): string;
  agentUnreadCount(agentId: string): number;
  otherAgentsHaveUnread(): boolean;
  isSessionChildrenExpanded(session: SidebarRecentSession): boolean;
  isSessionChildrenFullyShown(key: string): boolean;
};
type SidebarPresentationReaders = {
  sections(): SidebarVisibleSections["sections"];
  tree(): SidebarRecentSession[];
  catalogs(): SidebarSessionCatalog[];
  ownerOptions(): readonly SessionOwnerOption[];
};

function sameVisibleRows(a: readonly SidebarRecentSession[], b: readonly SidebarRecentSession[]) {
  return (
    a.length === b.length &&
    a.every((row, index) => sameSidebarPresentation(row, b[index], "children"))
  );
}

export class SidebarSessionProjection {
  private readonly mainRowMemo = new SidebarProjectionMemo<GatewaySessionRow | null>();
  // Record frame admission only; owner.updated can precede child DOM bindings.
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

  shouldPublishSessionData(
    host: SidebarPresentationHost,
    readers: SidebarPresentationReaders,
  ): boolean {
    const data = host.sessionData;
    const context = host.sessionDataContext;
    const zone = host.reconciledSidebarZone();
    // Rail-only descriptors still need to repaint outside list selection.
    const railRows = zone.entries.flatMap((entry) => {
      const row =
        entry.type === "session" && entry.rail ? zone.sessionRows.get(entry.key) : undefined;
      return row ? [row] : [];
    });
    const sessionsVisible = host.navigationView === "sessions" && !host.contextualSidebar;
    const chip = host.activeChipAgent();
    const replacement =
      sessionsVisible && host.sessionDataContext?.plugins.selectedReplacement("session-list");
    const sections = sessionsVisible ? readers.sections() : [];
    const roster =
      sessionsVisible && host.sidebarAgentsMode === "roster" ? host.rosterSessionSource : null;
    const rosterSnapshot =
      sessionsVisible && host.sidebarAgentsMode === "roster" && host.sessionDataContext
        ? rosterActivityStore(host.sessionDataContext).snapshot
        : null;
    const catalogs = host.sessionCatalogRowsVisible ? readers.catalogs() : null;
    const tree = sessionsVisible ? readers.tree() : [];
    const homes = [...new Set([host.expandedAgentId(), ...(roster?.agentIds ?? [])])].flatMap(
      (id) => {
        const row = host.mainSessionRow(id);
        return row ? [host.projectHomeSession(row, id)] : [];
      },
    );
    const presentation = [
      host.navigationView,
      railRows.map(({ children: _children, ...row }) => row),
      // A collapsed Pinned header still publishes its count when no selected row changes.
      sessionsVisible &&
        host.collapsedSessionSections.has("pinned") &&
        sidebarPinnedSessionRows(zone, context?.sessions.archiveVisibility, host.gatewayPinTime)
          .length,
      host.connected,
      this.#helloPresentation.readRevision(
        () => [context?.gateway.snapshot.hello, context?.gateway.snapshot.pluginCapabilities],
        // Capability refreshes replace hello's fields while retaining its handshake identity.
        () => context?.gateway.snapshot.hello && { ...context.gateway.snapshot.hello },
        sameSidebarPresentation,
      ),
      host.sessionDataContext?.agents.state.agentsList,
      host.sidebarAgentsMode === "chip" ? chip.identity : null,
      host.sidebarAgentsMode === "chip" && host.otherAgentsHaveUnread(),
      host.sidebarMenus.agentMenuPosition !== null
        ? chip.agents.map(({ id }) => [
            chip.identities.get(normalizeAgentId(id)),
            host.agentUnreadCount(id),
          ])
        : null,
      host.sessionDataContext?.plugins.registryStatus,
      this.#pluginPresentation.readRevision(
        () => [context?.plugins, context?.plugins.revision],
        // Plugins may mutate registered values before invalidate(); retain that public boundary.
        () => JSON.stringify(host.pluginNavigation().map(({ key, value }) => [key, value])),
      ),
      Boolean(replacement),
      replacement ? host.sessionDataContext?.sessions.state.result?.sessions : null,
      host.sessionDataContext?.sessions.groupsStatus(),
      host.sessionDataContext?.sessions.state.error,
      sessionsVisible ? context?.sessions.sidebarReadPreviewRevision?.() : undefined,
      host.sessionDataContext?.sessions.eventSubscriptionError,
      host.sessionDataContext?.sessions.state.groupSettings,
      rosterSnapshot && [
        this.#rosterPresentation.readRevision(
          () => [rosterSnapshot.cards],
          () =>
            rosterSnapshot.cards.map(({ id, name, avatar, textAvatar, assistantPreview }) => [
              id,
              name,
              avatar,
              textAvatar,
              assistantPreview,
            ]),
          sameSidebarPresentation,
        ),
        rosterSnapshot.loading,
        rosterSnapshot.error,
        rosterSnapshot.subscriptionError,
      ],
      readers.ownerOptions(),
      host.sessionOwnershipVisibility,
      data.sessionsLoading,
      data.sessionsStartupPending,
      data.sessionsResult?.hasMore,
      data.sessionListError,
      data.sessionCatalogRefreshStatus,
      data.loadingMoreSessionCatalogIds,
      data.childSessionErrorsByParent,
      catalogs &&
        this.#catalogPresentation.readRevision(
          () => [
            // Catalog and prepared-row owners already track roster and session revisions.
            catalogs,
            host.catalogSessionRows(),
            this.#mountedCatalogRevision,
            areSessionCatalogsSettled(data),
            data.visibleSessionLimits,
          ],
          () => {
            const projectedRowsByKey = host.catalogSessionRows();
            return [
              catalogs.map(({ hosts, ...visible }) => [
                visible,
                catalogErrorMessages({ ...visible, hosts }),
                hosts.some(({ nextCursor }) => Boolean(nextCursor)),
              ]),
              catalogs.map((catalog) =>
                catalogSessionActivity(
                  catalog.visibleHosts.flatMap((catalogHost) => catalogHost.sessions),
                  projectedRowsByKey,
                ),
              ),
              // Explicit disclosure actions invalidate directly; compare prepared facts here.
              Array.from(this.#mountedCatalogRows, ({ key }) => projectedRowsByKey.get(key)),
              areSessionCatalogsSettled(data),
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
      "isSessionChildrenExpanded" | "isSessionChildrenFullyShown"
    >,
  ): SidebarRecentSession[] {
    const rows: SidebarRecentSession[] = [];
    const append = (session: SidebarRecentSession) => {
      rows.push(session);
      if (host.isSessionChildrenExpanded(session)) {
        visibleSessionChildren({
          session,
          fullyShown: host.isSessionChildrenFullyShown(session.key),
        }).forEach(append);
      }
    };
    roots.forEach(append);
    return rows;
  }

  childSessionParents(rows: SidebarRecentSession[], host: SidebarPresentationHost): Set<string> {
    const grouped = host.sidebarAgentsMode === "roster" ? host.rosterSessionSource : null;
    const homeAgents = grouped
      ? grouped.agentIds.filter((id) => !grouped.collapsedAgentIds.has(id))
      : [host.expandedAgentId()];
    const revalidating = new Set<string>();
    const pending = [...rows];
    for (const session of pending) {
      pending.push(...session.children);
      if (
        session.childLoadParentKeys?.length &&
        (session.visuallyActive || host.isSessionChildrenExpanded(session))
      ) {
        for (const key of session.childLoadParentKeys) {
          revalidating.add(key);
        }
      }
    }
    for (const agentId of homeAgents) {
      const mainRow = host.mainSessionRow(agentId);
      if (mainRow?.childSessions?.length) {
        for (const key of host.projectHomeSession(mainRow, agentId).childLoadParentKeys ?? []) {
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
    return (
      this.mainRowMemo.read(
        () => [rows, mainKey],
        () => rows.find((row) => areUiSessionKeysEquivalent(row.key, mainKey)) ?? null,
      ) ?? (lineage && areUiSessionKeysEquivalent(lineage.key, mainKey) ? lineage : null)
    );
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

  otherAgentsHaveUnread(host: SidebarPresentationHost): boolean {
    const active = host.expandedAgentId();
    return host
      .activeChipAgent()
      .agents.some(({ id }) => normalizeAgentId(id) !== active && host.agentUnreadCount(id) > 0);
  }

  revision = 0;
  createdOrderRevision = 0;
  #observedResults: readonly { sessions: readonly { key: string }[] }[] = [];
  subtitleDeadline = Infinity;
  readonly #observedOrder = new Map<string, number>();
  #nextCreatedOrder = 0;
  #stickySections = new Map<string, Set<string>>();
  groupWindow?: { readers: Set<string>; pending?: Promise<void>; frozen?: boolean };
  readonly children = new SidebarChildExpansion(() => {
    this.revision += 1;
  });
  readonly #heldSubtitles = new Map<
    string,
    { value: SidebarSubtitleValue; catalogValue?: SidebarSubtitleValue; shownAt: number }
  >();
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
    // Paging gaps must retain their tie-break index; evict absent keys only
    // when the sidebar-lifetime registry actually exceeds its memory bound.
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
    // Record the state published by this pass, including sticky membership and subtitles.
    this.revision += 1;
    this.subtitleDeadline = Infinity;
    const previous = this.#previousInput;
    const changed = (key: keyof SidebarProjectionInput) =>
      previous !== null && previous[key] !== input[key];
    const scopeChanged =
      changed("agentId") || changed("connectionIdentity") || changed("listSource");
    // The same group ID can mean a different set of rows after sorting or filtering.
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
    this.#previousInput = input;

    const staleKeys = new Set([...this.children.keys(), ...this.#heldSubtitles.keys()]);
    const observed = new Set<string>();
    const pending = [...input.rows, ...(input.referencedRows ?? [])];
    for (const session of pending) {
      if (observed.has(session.key)) {
        continue;
      }
      observed.add(session.key);
      staleKeys.delete(session.key);
      this.#observeSubtitle(session, input.subtitle);
      pending.push(...session.children);
    }
    const pinnedKeys = input.pinnedKeys ?? new Set<string>();
    // A filtered pin can briefly have no children while its Gateway membership arrives.
    const pinsSettled =
      input.listLoaded &&
      !input.referencedRows?.some((row) => row.loadingChildren && pinnedKeys.has(row.key));
    for (const key of staleKeys) {
      if (input.ownerFilter !== "involvingMe" || !pinnedKeys.size || pinsSettled) {
        this.children.delete(key);
      }
      this.#heldSubtitles.delete(key);
    }

    const { grouping, roster } = input;
    const grouped = !input.sections && grouping !== "none";
    const scan = this.groupWindow;
    if (scan && previous && (changed("rows") || changed("roster"))) {
      // Re-reading the same accumulated window at offset zero is not a disclosure action.
      // A subsequent membership/activity change still gets ordinary live projection.
      const appended = Boolean(roster?.offset && roster.offset !== previous.roster?.offset);
      scan.frozen = appended || (scan.frozen && sameVisibleRows(input.rows, previous.rows));
    }
    const frozen = grouped && scan?.frozen;
    const hideEmptyGroups =
      input.listLoaded &&
      (input.emptyGroupsMode === "always" ||
        (input.emptyGroupsMode === "filtering" &&
          (input.ownerFilter !== null || input.statusFilter !== "all")));
    const previousWindows = this.#stickySections;
    const more = grouped && roster?.hasMore === true && roster.nextOffset !== null;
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
          // The one decision about which sections render: the renderer draws
          // every returned section. Empty Coding never renders.
          (section.rows.length > 0 ||
            (section.id === "ungrouped" && input.draggingPinToOther) ||
            (section.id !== "work" &&
              (section.id !== "ungrouped" || input.showEmptyOther) &&
              // Catalog rows have their own projection; these sections are placeholders.
              (!hideEmptyGroups || section.id.startsWith("catalog:")))),
      );
    const required = (row: SidebarRecentSession) =>
      row.active || row.containsActiveDescendant || row.pinned;
    // Keep mounted headings in place. Newly discovered groups appear after them, with
    // their own disclosure; a full refresh restores normal configured ordering.
    if (frozen) {
      const order = new Map(Array.from(previousWindows.keys(), (id, index) => [id, index]));
      sections.sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size));
    }
    this.#stickySections = new Map();
    // A lone catch-all sits directly under the global Sessions toolbar. Empty
    // custom/Groups sections remain targets.
    // Headerless means no collapse control, so a stored ungrouped-collapsed
    // preference is deliberately inert here; it re-applies once a peer returns.
    // Flat mode ("none") holds every native row, so its "Other" label would
    // lie; it stays headerless even beside catalog sections.
    // With one owner selected, Person grouping yields that owner's section;
    // its header repeats the owner filter, so its rows render inline.
    const soloOwnerSectionId =
      input.grouping === "person" && input.ownerFilter === "owner"
        ? sections.find((section) => section.id.startsWith("person:"))?.id
        : undefined;
    const ungroupedHasPeerHeader =
      pinnedKeys.size > 0 ||
      (grouping !== "none" &&
        sections.some(({ id }) => id !== "ungrouped" && id !== soloOwnerSectionId));
    const visibleRows: SidebarRecentSession[] = [];
    let needsListButton = roster?.hasMore === true;
    const hasSiblings = sections.filter(({ id }) => !id.startsWith("catalog:")).length > 1;
    const limitedSections = sections.map((section) => {
      const { initialLimit, key } = sidebarSessionPagination(grouping, section.id);
      const limit = input.visibleSessionLimits.get(key) ?? (frozen ? 0 : initialLimit);
      const visibleLimit = grouped && !frozen ? Math.max(initialLimit, limit) : limit;
      // Unlike an empty group, a collapsed one keeps its budget for reopening.
      const requiredRowCount = section.rows.filter(required).length;
      const totalRowCount = section.rows.length;
      const revealOnOpen = frozen && !visibleLimit && !requiredRowCount && totalRowCount > 0;
      const renderHeader =
        revealOnOpen ||
        (!section.id.startsWith("agent:") &&
          section.id !== soloOwnerSectionId &&
          (section.id !== "ungrouped" || ungroupedHasPeerHeader));
      const collapsed =
        revealOnOpen ||
        ((renderHeader || section.id.startsWith("agent:")) &&
          input.collapsedSections.has(section.id));
      const canReadRoster =
        more && hasSiblings && totalRowCount > 0 && !section.id.startsWith("catalog:");
      const initialCount = Math.min(totalRowCount, initialLimit);
      if (!collapsed) {
        const sticky = previousWindows.get(section.id);
        // An older roster page can sort first by Created. Keep sibling identities, not just the count.
        const keep = (row: SidebarRecentSession) =>
          required(row) || (frozen && sticky?.has(row.key));
        let optionalSlots =
          visibleLimit - (frozen ? section.rows.filter(keep).length : requiredRowCount);
        let retainedSlots = visibleLimit;
        // Keep one prior page through run-state and recency changes. An unbounded
        // union eventually renders the entire roster without a Show more action.
        section.rows = section.rows.filter(
          (row) =>
            keep(row) || optionalSlots-- > 0 || (sticky?.has(row.key) && retainedSlots-- > 0),
        );
      }
      const visible = collapsed ? [] : section.rows;
      const flatOther = !input.sections && grouping === "none" && section.id === "ungrouped";
      // Closing the flat list must not bring its older-page button into view.
      needsListButton &&= collapsed
        ? !flatOther || input.sortMode === "people"
        : !canReadRoster && visible.length === totalRowCount;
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
        canReadRoster,
        reading: scan?.pending ? scan.readers.has(section.id) : undefined,
        revealOnOpen,
        continuesOnScroll: flatOther,
      });
    });
    return {
      sections: limitedSections,
      visibleRows,
      needsListButton,
    };
  }

  resetMembership(sectionId?: string): void {
    this.revision += 1;
    if (sectionId === undefined) {
      this.groupWindow = undefined;
      this.#stickySections.clear();
    } else {
      this.groupWindow?.readers.delete(sectionId);
      this.#stickySections.get(sectionId)?.clear();
    }
  }

  invalidate(): void {
    this.subtitleDeadline = Infinity;
    this.revision += 1;
  }

  resolveSubtitle(params: SidebarSubtitleParams): SidebarSubtitleValue {
    return this.heldSubtitle(params) ?? resolveSidebarSessionSubtitle(params);
  }

  heldSubtitle(params: SidebarSubtitleParams): SidebarSubtitleValue | undefined {
    // While a run is live the held value is the display: observeSubtitle
    // refreshed it this update pass, applying the minimum-display floor.
    // Tool identity and its prepared progress must advance together; the
    // ambient narration hold must not pair a new glyph with an old tool label.
    const held =
      params.session.hasActiveRun && params.showPreview && !params.toolActivity
        ? this.#heldSubtitles.get(params.session.key)
        : undefined;
    return params.hasDisplay ? held?.catalogValue : held?.value;
  }

  #observeSubtitle(
    session: SidebarRecentSession,
    environment: SidebarProjectionInput["subtitle"],
  ): void {
    if (!session.hasActiveRun || !environment.showPreview) {
      this.#heldSubtitles.delete(session.key);
      return;
    }
    if (!environment.sidebarLiveActivity && this.#heldSubtitles.get(session.key)?.value.narration) {
      this.#heldSubtitles.delete(session.key);
    }
    const params = {
      session,
      hasDisplay: false,
      sidebarLiveActivity: environment.sidebarLiveActivity,
      showPreview: environment.showPreview,
      narrationLine: environment.narrationLines.get(session.key),
      observerDigest: environment.observerDigests.get(session.key) ?? null,
    } satisfies SidebarSubtitleParams;
    const value = resolveSidebarSessionSubtitle(params);
    if (!value.subtitle) {
      if (session.attention.kind === "question" || session.attention.kind === "error") {
        this.#heldSubtitles.delete(session.key);
      }
      // Transient gaps between event updates keep the last shown line; the
      // hold dies with the run (the hasActiveRun branch above).
      return;
    }
    const held = this.#heldSubtitles.get(session.key);
    const now = Date.now();
    const replacing = held !== undefined && held.value.subtitle !== value.subtitle;
    // Attention, agent-declared status, and the queued explanation require
    // action; they replace a held subtitle immediately.
    if (
      replacing &&
      now - held.shownAt < SIDEBAR_SUBTITLE_MIN_DISPLAY_MS &&
      !(
        sessionAttentionSubtitle(session.attention) ||
        session.agentStatusNote ||
        (session.hasActiveRun && session.status === "queued")
      )
    ) {
      this.subtitleDeadline = Math.min(
        this.subtitleDeadline,
        held.shownAt + SIDEBAR_SUBTITLE_MIN_DISPLAY_MS,
      );
      return;
    }
    const catalogValue = resolveSidebarSessionSubtitle({ ...params, hasDisplay: true });
    this.#heldSubtitles.set(session.key, {
      value,
      ...(catalogValue.subtitle ? { catalogValue } : {}),
      shownAt: held !== undefined && !replacing ? held.shownAt : now,
    });
  }
}
