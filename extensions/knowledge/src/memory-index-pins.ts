const MAX_PINNED_INDEXES = 512;
type PinnedIndex = { binding: string; asOf: number; text?: string };
export const pinnedIndexes = new Map<string, PinnedIndex>();
const withdrawals = new Map<string, number>();

export function indexWithdrawalCount(binding: string): number {
  return withdrawals.get(binding) ?? 0;
}

export function observeIndexWithdrawals(binding: string, count: number): void {
  if (count <= indexWithdrawalCount(binding)) {
    return;
  }
  withdrawals.set(binding, count);
  for (const index of pinnedIndexes.values()) {
    if (index.binding === binding) {
      index.text = undefined;
    }
  }
}

export function pinIndex(key: string, index: PinnedIndex): void {
  pinnedIndexes.set(key, index);
  if (pinnedIndexes.size > MAX_PINNED_INDEXES) {
    pinnedIndexes.delete(pinnedIndexes.keys().next().value!);
  }
}
