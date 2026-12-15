import type { GatewaySessionRow } from "../api/types.ts";
import {
  isSubagentSessionKey,
  normalizeDefaultMainSessionAliasForUi,
} from "../lib/sessions/session-key.ts";
import { collectSidebarSessionChildKeys } from "./app-sidebar-session-parent.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";

export function sidebarSessionHasArchiveDescendants(
  session: Pick<SidebarRecentSession, "childSessionKeys" | "childLoadParentKeys">,
): boolean {
  return session.childSessionKeys.length > 0 || (session.childLoadParentKeys?.length ?? 0) > 0;
}

export function hasSessionArchiveDescendants(
  root: GatewaySessionRow,
  knownRows: readonly GatewaySessionRow[],
): boolean {
  if (isSubagentSessionKey(root.key)) {
    return false;
  }
  const rowsByKey = new Map(knownRows.map((row) => [row.key, row]));
  rowsByKey.set(root.key, root);
  const children = collectSidebarSessionChildKeys(rowsByKey, new Set());
  const childrenOf = (key: string) =>
    children.get(normalizeDefaultMainSessionAliasForUi(key)) ?? [];
  const pending = [...childrenOf(root.key)];
  const visited = new Set<string>([root.key]);
  for (const key of pending) {
    if (visited.has(key)) {
      continue;
    }
    visited.add(key);
    const row = rowsByKey.get(key);
    if (row?.archived) {
      continue;
    }
    if (!isSubagentSessionKey(key)) {
      if (!row?.sidebarRoot && !row?.category?.trim()) {
        return true;
      }
    } else if (!row) {
      return true;
    } else {
      pending.push(...childrenOf(row.key));
    }
  }
  return false;
}
