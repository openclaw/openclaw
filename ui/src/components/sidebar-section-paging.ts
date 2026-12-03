import type { SidebarSessionSection } from "../lib/sessions/grouping.ts";
import {
  SIDEBAR_SESSION_PAGE_SIZE,
  type SidebarRecentSession,
} from "./app-sidebar-session-types.ts";

type PageStatus = "loading" | "failed" | "exhausted";

export type SidebarVisibleSections = {
  sections: (SidebarSessionSection<SidebarRecentSession> & {
    totalRowCount: number;
    visibleRowCount: number;
    visibleLimit: number;
    collapsedVisibleRowCount: number;
    renderHeader: boolean;
    /** Opening this heading reveals the section's first page, not the next one. */
    firstPage?: boolean;
    /** Only the native, ungrouped Other section reveals held rows on scroll. */
    continuesOnScroll?: boolean;
    /** Grouped Show more can read older roster pages for this section. */
    searchable?: boolean;
    paging?: PageStatus;
  })[];
  visibleRows: SidebarRecentSession[];
};

/** Flat lists can share a read without allocating section bookkeeping. */
export type SidebarPagingScope = { pending?: Promise<void>; groups?: SidebarSectionPaging };

export async function showMoreInSection(
  host: {
    readonly sessionProjection: { readonly pages: SidebarPagingScope; revision: number };
    setVisibleSessionLimit(sectionId: string, limit: number): void;
    resetVisibleSessionLimit(sectionId: string): void;
    loadMoreSidebarSessions(): Promise<void>;
    invalidate(): void;
  },
  section: SidebarVisibleSections["sections"][number],
): Promise<void> {
  const projection = host.sessionProjection;
  const groups = (projection.pages.groups ??= new SidebarSectionPaging(
    () => projection.revision++,
  ));
  if (section.paging === "loading") {
    groups.set(section.id);
    host.invalidate();
    return;
  }
  if (section.visibleRowCount === 0) {
    host.resetVisibleSessionLimit(section.id);
  } else {
    host.setVisibleSessionLimit(section.id, section.visibleLimit + SIDEBAR_SESSION_PAGE_SIZE);
  }
  const status =
    section.visibleRowCount < section.totalRowCount
      ? "reveal"
      : section.searchable
        ? "loading"
        : "exhausted";
  groups.set(section.id, status);
  host.invalidate();
  if (status === "loading") {
    return host.loadMoreSidebarSessions();
  }
}

/** The projection remembers which rows a shared read found for other sections. */
class SidebarSectionPaging {
  readonly held = new Set<string>();
  readonly #status = new Map<string, PageStatus | "reveal">();

  constructor(private readonly changed: () => void) {}

  accept(
    rows: readonly { key: string }[],
    known: ReadonlySet<string>,
    project: () => void,
  ): boolean {
    for (const { key } of rows) {
      if (!known.has(key)) {
        this.held.add(key);
      }
    }
    this.changed();
    project(); // Release matches before deciding whether another section needs a page.
    return [...this.#status.values()].includes("loading");
  }

  project(id: string, rows: readonly { key: string }[]): PageStatus | undefined {
    const status = this.#status.get(id);
    if (status !== "reveal" && status !== "loading") {
      return status;
    }
    const before = this.held.size;
    for (const { key } of rows) {
      this.held.delete(key);
    }
    if (status === "loading" && before === this.held.size) {
      return status;
    }
    this.#status.delete(id);
    return undefined;
  }

  set(id: string, status?: PageStatus | "reveal"): void {
    if (status) {
      this.#status.set(id, status);
    } else {
      this.#status.delete(id);
    }
    this.changed();
  }

  finish(outcome?: "failed" | "exhausted"): void {
    for (const [id, status] of this.#status) {
      if (status === "loading") {
        this.set(id, outcome);
      }
    }
  }
}
