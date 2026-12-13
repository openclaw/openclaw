import type { Range, Virtualizer } from "@tanstack/virtual-core";

export function commitTranscriptRows(
  virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
  keys: readonly string[],
  headerDelta: number,
  rangeExtractor: (range: Range) => number[],
): void {
  virtualizer.setOptions({
    ...virtualizer.options,
    anchorTo: "end",
    count: keys.length,
    getItemKey: (index) => keys[index]!,
    rangeExtractor,
    scrollMargin: virtualizer.options.scrollMargin + headerDelta,
  });
  virtualizer.setOptions({ ...virtualizer.options, anchorTo: "start" });
}

export function reconcileTranscriptHeaderMargin(
  virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
  headerHeight: number,
  appliedHeaderHeight: number,
  isReaderOwned: () => boolean,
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
    if (!isReaderOwned()) {
      virtualizer.scrollToOffset(next);
    }
  }
  return headerHeight;
}
