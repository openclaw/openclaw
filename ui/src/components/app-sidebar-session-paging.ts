import type { SessionsListResult } from "../api/types.ts";
import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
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
  private merged?: { base: SessionsListResult; pages: unknown[]; result: SessionsListResult };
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

  /** The roster window plus every current group page; roster rows win. */
  result(): SessionsListResult | null {
    const base = this.owner.sessionsResult;
    const pages = [...this.pages.keys()].map((group) => this.page(group)?.result);
    const merged = this.merged;
    if (!base || !pages.some(Boolean)) {
      return base;
    }
    if (merged?.base === base && pages.every((page, index) => page === merged.pages[index])) {
      return merged.result;
    }
    const keys = new Set(base.sessions.map((row) => row.key));
    const rows = pages.flatMap((page) => page?.sessions ?? []);
    const result = {
      ...base,
      sessions: [
        ...base.sessions,
        ...rows.filter((row) => !keys.has(row.key) && keys.add(row.key)),
      ],
    };
    this.merged = { base, pages, result };
    return result;
  }

  /** Paging facts the sidebar shows: the roster cursor and every group read. */
  presentation() {
    return [this.owner.sessionsResult?.hasMore, this.revision];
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
    this.status.clear();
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

/** The list this section reads older sessions from: its group's pages, else the roster. */
export function sidebarSectionResult(host: SidebarSectionHost, sectionId: string) {
  const group = sidebarSectionGroup(host, sectionId);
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

export type SidebarPagingOutcome = "found" | "end" | "failed" | "cancelled";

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
  if (group === undefined || !sessions) {
    return refreshSidebarSessionList(data, { agentId: data.sessionsAgentId, append: true });
  }
  const pages = sidebarPagesOf(data);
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

/** Reads one page at a time until this section gains a row, its source runs
 *  out, a read fails, or the reader cancels or leaves the view. Rows that other
 *  sections gain meanwhile wait behind their own Show more, so their displayed
 *  rows never move under the reader. */
export async function loadMoreSidebarSection(
  host: SidebarSessionListHost,
  sectionId: string,
  search: ReturnType<typeof createSidebarSearch>,
): Promise<SidebarPagingOutcome> {
  const data = host.sessionData;
  const pages = sidebarPagesOf(data);
  const sessions = data.context?.sessions;
  const scope = sessions?.captureConnectionScope();
  const group = sidebarSectionGroup(host, sectionId);
  if (!sessions || !scope || (group === undefined && data.sessionsLoading)) {
    return "cancelled";
  }
  const query = () => JSON.stringify(data.sessionListQuery(data.expandedAgentId()));
  const initialQuery = query();
  const mode = host.sidebarAgentsMode;
  const grouping = host.effectiveSessionsGrouping();
  const sections = () =>
    host.zonedVisibleSections(host.selectedAgentSessionRows(host.getSessionNavigationState()))
      .sections;
  const total = (id: string, from = sections()) =>
    from.find((section) => section.id === id)?.totalRowCount ?? 0;
  const before = sections();
  const held = before.filter(
    (section) =>
      section.id !== sectionId &&
      !section.id.startsWith("catalog:") &&
      !searching.has(section.id) &&
      !host.collapsedSessionSections.has(section.id) &&
      section.visibleRowCount < section.visibleLimit,
  );
  for (const section of held) {
    host.setVisibleSessionLimit(section.id, section.visibleRowCount);
  }
  searching.add(sectionId);
  pages.setStatus(sectionId, "searching");
  let outcome: SidebarPagingOutcome = "cancelled";
  try {
    for (;;) {
      const previous = sidebarSectionResult(host, sectionId);
      await Promise.race([readSidebarPage(data, group), search.cancelled]);
      if (
        search.stopped ||
        data.context?.sessions !== sessions ||
        host.sidebarAgentsMode !== mode ||
        host.effectiveSessionsGrouping() !== grouping ||
        !sessions.isConnectionScopeCurrent(scope) ||
        query() !== initialQuery
      ) {
        break;
      }
      // Pages of hidden workers, pins and scheduled sessions do not end the search.
      const result = sidebarSectionResult(host, sectionId);
      outcome =
        total(sectionId) > total(sectionId, before)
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
    pages.setStatus(
      sectionId,
      outcome === "failed"
        ? outcome
        : outcome === "cancelled" || sidebarSectionResult(host, sectionId)?.hasMore
          ? undefined
          : "end",
    );
    const after = sections();
    for (const section of held) {
      if (total(section.id, after) === section.totalRowCount) {
        host.setVisibleSessionLimit(section.id, section.visibleLimit);
      }
    }
  }
  const section = sections().find((entry) => entry.id === sectionId);
  if (outcome === "found" && section) {
    host.setVisibleSessionLimit(sectionId, section.visibleLimit + SIDEBAR_SESSION_PAGE_SIZE);
  }
  return outcome;
}
