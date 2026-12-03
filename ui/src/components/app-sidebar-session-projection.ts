import type { SessionObserverDigest } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import type { ControlUiNavigationItem } from "../../../src/plugin-sdk/control-ui.js";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import type { PresencePayload } from "../app/user-profile.ts";
import { rosterActivityStore } from "../lib/agents/roster-activity-store.ts";
import type { SessionOwnerOption } from "../lib/session-owner.ts";
import {
  groupSidebarSessionRows,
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
import type { SidebarPagingScope, SidebarVisibleSections } from "./sidebar-section-paging.ts";
import { summarizeTeamSessionSlots } from "./solid/session-presentation.tsx";

const SIDEBAR_CREATED_ORDER_CAP = 1_000;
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
  /** The shared Gateway roster has older pages a grouped Show more can read. */
  rosterHasMore?: boolean;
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

export type { SidebarVisibleSections } from "./sidebar-section-paging.ts";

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
      (lineage ? [...rows, lineage] : rows).find((row) =>
        areUiSessionKeysEquivalent(row.key, mainKey),
      ) ?? null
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
  readonly #stickySections = new Map<string, Set<string>>();
  pages: SidebarPagingScope = {};
  readonly children = new SidebarChildExpansion(() => {
    this.revision += 1;
  });
  readonly #heldSubtitles = new Map<
    string,
    { value: SidebarSubtitleValue; catalogValue?: SidebarSubtitleValue; shownAt: number }
  >();
  #previousInput: SidebarProjectionInput | null = null;
  #previousCollapsedSections = new Set<string>();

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
    const scopeChanged =
      previous !== null &&
      (previous.agentId !== input.agentId ||
        previous.connectionIdentity !== input.connectionIdentity ||
        previous.listSource !== input.listSource);
    if (
      scopeChanged ||
      (previous !== null &&
        // Grouping changes can re-emit the same section id (e.g. ungrouped)
        // with a different row population; stale sticky keys must not carry over.
        (previous.grouping !== input.grouping ||
          previous.sortMode !== input.sortMode ||
          previous.statusFilter !== input.statusFilter ||
          previous.ownerFilter !== input.ownerFilter ||
          previous.ownerFilterId !== input.ownerFilterId))
    ) {
      this.resetMembership();
    }
    this.children.beginPass(input, previous);
    if (scopeChanged) {
      this.#heldSubtitles.clear();
    }
    for (const sectionId of input.collapsedSections) {
      if (!this.#previousCollapsedSections.has(sectionId)) {
        this.resetMembership(sectionId);
      }
    }
    this.#previousInput = input;
    this.#previousCollapsedSections = new Set(input.collapsedSections);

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

    const { grouping } = input;
    const grouped = !input.sections && grouping !== "none";
    const pageable = grouped && input.rosterHasMore === true;
    const hideEmptyGroups =
      input.listLoaded &&
      (input.emptyGroupsMode === "always" ||
        (input.emptyGroupsMode === "filtering" &&
          (input.ownerFilter !== null || input.statusFilter !== "all")));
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
        (section, _index, all) =>
          section.id !== "pinned" &&
          // The one decision about which sections render: the renderer draws
          // every returned section. Empty Coding never renders.
          (section.rows.length > 0 ||
            (section.id === "ungrouped" && input.draggingPinToOther) ||
            (section.id !== "work" &&
              (section.id !== "ungrouped" || input.showEmptyOther) &&
              // Catalog rows have their own projection; these sections are placeholders.
              (!hideEmptyGroups ||
                section.id.startsWith("catalog:") ||
                // While older pages remain, known groups keep their Show more, and so
                // does an empty Other when no other group shows rows.
                (pageable &&
                  (section.category !== undefined ||
                    (section.id === "ungrouped" &&
                      all.every((other) => other.id === "pinned" || !other.rows.length))))))),
      );
    const sectionIds = new Set<string>(sections.map((section) => section.id));
    for (const sectionId of this.#stickySections.keys()) {
      if (!sectionIds.has(sectionId)) {
        this.#stickySections.delete(sectionId);
      }
    }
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
    const limitedSections: SidebarVisibleSections["sections"] = [];
    for (const section of sections) {
      const paging = this.pages.groups?.project(section.id, section.rows);
      // totalRowCount is the pre-pagination size: headers and empty-zone
      // checks must not mistake a page-filtered section for an empty one.
      const totalRowCount = section.rows.length;
      // A section without admitted rows opens its first page from the heading. Held
      // rows belong to this page too: another section's read must not open it.
      const held = this.pages.groups?.held;
      let admitted = false;
      const requiredRowCount = section.rows.reduce((count, row) => {
        const required = row.active || row.containsActiveDescendant || row.pinned;
        admitted ||= required || !held?.has(row.key);
        return count + Number(required);
      }, 0);
      const firstPage = grouped && !section.id.startsWith("catalog:") && !admitted;
      const renderHeader =
        (firstPage && (pageable || totalRowCount > 0 || Boolean(paging))) ||
        (!section.id.startsWith("agent:") &&
          section.id !== soloOwnerSectionId &&
          (section.id !== "ungrouped" || ungroupedHasPeerHeader));
      const collapsed =
        (renderHeader || section.id.startsWith("agent:")) &&
        input.collapsedSections.has(section.id);
      const { initialLimit, key } = sidebarSessionPagination(grouping, section.id);
      const visibleLimit = input.visibleSessionLimits.get(key) ?? initialLimit;
      const collapsedVisibleRowCount = Math.max(
        requiredRowCount,
        Math.min(totalRowCount, initialLimit),
      );
      if (!collapsed) {
        let optionalSlots = Math.max(0, visibleLimit - requiredRowCount);
        let retainedSlots = visibleLimit;
        const sticky = this.#stickySections.get(section.id);
        // Keep one prior page through run-state and recency changes. An unbounded
        // union eventually renders the entire roster without a Show more action.
        section.rows = section.rows.filter((row) => {
          if (row.active || row.containsActiveDescendant || row.pinned) {
            return true;
          }
          if (held?.has(row.key)) {
            return false;
          }
          if (optionalSlots > 0) {
            optionalSlots -= 1;
            return true;
          }
          if (retainedSlots === 0 || !sticky?.has(row.key)) {
            return false;
          }
          retainedSlots -= 1;
          return true;
        });
        this.#stickySections.set(section.id, new Set(section.rows.map((row) => row.key)));
        visibleRows.push(...section.rows);
      }
      limitedSections.push(
        Object.assign(section, {
          totalRowCount,
          visibleRowCount: collapsed ? 0 : section.rows.length,
          visibleLimit,
          collapsedVisibleRowCount,
          renderHeader,
          firstPage: renderHeader && firstPage && !paging,
          continuesOnScroll: !input.sections && grouping === "none" && section.id === "ungrouped",
          searchable: pageable && !section.id.startsWith("catalog:"),
          paging,
        }),
      );
    }
    return { sections: limitedSections, visibleRows };
  }

  resetMembership(sectionId?: string): void {
    this.revision += 1;
    if (sectionId === undefined) {
      this.pages = {};
      this.#stickySections.clear();
    } else {
      this.pages.groups?.set(sectionId);
      this.#stickySections.delete(sectionId);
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
