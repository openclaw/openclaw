import type { GatewaySessionRow } from "../../api/types.ts";
import { compareSessionRowsByUpdatedAt } from "./navigation.ts";
import { isUiGlobalSessionKey, normalizeDefaultMainSessionAliasForUi } from "./session-key.ts";

type Rows = readonly GatewaySessionRow[];
type WindowIndex = {
  byKey: Map<string, GatewaySessionRow[]>;
  parents: Map<string, Set<GatewaySessionRow>>;
  globals: Set<GatewaySessionRow>;
  ordered: boolean;
};

const windows = new WeakMap<Rows, WindowIndex>();
const emptyRows: Rows = [];

function indexLinks(index: WindowIndex, row: GatewaySessionRow, remove = false) {
  if (row.kind === "global") {
    if (remove) {
      index.globals.delete(row);
    } else {
      index.globals.add(row);
    }
  }
  if (!row.childSessions && !row.sidebarMoves) {
    return;
  }
  for (const links of [row.childSessions, row.sidebarMoves?.added]) {
    if (!links) {
      continue;
    }
    for (const child of links) {
      const key = normalizeDefaultMainSessionAliasForUi(child);
      const parents = index.parents.get(key);
      if (remove) {
        parents?.delete(row);
        if (!parents?.size) {
          index.parents.delete(key);
        }
      } else if (parents) {
        parents.add(row);
      } else {
        index.parents.set(key, new Set([row]));
      }
    }
  }
}

export function sessionWindowIndex(rows: Rows): WindowIndex {
  const held = windows.get(rows);
  if (held) {
    return held;
  }
  const index: WindowIndex = {
    byKey: new Map(),
    parents: new Map(),
    globals: new Set(),
    ordered: true,
  };
  let previous: GatewaySessionRow | undefined;
  for (const row of rows) {
    const normalized = normalizeDefaultMainSessionAliasForUi(row.key);
    const bucket = index.byKey.get(normalized);
    if (bucket) {
      bucket.push(row);
    } else {
      index.byKey.set(normalized, [row]);
    }
    if (previous && index.ordered && compareSessionRowsByUpdatedAt(previous, row) > 0) {
      index.ordered = false;
    }
    indexLinks(index, row);
    previous = row;
  }
  windows.set(rows, index);
  return index;
}

export function sessionCandidates(rows: Rows, key: string): Rows {
  const index = sessionWindowIndex(rows);
  const candidates = index.byKey.get(normalizeDefaultMainSessionAliasForUi(key));
  if (!isUiGlobalSessionKey(key) || !index.globals.size) {
    return candidates ?? emptyRows;
  }
  if (index.globals.size === 1 && !candidates) {
    return [...index.globals];
  }
  return rows.filter((row) => index.globals.has(row) || candidates?.includes(row));
}

export function replaceWindowRow(
  rows: Rows,
  existing: GatewaySessionRow,
  row: GatewaySessionRow | undefined,
  deleteOnly = false,
): GatewaySessionRow[] {
  const index = sessionWindowIndex(rows);
  const key = normalizeDefaultMainSessionAliasForUi(existing.key);
  const bucket = index.byKey.get(key)!;
  if (bucket.length !== 1 || (row && !index.ordered)) {
    const next = rows.filter((candidate) =>
      deleteOnly ? candidate !== existing : candidate.key !== existing.key,
    );
    if (row) {
      next.push(row);
      next.sort(compareSessionRowsByUpdatedAt);
    }
    return next;
  }
  const position = rows.indexOf(existing);
  const before = rows[position - 1];
  const after = rows[position + 1];
  const fits =
    !row ||
    ((!before || compareSessionRowsByUpdatedAt(before, row) <= 0) &&
      (!after || compareSessionRowsByUpdatedAt(row, after) <= 0));
  let next: GatewaySessionRow[];
  if (row && fits) {
    next = rows.with(position, row);
  } else {
    next = rows.toSpliced(position, 1);
    if (row) {
      let low = 0;
      let high = next.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (compareSessionRowsByUpdatedAt(next[mid]!, row) <= 0) {
          low = mid + 1;
        } else {
          high = mid;
        }
      }
      next.splice(low, 0, row);
    }
  }
  windows.delete(rows);
  indexLinks(index, existing, true);
  if (row) {
    bucket[0] = row;
    indexLinks(index, row);
  } else {
    index.byKey.delete(key);
  }
  windows.set(next, index);
  return next;
}

export function projectSessionWindow(
  rows: GatewaySessionRow[],
  keys: ReadonlySet<string>,
  project: (row: GatewaySessionRow) => GatewaySessionRow,
): GatewaySessionRow[] {
  const index = sessionWindowIndex(rows);
  let next = rows;
  for (const key of keys) {
    const candidates = index.byKey.get(key);
    if (!candidates) {
      continue;
    }
    for (const [offset, row] of candidates.entries()) {
      const projected = project(row);
      if (projected === row) {
        continue;
      }
      if (next === rows) {
        next = rows.slice();
        windows.delete(rows);
      }
      const position = rows.indexOf(row);
      next[position] = projected;
      candidates[offset] = projected;
      indexLinks(index, row, true);
      indexLinks(index, projected);
      if (compareSessionRowsByUpdatedAt(row, projected) !== 0) {
        index.ordered =
          index.ordered &&
          (!position || compareSessionRowsByUpdatedAt(next[position - 1]!, projected) <= 0) &&
          (position === next.length - 1 ||
            compareSessionRowsByUpdatedAt(projected, next[position + 1]!) <= 0);
      }
    }
  }
  if (next !== rows) {
    windows.set(next, index);
  }
  return next;
}
