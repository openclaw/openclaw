import type { SessionsListResult } from "../api/types.ts";
import { groupSidebarSessionRows, type SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import type { SessionCapability, SessionListSnapshot } from "../lib/sessions/index.ts";
import type { SidebarSessionListHost } from "./app-sidebar-session-render-types.ts";
import { SIDEBAR_SESSION_PAGE_SIZE } from "./app-sidebar-session-types.ts";
import {
  refreshSidebarSessionList,
  type SidebarPagesState,
  type SidebarSessionListOwner,
} from "./session-data-events.ts";

/** Older pages of custom groups, read through the Gateway's `group` filter in
 *  managed lists beside the shared roster window, so the session store keeps
 *  each group's window live. Show more owns the reads; this keeps their state. */
class SidebarSessionPages implements SidebarPagesState {
  readonly pages = new Map<
    string,
    {
      scope: string;
      sessions: SessionCapability;
      snapshot: SessionListSnapshot;
      read?: Promise<void>;
      stop(): void;
    }
  >();
  /** Each section's search: "searching", then "end" or "failed" until the next one. */
  readonly status = new Map<string, string>();
  /** Rows a read found for another section, hidden until that section's own Show more. */
  readonly held = new Map<string, Set<string>>();
  private merged?: {
    base: SessionsListResult;
    pages: unknown[];
    revision: number;
    result: SessionsListResult;
  };
  /** The shared roster's read in flight, which every section reading the roster joins. */
  roster?: Promise<void>;
  revision = 0;

  constructor(readonly owner: SidebarPagesOwner) {}

  query(group: string) {
    return { ...this.owner.sessionListQuery(this.owner.expandedAgentId()), group };
  }

  /** A filter, agent or store change retires the group's earlier read. */
  page(group: string): SessionListSnapshot | undefined {
    const page = this.pages.get(group);
    if (
      page &&
      (page.sessions !== this.owner.context?.sessions ||
        page.scope !== JSON.stringify(this.query(group)))
    ) {
      page.stop();
      this.pages.delete(group);
      return undefined;
    }
    return page?.snapshot;
  }

  /** The roster window plus every current group page, without held rows; roster rows win. */
  result(): SessionsListResult | null {
    const base = this.owner.sessionsResult;
    const pages = [...this.pages.keys()].map((group) => this.page(group)?.result);
    const merged = this.merged;
    if (!base || (!pages.some(Boolean) && this.held.size === 0)) {
      return base;
    }
    if (
      merged?.base === base &&
      merged.revision === this.revision &&
      pages.every((page, index) => page === merged.pages[index])
    ) {
      return merged.result;
    }
    const keys = new Set<string>();
    this.held.forEach((held) => held.forEach((key) => keys.add(key)));
    const rows = [base, ...pages].flatMap((page) => page?.sessions ?? []);
    const result = {
      ...base,
      sessions: rows.filter((row) => !keys.has(row.key) && keys.add(row.key)),
    };
    this.merged = { base, pages, revision: this.revision, result };
    return result;
  }

  /** How many sessions the roster and group pages have read, held ones included. */
  loaded() {
    const lists = [
      this.owner.sessionsResult,
      ...[...this.pages.keys()].map((group) => this.page(group)?.result),
    ];
    return new Set(lists.flatMap((list) => list?.sessions.map((row) => row.key) ?? [])).size;
  }

  /** Paging facts the sidebar shows. */
  presentation() {
    return [this.owner.sessionsResult?.hasMore, this.revision];
  }

  /** A new list query or grouping starts every section over. */
  reset(): void {
    this.status.clear();
    this.held.clear();
    this.revision += 1;
  }

  setStatus(sectionId: string, status?: string): void {
    if (status) {
      this.status.set(sectionId, status);
    } else {
      this.status.delete(sectionId);
    }
    this.revision += 1;
    this.owner.requestSessionDataUpdate();
  }

  retire(): void {
    this.pages.forEach((page) => page.stop());
    this.pages.clear();
    this.reset();
  }
}

type SidebarPagesOwner = SidebarSessionListOwner & { sidebarPages: SidebarPagesState };

/** The owner's group pages, created by the first Show more that needs them. */
function sidebarPagesOf(data: SidebarPagesOwner) {
  const current = data.sidebarPages;
  if (current instanceof SidebarSessionPages) {
    return current;
  }
  const pages = new SidebarSessionPages(data);
  data.sidebarPages = pages;
  return pages;
}

/** Shows the rows a read held for this section. */
export function releaseSidebarSection(host: SidebarSessionListHost, sectionId: string) {
  const pages = host.sessionData.sidebarPages;
  if (pages instanceof SidebarSessionPages && pages.held.delete(sectionId)) {
    pages.revision += 1;
    host.sessionData.requestSessionDataUpdate();
  }
}

type SidebarSectionHost = {
  readonly sidebarAgentsMode: "chip" | "roster";
  effectiveSessionsGrouping(): SidebarSessionsGrouping;
  readonly sessionData: SidebarPagesOwner;
};

/** The Gateway group a section reads its older sessions from; other sections share the roster. */
export function sidebarSectionGroup(host: SidebarSectionHost, sectionId: string) {
  if (host.sidebarAgentsMode === "roster" || host.effectiveSessionsGrouping() !== "category") {
    return undefined;
  }
  return sectionId.startsWith("category:")
    ? sectionId.slice("category:".length)
    : ["ungrouped", "groups", "work"].includes(sectionId)
      ? ""
      : undefined;
}

/** The group this section reads next. Built-in sections go on through the shared roster
 *  after their own group while it may hold sessions of groups the catalog lacks. */
function sidebarSectionSource(host: SidebarSectionHost, sectionId: string) {
  const group = sidebarSectionGroup(host, sectionId);
  const pages = host.sessionData.sidebarPages;
  const roster = host.sessionData.sessionsResult;
  return group === "" &&
    pages instanceof SidebarSessionPages &&
    pages.page(group)?.result?.hasMore === false &&
    roster?.hasMore &&
    (roster.totalCount ?? 0) > pages.loaded()
    ? undefined
    : group;
}

/** The list this section reads older sessions from: its group's pages, else the roster. */
export function sidebarSectionResult(host: SidebarSectionHost, sectionId: string) {
  const group = sidebarSectionSource(host, sectionId);
  const data = host.sessionData;
  return (
    (group !== undefined && data.sidebarPages instanceof SidebarSessionPages
      ? data.sidebarPages.page(group)?.result
      : undefined) ?? data.sessionsResult
  );
}

/** The Gateway may still hold older sessions of this section. */
export function sidebarSectionHasMore(host: SidebarSectionHost, sectionId: string) {
  return (
    host.sidebarAgentsMode !== "roster" &&
    sectionId !== "pinned" &&
    sidebarSectionResult(host, sectionId)?.hasMore === true
  );
}

type SidebarPagingOutcome = "found" | "end" | "failed" | "cancelled";

const searching = new Set<string>();

/** Cancel ends a search at once; a read already sent still lands for later. */
export function createSidebarSearch() {
  const search = { stopped: false, stop: () => {}, cancelled: Promise.resolve() };
  search.cancelled = new Promise<void>((resolve) => {
    search.stop = () => {
      search.stopped = true;
      resolve();
    };
  });
  return search;
}

/** One read: the group's next Gateway page, or the shared roster's next page. */
export function readSidebarPage(data: SidebarPagesOwner, group?: string): Promise<void> {
  const sessions = data.context?.sessions;
  const pages = sidebarPagesOf(data);
  if (group === undefined || !sessions) {
    pages.roster ??= refreshSidebarSessionList(data, {
      agentId: data.sessionsAgentId,
      append: true,
    }).finally(() => {
      pages.roster = undefined;
    });
    return pages.roster;
  }
  const query = pages.query(group);
  const current = pages.page(group) && pages.pages.get(group);
  const page = current || {
    scope: JSON.stringify(query),
    sessions,
    snapshot: sessions.listSnapshot(query),
    stop: () => {},
  };
  if (!current) {
    page.stop = sessions.subscribeList(query, (snapshot) => {
      page.snapshot = snapshot;
      pages.revision += 1;
      data.requestSessionDataUpdate();
    });
    pages.pages.set(group, page);
  }
  const result = page.snapshot.result;
  if (page.read || result?.hasMore === false) {
    return page.read ?? Promise.resolve();
  }
  // A second activation joins the read in flight instead of skipping a page.
  page.read = sessions
    .refreshList(
      result
        ? { ...query, append: true, offset: result.nextOffset ?? result.sessions.length }
        : { ...query, force: true },
    )
    .finally(() => {
      page.read = undefined;
    });
  return page.read;
}

/** Reads one page at a time until this section gains a row or a new section turns
 *  up, its source runs out, a read fails, or the reader cancels or leaves the view.
 *  Rows a read brings to other sections wait behind their own Show more, even when
 *  they land after Cancel, so displayed rows never move under the reader. Sections
 *  that did not exist appear when the search ends; it returns whether any did. */
export async function loadMoreSidebarSection(
  host: SidebarSessionListHost,
  sectionId: string,
  search: ReturnType<typeof createSidebarSearch>,
): Promise<boolean> {
  const data = host.sessionData;
  const pages = sidebarPagesOf(data);
  const sessions = data.context?.sessions;
  const scope = sessions?.captureConnectionScope();
  if (
    !sessions ||
    !scope ||
    // A roster read that Show more did not start (the first page, a refresh) is not joinable.
    (sidebarSectionSource(host, sectionId) === undefined && data.sessionsLoading && !pages.roster)
  ) {
    return false;
  }
  const query = () => JSON.stringify(data.sessionListQuery(data.expandedAgentId()));
  const initialQuery = query();
  const mode = host.sidebarAgentsMode;
  const grouping = host.effectiveSessionsGrouping();
  const rows = () => host.selectedAgentSessionRows(host.getSessionNavigationState());
  const sections = () => host.zonedVisibleSections(rows()).sections;
  const total = (id: string, from = sections()) =>
    from.find((section) => section.id === id)?.totalRowCount ?? 0;
  const current = () =>
    data.context?.sessions === sessions &&
    host.sidebarAgentsMode === mode &&
    host.effectiveSessionsGrouping() === grouping &&
    sessions.isConnectionScopeCurrent(scope) &&
    query() === initialQuery;
  const hold = (known: Set<string>, existing: Set<string>, source?: string) => {
    if (!current()) {
      return;
    }
    // A reply that lands after Cancel shows sections that did not exist, since no
    // search end is left to reveal them.
    const ended = !searching.has(sectionId);
    // Only this read's additions: rows another group's read revealed meanwhile stay shown.
    const result = source === undefined ? data.sessionsResult : pages.page(source)?.result;
    const read = new Set(result?.sessions.map((row) => row.key));
    const found = rows().filter((row) => !known.has(row.key) && read.has(row.key));
    for (const section of groupSidebarSessionRows(found, { grouping })) {
      if (
        section.rows.length &&
        section.id !== sectionId &&
        !searching.has(section.id) &&
        !(ended && !existing.has(section.id))
      ) {
        const held = pages.held.get(section.id) ?? new Set();
        section.rows.forEach((row) => held.add(row.key));
        pages.held.set(section.id, held);
      }
    }
    pages.revision += 1;
    data.requestSessionDataUpdate();
  };
  const before = sections();
  const limit = before.find((section) => section.id === sectionId)?.visibleLimit;
  const shown = () => new Set<string>(sections().map((section) => section.id));
  // Held rows leave the projection a frame later, so new sections are those absent at the start.
  const initial = shown();
  searching.add(sectionId);
  pages.setStatus(sectionId, "searching");
  let outcome: SidebarPagingOutcome = "cancelled";
  const released: string[] = [];
  try {
    for (;;) {
      const previous = sidebarSectionResult(host, sectionId);
      const known = new Set(rows().map((row) => row.key));
      const existing = shown();
      const source = sidebarSectionSource(host, sectionId);
      await Promise.race([
        readSidebarPage(data, source).then(() => hold(known, existing, source)),
        search.cancelled,
      ]);
      if (search.stopped || !current()) {
        break;
      }
      // Pages of hidden workers, pins and scheduled sessions do not end the search.
      const result = sidebarSectionResult(host, sectionId);
      outcome =
        total(sectionId) > total(sectionId, before) ||
        [...pages.held.keys()].some((id) => !initial.has(id))
          ? "found"
          : !result?.hasMore
            ? "end"
            : result === previous
              ? "failed"
              : "cancelled";
      if (outcome !== "cancelled") {
        break;
      }
    }
  } finally {
    searching.delete(sectionId);
    if (outcome !== "cancelled") {
      for (const id of pages.held.keys()) {
        if (!initial.has(id)) {
          released.push(id);
          pages.held.delete(id);
        }
      }
    }
    pages.setStatus(
      sectionId,
      outcome === "failed"
        ? outcome
        : outcome === "cancelled" || sidebarSectionResult(host, sectionId)?.hasMore
          ? undefined
          : "end",
    );
  }
  const section = sections().find((entry) => entry.id === sectionId);
  // Collapse during the search keeps the section collapsed.
  if (
    outcome === "found" &&
    section &&
    section.visibleLimit === limit &&
    section.totalRowCount > total(sectionId, before)
  ) {
    host.setVisibleSessionLimit(sectionId, section.visibleLimit + SIDEBAR_SESSION_PAGE_SIZE);
  }
  return released.length > 0;
}
