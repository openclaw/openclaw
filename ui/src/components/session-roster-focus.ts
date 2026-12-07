import { focusProgrammatically } from "../lib/programmatic-focus.ts";

const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";

/**
 * A confirmed roster removal unmounts the row whose menu dispatched it, so the
 * menu's return-target focus lands on the body. Capture the mutation origin
 * before dispatch, then call the returned handoff once the mutation settles:
 * focus moves to the next surviving row, the previous row, or a stable roster
 * control. The handoff only fires when the origin actually left the document
 * and focus fell to the body — cancelled, failed, and no-op mutations keep
 * their row (and its focus), and Undo restores rows without stealing focus
 * back.
 *
 * The helper performs zero DOM queries — it owns no roster knowledge. The
 * caller hands us:
 *   - the specific row whose menu triggered the mutation (may already be
 *     detached when the handoff runs);
 *   - every other visible row in roster order as it was BEFORE dispatch
 *     (batch removals are handled correctly because successors/predecessors
 *     are chosen from this pre-removal snapshot by isConnected, not post-removal
 *     array index);
 *   - an optional focusTarget mapper and a final fallback.
 */
export interface RosterFocusHandoffOptions {
  /** The row element that owns the menu trigger, or null if we cannot find it. */
  row: HTMLElement | null;
  /** All currently visible rows in roster order BEFORE dispatch — include `row`. */
  rows: readonly HTMLElement[];
  /** Optional: map each surviving row to the focusable descendant inside it. */
  focusTarget?: (row: HTMLElement) => HTMLElement | null;
  /** Stable roster control to focus when NO rows survive (empty-list fallback). */
  fallback: () => HTMLElement | null;
}

export function prepareRosterFocusHandoff(opts: RosterFocusHandoffOptions): (() => void) | null {
  const { row, rows, focusTarget, fallback } = opts;
  if (!row || rows.length === 0) {
    return null;
  }
  const index = rows.indexOf(row);
  if (index < 0) {
    return null;
  }

  return () => {
    // Let the removal render before reading which rows survived.
    queueMicrotask(() => {
      // Bail paths — do not steal focus.
      if (row.isConnected || document.activeElement !== document.body) {
        return;
      }
      // P2-A fix: scan the pre-removal snapshot for the first row that is
      // still attached after dispatch — first successor, then predecessor.
      const successor = rows.slice(index + 1).find((r) => r.isConnected);
      const predecessor = rows
        .slice(0, index)
        .reverse()
        .find((r) => r.isConnected);
      const survivingNeighbor = successor ?? predecessor;

      const target = survivingNeighbor
        ? (focusTarget?.(survivingNeighbor) ?? survivingNeighbor)
        : fallback();
      if (!target?.isConnected) {
        return;
      }
      if (!target.matches(FOCUSABLE)) {
        target.tabIndex = -1;
      }
      focusProgrammatically(target, { preventScroll: true });
    });
  };
}
