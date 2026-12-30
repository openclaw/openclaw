import { measureElement, type Virtualizer } from "@tanstack/virtual-core";
import {
  captureChatSessionScrollPosition,
  type ChatSessionScrollPosition,
  type TranscriptViewportMeasurement,
} from "./chat-transcript-scroll-events.ts";

export const POSITION_RAIL_MARKER_HEIGHT = 10;
const POSITION_RAIL_MARKER_OVERSCAN = 6;

export function positionRailWindowIndexes(
  count: number,
  markerIndexes: ReadonlyMap<string, number>,
  offset: number,
  height: number,
  ...retainedIds: readonly (string | null | undefined)[]
): number[] {
  const start = Math.max(
    0,
    Math.floor(offset / POSITION_RAIL_MARKER_HEIGHT) - POSITION_RAIL_MARKER_OVERSCAN,
  );
  const end = Math.min(
    count,
    Math.ceil((offset + height) / POSITION_RAIL_MARKER_HEIGHT) + POSITION_RAIL_MARKER_OVERSCAN,
  );
  const indexes = new Set<number>();
  for (let index = start; index < end; index++) {
    indexes.add(index);
  }
  for (const id of retainedIds) {
    const index = id ? markerIndexes.get(id) : undefined;
    if (index !== undefined) {
      indexes.add(index);
    }
  }
  return [...indexes].toSorted((left, right) => left - right);
}

export type PositionRailReaderState = {
  viewport?: ChatSessionScrollPosition & { height: number };
  resizeTarget?: { offset: number; atEnd: boolean };
  followingResize: boolean;
  followActive: boolean;
};

export function resolvePositionRailReaderViewport(
  previous: PositionRailReaderState,
  measured: TranscriptViewportMeasurement,
  focused: boolean,
): { state: PositionRailReaderState; scheduleLayout: boolean } {
  const viewport = {
    height: measured.clientHeight,
    ...captureChatSessionScrollPosition(measured),
  };
  const state = { ...previous, viewport };
  let scheduleLayout = false;
  if (previous.viewport && viewport.height !== previous.viewport.height) {
    state.followingResize = true;
    state.followActive ||= focused;
    scheduleLayout ||= state.followActive;
    const atEnd = state.resizeTarget?.atEnd || previous.viewport.anchorToEnd;
    const maxOffset = Math.max(0, measured.scrollHeight - viewport.height);
    state.resizeTarget = {
      offset: atEnd ? maxOffset : Math.min(previous.viewport.scrollTop, maxOffset),
      atEnd,
    };
  }
  if (previous.viewport && viewport.scrollTop !== previous.viewport.scrollTop) {
    const target = state.resizeTarget?.offset;
    const compensating =
      target !== undefined &&
      (Math.abs(viewport.scrollTop - target) <= 1 ||
        (viewport.scrollTop >= Math.min(previous.viewport.scrollTop, target) &&
          viewport.scrollTop <= Math.max(previous.viewport.scrollTop, target)));
    if (!compensating) {
      if (state.followingResize) {
        state.followActive = true;
        scheduleLayout = true;
      }
      state.followingResize = false;
      state.resizeTarget = undefined;
    }
  }
  return { state, scheduleLayout };
}

export function resolveTranscriptScrollMargin(
  scrollElement: Element | null,
  headerHeight: number,
): number {
  const margin =
    scrollElement instanceof HTMLElement && typeof getComputedStyle === "function"
      ? Number.parseFloat(
          scrollElement.style.paddingTop || getComputedStyle(scrollElement).paddingTop,
        )
      : 0;
  return (Number.isFinite(margin) ? margin : 0) + headerHeight;
}

export function syncScrollMargin(
  virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
  scrollMargin: number,
): void {
  if (scrollMargin === virtualizer.options.scrollMargin) {
    return;
  }
  virtualizer.setOptions({
    ...virtualizer.options,
    scrollMargin,
  });
}

export function initialTranscriptRect() {
  return {
    width: typeof window === "undefined" ? 0 : window.innerWidth,
    height: typeof window === "undefined" ? 0 : window.innerHeight,
  };
}

export function isTranscriptRangeCommitted(
  inner: HTMLElement | null,
  virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
): boolean {
  return virtualizer.getVirtualItems().every((row) => {
    const node = virtualizer.elementsCache.get(row.key);
    return (
      node !== undefined &&
      inner?.contains(node) === true &&
      (node.dataset.streamingRow === "true" ||
        Math.abs(Number.parseFloat(node.dataset.rowSize ?? "") - row.size) < 1)
    );
  });
}

// Chromium and WebKit keep at least this much rastered beyond the visible rect while scrolling.
const PAINTED_MARGIN_DEVICE_PX = 128;

export type TranscriptStickyElements = {
  readonly columnElement?: HTMLElement;
  readonly layerElement?: HTMLElement;
};

export function stickTranscriptBlock(
  viewport: HTMLElement,
  { columnElement: column, layerElement: layer }: TranscriptStickyElements,
): void {
  const block = layer?.firstElementChild;
  if (!layer || !column || !(block instanceof HTMLElement)) {
    return;
  }
  const { clientHeight } = viewport;
  const start = block.offsetTop;
  const end = start + block.offsetHeight;
  const first = start > 0 ? start : -column.offsetTop - clientHeight;
  const last = end < layer.offsetHeight - 1 ? end : end + clientHeight;
  const visible = viewport.getBoundingClientRect().top - column.getBoundingClientRect().top;
  const margin = PAINTED_MARGIN_DEVICE_PX / devicePixelRatio;
  const top = Math.max(first, visible - margin);
  const bottom = Math.min(last, visible + clientHeight + margin);
  layer.style.top = `min(0px, calc(100% - ${bottom}px))`;
  layer.style.bottom = `min(0px, calc(100% - ${layer.offsetHeight - top}px))`;
}

export function transcriptViewportTop(
  viewport: HTMLElement,
  { columnElement: column, layerElement: layer }: TranscriptStickyElements,
): number {
  const { top } = viewport.getBoundingClientRect();
  return layer && column
    ? top + layer.getBoundingClientRect().top - column.getBoundingClientRect().top
    : top;
}

export function transcriptRowLayoutHeight(row: HTMLElement): number {
  const height = Number.parseFloat(getComputedStyle(row).height);
  return Number.isFinite(height) ? height : row.offsetHeight;
}

export function readConnectedTranscriptRows(
  scrollElement: HTMLDivElement | null,
  virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
  rowElements: Iterable<HTMLElement>,
): (() => boolean) | null {
  const rect = scrollElement?.getBoundingClientRect();
  if (
    !scrollElement ||
    virtualizer.scrollElement !== scrollElement ||
    !rect?.width ||
    !rect.height
  ) {
    return null;
  }
  const measurements: Array<{ index: number; height: number }> = [];
  for (const row of rowElements) {
    if (scrollElement.contains(row)) {
      measurements.push({
        index: virtualizer.indexFromElement(row),
        height: transcriptRowLayoutHeight(row),
      });
    }
  }
  measurements.sort((left, right) => left.index - right.index);
  return () => {
    let changed = false;
    for (const { index, height } of measurements) {
      const key = virtualizer.options.getItemKey(index);
      const previousSize = virtualizer.itemSizeCache.get(key);
      virtualizer.resizeItem(index, height);
      changed ||= virtualizer.itemSizeCache.get(key) !== previousSize;
    }
    return changed;
  };
}

export function measureTranscriptRow(
  element: HTMLElement,
  entry: ResizeObserverEntry | undefined,
  virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
  rowHeights?: WeakMap<Element, number>,
): number {
  if (entry || !virtualizer.targetWindow?.ResizeObserver) {
    const box = entry?.borderBoxSize?.[0];
    const size = box?.blockSize ?? measureElement(element, entry, virtualizer);
    if (
      size !== 0 ||
      (box?.inlineSize !== 0 &&
        virtualizer.scrollElement?.clientHeight !== 0 &&
        element.offsetHeight === 0)
    ) {
      const anchored = entry && rowHeights?.get(element);
      if (anchored === undefined || anchored === size) {
        return size;
      }
      if (element.getClientRects().length) {
        return transcriptRowLayoutHeight(element);
      }
    }
  }
  const index = virtualizer.indexFromElement(element);
  return (
    virtualizer.itemSizeCache.get(virtualizer.options.getItemKey(index)) ??
    virtualizer.options.estimateSize(index)
  );
}

export function maxTranscriptScrollOffset(element: HTMLElement | null): number | null {
  if (!element) {
    return null;
  }
  const clientHeight = element.clientHeight;
  return clientHeight > 0 ? Math.max(0, element.scrollHeight - clientHeight) : null;
}

export function createPositionRailGutter(
  scrollElement: () => HTMLDivElement | null,
  innerElement: () => HTMLDivElement | null,
  footerElement: () => HTMLElement | null = () => null,
) {
  let resizeObserver: ResizeObserver | null = null;
  let observedViewport: HTMLDivElement | null = null;
  let observedInner: HTMLDivElement | null = null;
  let observedRegion: HTMLElement | null = null;

  const disconnect = () => {
    resizeObserver?.disconnect();
    resizeObserver = null;
    observedViewport = null;
    observedInner = null;
    observedRegion = null;
  };

  const update = () => {
    const viewport = scrollElement();
    const inner = innerElement();
    const region = viewport?.closest<HTMLElement>(".chat-main__conversation") ?? viewport;
    if (viewport === observedViewport && inner === observedInner && region === observedRegion) {
      return;
    }
    disconnect();
    const column = inner?.firstElementChild;
    if (!viewport?.isConnected || !inner || !viewport.contains(inner) || !region || !column) {
      return;
    }
    observedViewport = viewport;
    observedInner = inner;
    observedRegion = region;
    let innerWidth: number | undefined;
    let regionHeight: number | undefined;
    resizeObserver = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        if (entry.target === column) {
          const width = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
          changed ||= width !== innerWidth;
          innerWidth = width;
        } else if (entry.target === region) {
          const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
          changed ||= height !== regionHeight;
          regionHeight = height;
        }
      }
      if (changed) {
        sync();
      }
    });
    resizeObserver.observe(column, { box: "border-box" });
    resizeObserver.observe(region, { box: "border-box" });
  };

  const read = () => {
    const viewport = scrollElement();
    const inner = innerElement();
    if (!viewport?.isConnected || !inner || !viewport.contains(inner)) {
      return null;
    }
    const left = viewport.getBoundingClientRect().left + viewport.clientLeft;
    const gutter = inner.getBoundingClientRect().left - left;
    const columnWidth = inner.clientWidth;
    const region = viewport.closest<HTMLElement>(".chat-main__conversation") ?? viewport;
    return { viewport, gutter, columnWidth, regionHeight: region.clientHeight };
  };

  const sync = (geometry = read()) => {
    if (!geometry) {
      return;
    }
    const { viewport, gutter, columnWidth, regionHeight } = geometry;
    const footer = footerElement();
    if (columnWidth > 0) {
      viewport.style.setProperty("--chat-transcript-column-width", `${columnWidth}px`);
      footer?.style.setProperty("--chat-footer-column-width", `${columnWidth}px`);
      footer?.toggleAttribute(
        "data-avatar-gutter",
        !viewport.classList.contains("chat-thread--direct"),
      );
    } else if (viewport.clientWidth > 0) {
      footer?.style.setProperty("--chat-footer-column-width", "100%");
      footer?.removeAttribute("data-avatar-gutter");
    }
    viewport.style.setProperty("--chat-position-rail-viewport-height", `${regionHeight}px`);
    viewport.toggleAttribute("data-position-rail-gutter", gutter >= 68);
  };

  return { update, disconnect, read, sync };
}
