import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { WorkboardUiState } from "../../lib/workboard/types.ts";

type ReadingTab = WorkboardUiState["detailTab"];
const slot = "card-reading-position";
type Bookmark = { saved: string | null | undefined; pending: string | null | undefined };
const bookmarks = new WeakMap<object, Bookmark>();

function bookmarkOf(owner: object): Bookmark {
  let bookmark = bookmarks.get(owner);
  if (!bookmark) {
    bookmark = { saved: undefined, pending: undefined };
    bookmarks.set(owner, bookmark);
  }
  return bookmark;
}

export function settleWorkboardBookmark(
  owner: object,
  storage: ControlUiHost["recoveryStorage"],
): void {
  const bookmark = bookmarks.get(owner);
  if (!storage || !bookmark || bookmark.pending === undefined) {
    return;
  }
  try {
    if (bookmark.pending === null) {
      storage.removeItem(slot);
    } else {
      storage.setItem(slot, bookmark.pending);
    }
    bookmark.saved = bookmark.pending;
    bookmark.pending = undefined;
  } catch {}
}
export function cardReadingPosition(
  getStorage: (() => ControlUiHost["recoveryStorage"]) | undefined,
  scope: string,
  state: WorkboardUiState,
  owner: object,
) {
  const bookmark = bookmarkOf(owner);
  let storage: ControlUiHost["recoveryStorage"];
  let saved: Record<string, unknown> | undefined;
  try {
    storage = getStorage?.();
    settleWorkboardBookmark(owner, storage);
    const previous = storage ? storage.getItem(slot) : null;
    if (storage) {
      bookmark.saved = previous;
    }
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
  let openedOffline = !storage;
  let offlineDefault: string | undefined;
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
      if (openedOffline) {
        const chosen = `${tab}:${body.scrollTop}`;
        offlineDefault ??= chosen;
        if (chosen === offlineDefault) {
          return;
        }
        openedOffline = false;
      }
      const current = bookmark.pending === undefined ? bookmark.saved : bookmark.pending;
      if (writeFailed || next === current) {
        return;
      }
      const target = currentStorage();
      if (!target) {
        bookmark.pending = next;
        return;
      }
      try {
        target.setItem(slot, next);
        bookmark.saved = next;
        bookmark.pending = undefined;
      } catch {
        writeFailed = true;
      }
    },
    clear() {
      const target = currentStorage();
      if (!target) {
        bookmark.pending = null;
      }
      try {
        if (target) {
          target.removeItem(slot);
          bookmark.saved = null;
          bookmark.pending = undefined;
        }
      } catch {}
      storage = undefined;
    },
  };
}
