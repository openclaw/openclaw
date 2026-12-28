import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { WorkboardUiState } from "../../lib/workboard/types.ts";

type ReadingTab = WorkboardUiState["detailTab"];
const slot = "card-reading-position";
const pendingClears = new WeakSet<object>();

export function settleWorkboardDismissal(
  owner: object,
  storage: ControlUiHost["recoveryStorage"],
): void {
  if (!storage || !pendingClears.has(owner)) {
    return;
  }
  try {
    storage.removeItem(slot);
    pendingClears.delete(owner);
  } catch {}
}
export function cardReadingPosition(
  getStorage: (() => ControlUiHost["recoveryStorage"]) | undefined,
  scope: string,
  state: WorkboardUiState,
  owner: object,
) {
  let storage: ControlUiHost["recoveryStorage"];
  let saved: Record<string, unknown> | undefined;
  let previous: string | null = null;
  try {
    storage = getStorage?.();
    settleWorkboardDismissal(owner, storage);
    previous = storage?.getItem(slot) ?? null;
    const value: unknown = previous && JSON.parse(previous);
    if (isRecord(value) && value.scope === scope) {
      saved = value;
    }
  } catch {}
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
  const currentStorage = () => {
    try {
      storage?.assertCurrent();
    } catch {
      storage = undefined;
    }
    storage ??= getStorage?.() ?? undefined;
    return storage;
  };
  return {
    update(body: HTMLElement, row: HTMLElement | undefined, tab: ReadingTab, status: string) {
      if (!body.isConnected || !body.clientHeight) {
        return;
      }
      const column = row?.closest<HTMLElement>(".workboard-column__cards");
      const board = column?.closest<HTMLElement>(".workboard-board");
      if (saved) {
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
      const target = !writeFailed && next !== previous ? currentStorage() : undefined;
      if (target) {
        try {
          target.setItem(slot, next);
          previous = next;
          pendingClears.delete(owner);
        } catch {
          writeFailed = true;
        }
      }
    },
    clear() {
      const target = currentStorage();
      if (!target) {
        pendingClears.add(owner);
      }
      try {
        target?.removeItem(slot);
      } catch {}
      storage = undefined;
    },
  };
}
