import type { SidebarSessionSection } from "../lib/sessions/grouping.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";

type PageStatus = "loading" | "failed" | "exhausted";

export type SidebarVisibleSections = {
  sections: (SidebarSessionSection<SidebarRecentSession> & {
    totalRowCount: number;
    visibleRowCount: number;
    visibleLimit: number;
    collapsedVisibleRowCount: number;
    renderHeader: boolean;
    /** Only the native, ungrouped Other section reveals held rows on scroll. */
    continuesOnScroll?: boolean;
    /** Grouped Show more can read older roster pages for this section. */
    searchable?: boolean;
    paging?: PageStatus;
  })[];
  visibleRows: SidebarRecentSession[];
};

/** The projection remembers which rows a shared read found for other sections. */
export class SidebarSectionPaging {
  readonly held = new Set<string>();
  readonly status = new Map<string, PageStatus>();
  readonly #revealing = new Set<string>();

  constructor(private readonly changed: () => void) {}

  reset(sectionId?: string): void {
    if (sectionId === undefined) {
      this.held.clear();
      this.#revealing.clear();
      this.status.clear();
    } else {
      this.status.delete(sectionId);
    }
  }

  hold(keys: Iterable<string>): void {
    for (const key of keys) this.held.add(key);
    this.changed();
  }

  reveal(id: string): void {
    this.#revealing.add(id);
    this.set(id);
  }

  project(id: string, rows: readonly { key: string }[]): void {
    if ((this.#revealing.delete(id) || this.status.get(id) === "loading") && this.held.size) {
      for (const row of rows) this.held.delete(row.key);
    }
  }

  set(id: string, status?: PageStatus): void {
    if (status) this.status.set(id, status);
    else this.status.delete(id);
    this.changed();
  }

  get loading(): boolean {
    return [...this.status.values()].includes("loading");
  }

  finish(outcome?: "failed" | "exhausted"): void {
    for (const [id, status] of this.status) {
      if (status === "loading") this.set(id, outcome);
    }
  }
}
