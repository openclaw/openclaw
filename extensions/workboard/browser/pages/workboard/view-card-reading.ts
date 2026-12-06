import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { WorkboardUiState } from "../../lib/workboard/types.ts";

type ReadingTab = WorkboardUiState["detailTab"];
const slot = "card-reading-position";

// One bookmark per browser tab and authenticated plugin account. It never opens a card.
export function cardReadingPosition(
  getStorage: (() => ControlUiHost["recoveryStorage"]) | undefined,
  scope: string,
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
  return {
    tab: typeof saved?.tab === "string" ? saved.tab : undefined,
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
        if (saved.tab === tab && typeof saved.top === "number") {
          body.scrollTop = saved.top;
        }
        saved = undefined;
      }
      const next = JSON.stringify({
        scope,
        tab,
        top: body.scrollTop,
        status,
        column: column?.scrollTop,
        left: board?.scrollLeft,
      });
      if (next !== previous) {
        try {
          storage.setItem(slot, next);
          previous = next;
        } catch {
          storage = undefined;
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
