import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { WorkboardUiState } from "../../lib/workboard/types.ts";

type ReadingTab = WorkboardUiState["detailTab"];
const slot = "card-reading-position";

// One bookmark per browser tab and authenticated plugin account. It never opens a card.
export function cardReadingPosition(
  getStorage: (() => ControlUiHost["recoveryStorage"]) | undefined,
  scope: string,
  state: WorkboardUiState,
) {
  let storage: ControlUiHost["recoveryStorage"];
  let saved: Record<string, unknown> | undefined;
  let previous: string | null = null;
  try {
    storage = getStorage?.();
    previous = storage?.getItem(slot) ?? null;
    const value: unknown = previous && JSON.parse(previous);
    if (isRecord(value) && value.scope === scope) {
      saved = value;
    }
  } catch {
    // Browser storage is optional and a retired view cannot read a new account's bookmark.
  }
  const savedTab = saved?.tab;
  if (
    savedTab === "overview" ||
    savedTab === "activity" ||
    savedTab === "details" ||
    savedTab === "session"
  ) {
    state.detailTab = savedTab;
  }
  let top = typeof saved?.top === "number" ? saved.top : undefined;
  let clamped: number | undefined;
  let writeFailed = false;
  return {
    update(body: HTMLElement, row: HTMLElement | undefined, tab: ReadingTab, status: string) {
      if (!storage || !body.isConnected || !body.clientHeight) {
        return;
      }
      const column = row?.closest<HTMLElement>(".workboard-column__cards");
      const board = column?.closest<HTMLElement>(".workboard-board");
      if (saved) {
        // Native scroll setters clamp to the current layout, including negative RTL scrollLeft.
        if (board && typeof saved.left === "number") {
          board.scrollLeft = saved.left;
        }
        if (column && saved.status === status && typeof saved.column === "number") {
          column.scrollTop = saved.column;
        }
        saved = undefined;
      }
      if (tab !== savedTab || (clamped !== undefined && clamped !== body.scrollTop)) {
        top = undefined;
      }
      if (top !== undefined) {
        body.scrollTop = top;
        clamped = body.scrollTop;
        // Session history can arrive after the drawer. Only follow its growth until the reader moves.
        if (tab !== "session" || clamped >= top - 1) {
          top = undefined;
        }
      }
      const next = JSON.stringify({
        scope,
        tab,
        top: body.scrollTop,
        status,
        column: column?.scrollTop,
        left: board?.scrollLeft,
      });
      if (!writeFailed && next !== previous) {
        try {
          storage.setItem(slot, next);
          previous = next;
        } catch {
          writeFailed = true;
        }
      }
    },
    clear() {
      try {
        storage?.removeItem(slot);
      } catch {
        // Dismissal still works if browser storage is unavailable.
      }
      storage = undefined;
    },
  };
}
