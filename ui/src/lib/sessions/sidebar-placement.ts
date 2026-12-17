import { isSubagentSessionKey, resolveUiSessionNavigationParentKey } from "./session-key.ts";

export function resolveUiSessionPlacementParentKey(
  row?: {
    sidebarRoot?: boolean;
    sidebarParentHidden?: boolean;
    sidebarParentKey?: string | null;
    parentSessionKey?: string | null;
    spawnedBy?: string | null;
  } | null,
) {
  return row?.sidebarRoot || row?.sidebarParentHidden
    ? undefined
    : (row?.sidebarParentKey ?? resolveUiSessionNavigationParentKey(row));
}

export function sidebarChildren(row: {
  childSessions?: readonly string[];
  sidebarMoves?: { added: readonly string[]; removed: readonly string[] };
}) {
  const moves = row.sidebarMoves;
  if (!moves) {
    return row.childSessions ?? [];
  }
  const keys = new Set(row.childSessions);
  for (const key of moves.removed) {
    keys.delete(key);
  }
  for (const key of moves.added) {
    keys.add(key);
  }
  return [...keys];
}

export function canPromoteSidebarSession(
  row: {
    key: string;
    sidebarRoot?: boolean;
    sidebarParentHidden?: boolean;
    sidebarParentKey?: string;
    isChild?: boolean;
    hasSidebarParent?: boolean;
  },
  nested = row.isChild || row.hasSidebarParent,
) {
  return (
    !row.sidebarRoot &&
    !isSubagentSessionKey(row.key) &&
    Boolean(nested || row.sidebarParentKey || row.sidebarParentHidden)
  );
}
