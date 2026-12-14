import type { Range, Virtualizer } from "@tanstack/virtual-core";

export function commitTranscriptRows(
  virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
  keys: readonly string[],
  headerDelta: number,
  rangeExtractor: (range: Range) => number[],
): void {
  const previous =
    virtualizer.scrollOffset === 0 &&
    keys.length > virtualizer.options.count &&
    virtualizer.options.count > 0
      ? virtualizer.getVirtualItems()
      : undefined;
  virtualizer.setOptions({
    ...virtualizer.options,
    anchorTo: "end",
    count: keys.length,
    getItemKey: (index) => keys[index]!,
    rangeExtractor,
    scrollMargin: virtualizer.options.scrollMargin + headerDelta,
  });
  virtualizer.setOptions({ ...virtualizer.options, anchorTo: "start" });
  if (previous && virtualizer.scrollOffset === 0) {
    for (const row of previous) {
      const index = keys.indexOf(String(row.key));
      if (index >= 0) {
        const anchor = virtualizer.measurementsCache[index];
        if (anchor?.key === row.key) {
          virtualizer.scrollOffset = Math.max(0, anchor.start - row.start);
        }
        break;
      }
    }
  }
}

export function reconcileTranscriptHeaderMargin(
  virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
  headerHeight: number,
  appliedHeaderHeight: number,
  readerOwned: boolean,
): number {
  if (headerHeight === appliedHeaderHeight) {
    return appliedHeaderHeight;
  }
  const delta = headerHeight - appliedHeaderHeight;
  virtualizer.setOptions({
    ...virtualizer.options,
    scrollMargin: virtualizer.options.scrollMargin + delta,
  });
  const offset = virtualizer.scrollOffset;
  const next = offset === null ? null : Math.max(0, offset + delta);
  if (next !== null && next !== offset) {
    virtualizer.scrollOffset = next;
    if (!readerOwned) {
      virtualizer.scrollToOffset(next);
    }
  }
  return headerHeight;
}
