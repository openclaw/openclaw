import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { SessionsListResult } from "../api/types.ts";
import { compareSessionRowsByActivity } from "../lib/sessions/navigation.ts";
import type { SidebarSessionSortMode } from "./app-sidebar-session-types.ts";
type SessionRow = SessionsListResult["sessions"][number];
type SidebarSessionSortOptions = {
  sortMode: SidebarSessionSortMode;
  owners: SessionsListResult["owners"];
  createdOrder: ReadonlyMap<string, number>;
};

export function createSidebarSessionRowsComparator(
  readOptions: () => SidebarSessionSortOptions,
): (a: SessionRow, b: SessionRow) => number {
  let options: SidebarSessionSortOptions | undefined;
  let ownerLabels: Map<string, string | undefined> | undefined;
  return (a, b) => {
    const input = (options ??= readOptions());
    if (input.sortMode !== "people") {
      return input.sortMode === "updated"
        ? compareSessionRowsByActivity(a, b)
        : compareSidebarSessionRowsByCreatedAt(a, b, input.createdOrder);
    }
    const ownerA = a.owner?.actor;
    const ownerB = b.owner?.actor;
    const idA = ownerA?.id?.trim() ?? "";
    const idB = ownerB?.id?.trim() ?? "";
    if (idA !== idB) {
      if (!ownerLabels) {
        ownerLabels = new Map();
        for (const owner of input.owners ?? []) {
          if (!ownerLabels.has(owner.id)) {
            ownerLabels.set(owner.id, owner.label?.trim());
          }
        }
      }
      const labelA = ownerLabels.get(idA) || ownerA?.label?.trim() || idA;
      const labelB = ownerLabels.get(idB) || ownerB?.label?.trim() || idB;
      const byOwner = labelA.localeCompare(labelB) || idA.localeCompare(idB);
      if (byOwner !== 0) {
        return byOwner;
      }
    }
    return compareSidebarSessionRowsByCreatedAt(a, b, input.createdOrder);
  };
}

function compareSidebarSessionRowsByCreatedAt(
  a: SessionRow,
  b: SessionRow,
  createdOrder: ReadonlyMap<string, number>,
): number {
  const createdAtA = asNonNegativeFiniteNumber(a.createdAt) ?? null;
  const createdAtB = asNonNegativeFiniteNumber(b.createdAt) ?? null;
  if (createdAtA !== null || createdAtB !== null) {
    if (createdAtA === null) {
      return 1;
    }
    if (createdAtB === null) {
      return -1;
    }
    const byCreatedAt = createdAtB - createdAtA;
    if (byCreatedAt !== 0) {
      return byCreatedAt;
    }
  }
  const byObservedOrder =
    (createdOrder.get(a.key) ?? Number.MAX_SAFE_INTEGER) -
    (createdOrder.get(b.key) ?? Number.MAX_SAFE_INTEGER);
  return byObservedOrder || a.key.localeCompare(b.key);
}
