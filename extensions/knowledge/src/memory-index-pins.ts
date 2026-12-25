const MAX_PINNED_INDEXES = 512;
type PinnedIndex = { vaultId: string; text: string; ids: string[] };
export const pinnedIndexes = new Map<string, PinnedIndex>();

export function dropWithdrawnMemoryIndexPins(vaultId: string, id: string): void {
  for (const [key, index] of pinnedIndexes) {
    if (index.vaultId === vaultId && index.ids.includes(id)) {
      pinnedIndexes.delete(key);
    }
  }
}

export function pinIndex(key: string, index: PinnedIndex): void {
  pinnedIndexes.set(key, index);
  if (pinnedIndexes.size > MAX_PINNED_INDEXES) {
    pinnedIndexes.delete(pinnedIndexes.keys().next().value!);
  }
}
