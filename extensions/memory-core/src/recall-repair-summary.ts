export function formatRecallRepairDetails(repair: {
  removedInvalidEntries: number;
  removedDanglingEntries?: number;
  removedOverflowEntries?: number;
}): string {
  const removedOverflowEntries = repair.removedOverflowEntries ?? 0;
  return [
    repair.removedInvalidEntries > 0 ? `-${repair.removedInvalidEntries} invalid` : null,
    (repair.removedDanglingEntries ?? 0) > 0 ? `-${repair.removedDanglingEntries} dangling` : null,
    removedOverflowEntries > 0 ? `-${removedOverflowEntries} overflow` : null,
  ]
    .filter(Boolean)
    .join(", ");
}
