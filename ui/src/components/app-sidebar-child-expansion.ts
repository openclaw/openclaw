import type { SidebarRouteSelection } from "./app-sidebar-route-selection.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";

type SidebarExpansionMode = "collapsed-by-user" | "expanded-by-user" | "expanded-fully";

type SidebarExpansionScope = { agentId: string; connectionIdentity: unknown };

export class SidebarChildExpansion {
  readonly #modes = new Map<string, SidebarExpansionMode | "revealed">();
  #restoredPending = false;
  #activeSessionKey: string | null = null;
  readonly #revealedPaths = new Set<string>();
  selectedRootKey: string | null = null;

  constructor(private readonly onChange: () => void) {}

  beginPass(
    input: SidebarExpansionScope & {
      route: SidebarRouteSelection;
      rows: readonly SidebarRecentSession[];
      referencedRows?: readonly SidebarRecentSession[];
    },
    previous: SidebarExpansionScope | null,
  ): void {
    const scopeChanged =
      previous !== null &&
      (previous.agentId !== input.agentId ||
        previous.connectionIdentity !== input.connectionIdentity);
    const { highlightedKey } = input.route;
    if (scopeChanged) {
      this.#activeSessionKey = highlightedKey;
      this.#revealedPaths.clear();
    } else {
      this.#select(highlightedKey);
    }
    if (scopeChanged && !this.#restoredPending) {
      this.#modes.clear();
    }
    this.#restoredPending = false;
    const reveal = (row: SidebarRecentSession): boolean => {
      if (row.key === highlightedKey) {
        return true;
      }
      if (!row.children.some(reveal)) {
        return false;
      }
      if (this.revealOnce("session:" + row.key) && !this.isExpanded(row.key)) {
        this.#modes.set(row.key, "revealed");
      }
      return true;
    };
    const selected = input.rows.find(reveal);
    const referenced = input.referencedRows?.find(reveal);
    this.selectedRootKey = selected?.key ?? referenced?.key ?? null;
  }

  /**
   * Records a switch to a highlighted row that is already a visible root, which needs no
   * pass: nothing to reveal, and the row is its own selected root.
   */
  selectRoot(key: string | null): void {
    this.#select(key);
    this.selectedRootKey = key;
  }

  #select(key: string | null): void {
    if (this.#activeSessionKey !== key) {
      this.#activeSessionKey = key;
      this.#revealedPaths.clear();
    }
  }

  revealOnce(key: string): boolean {
    if (this.#revealedPaths.has(key)) {
      return false;
    }
    this.#revealedPaths.add(key);
    return true;
  }

  keys(): string[] {
    return [...this.#modes.keys()];
  }

  delete(key: string): void {
    this.#modes.delete(key);
  }

  isExpanded(key: string, cachedSelectedPath = false): boolean {
    const mode = this.#modes.get(key);
    return cachedSelectedPath || (mode !== undefined && mode !== "collapsed-by-user");
  }

  isFullyShown(key: string): boolean {
    return this.#modes.get(key) === "expanded-fully";
  }

  capture(key: string): SidebarExpansionMode | undefined {
    const mode = this.#modes.get(key);
    return mode === "revealed" ? undefined : mode;
  }

  restore(
    rows: readonly { key: string; childrenDisplayMode?: SidebarExpansionMode | "expanded" }[],
  ): void {
    this.#revealedPaths.clear();
    this.#modes.clear();
    // Cached rows get no pass, so a root selected before them would stay and reopen its group.
    this.selectedRootKey = null;
    for (const { key, childrenDisplayMode: mode } of rows) {
      if (mode !== undefined && mode !== "expanded") {
        this.#modes.set(key, mode);
      }
    }
    this.#restoredPending = this.#modes.size > 0;
    this.onChange();
  }

  toggle(key: string): { expanded: boolean } {
    this.onChange();
    if (this.isExpanded(key)) {
      this.#modes.set(key, "collapsed-by-user");
      return { expanded: false };
    }
    this.#modes.set(key, "expanded-by-user");
    return { expanded: true };
  }

  showMore(key: string): void {
    if (this.isExpanded(key)) {
      this.#modes.set(key, "expanded-fully");
      this.onChange();
    }
  }
}
