/** Ordered, ref-owned row registry for Solid rosters that need to pass
 *  surviving-row targets to focus handoff. Each keyed `<For>` item registers
 *  its native DOM via a Solid ref callback at render time; the owner then
 *  consumes the ordered HTMLElement[] for preparation before mutation.
 *
 *  Mirror of chat-transcript-row-refs.ts — simplified because roster rows
 *  do not need ResizeObserver geometry coupling, but keep the by-key +
 *  insertion-order semantics for batch-removal indexing stability. */

export interface RosterRowEntry {
  /** The row DOM itself — focus handoff scans neighbors among these. */
  row: HTMLElement;
  /** The primary focusable descendant; null if the row owns focus directly. */
  link: HTMLElement | null;
}

export class RosterRowRefs {
  private readonly byKey = new Map<string, RosterRowEntry>();
  private readonly order: string[] = [];

  /** Solid ref callback factory for a keyed `<For>` item.
   *  Returns (element?: HTMLElement) => void — the callback form Solid 2 uses:
   *  when element is a real HTMLDivElement/HTMLTableRowElement, register;
   *  when undefined (unmount), clean up. */
  register(key: string, entry: RosterRowEntry | null | undefined): void {
    if (!entry || !(entry.row instanceof HTMLElement)) {
      if (this.byKey.has(key)) {
        this.byKey.delete(key);
        const idx = this.order.indexOf(key);
        if (idx >= 0) this.order.splice(idx, 1);
      }
      return;
    }
    if (!this.byKey.has(key)) this.order.push(key);
    this.byKey.set(key, entry);
  }

  /** Ordered connected row refs. The caller passes this to the focus-handoff
   *  helper which then finds the surviving neighbor by index scan. Rows that
   *  have unmounted (not re-registered) are silently skipped. */
  orderedRows(): readonly HTMLElement[] {
    return this.order
      .map((key) => this.byKey.get(key))
      .filter((entry): entry is RosterRowEntry => Boolean(entry))
      .map((entry) => entry.row);
  }

  /** Look up the focusable descendant registered for this row. The focus-handoff
   *  helper calls this when it needs to target a row's primary control rather
   *  than the row container itself. */
  linkFor(row: HTMLElement): HTMLElement | null {
    for (const entry of this.byKey.values()) {
      if (entry.row === row) return entry.link;
    }
    return null;
  }

  /** Direct by-key lookup. Useful when the caller already knows the session key. */
  rowForKey(key: string): HTMLElement | null {
    return this.byKey.get(key)?.row ?? null;
  }

  /** Prune stale registrations — e.g. after a section collapse that unmounts rows
   *  without going through the normal ref teardown. */
  clear(): void {
    this.byKey.clear();
    this.order.length = 0;
  }
}
