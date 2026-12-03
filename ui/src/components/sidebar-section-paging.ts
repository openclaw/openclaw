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
  readonly #status = new Map<string, PageStatus | "reveal">();

  constructor(private readonly changed: () => void) {}

  /** Shared only by requests in this projection's current list scope. */
  pending?: Promise<void>;

  hold(keys: Iterable<string>): void {
    for (const key of keys) {
      this.held.add(key);
    }
    this.changed();
  }

  project(id: string, rows: readonly { key: string }[]): PageStatus | undefined {
    const status = this.#status.get(id);
    if (status !== "reveal" && status !== "loading") {
      return status;
    }
    let found = false;
    for (const { key } of rows) {
      if (this.held.delete(key)) {
        found = true;
      }
    }
    if (status === "loading" && !found) {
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

  get loading(): boolean {
    return [...this.#status.values()].includes("loading");
  }

  finish(outcome?: "failed" | "exhausted"): void {
    for (const [id, status] of this.#status) {
      if (status === "loading") {
        this.set(id, outcome);
      }
    }
  }
}
