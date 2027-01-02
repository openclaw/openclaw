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

export function createPositionRailGutter(
  scrollElement: () => HTMLDivElement | null,
  innerElement: () => HTMLDivElement | null,
) {
  let resizeObserver: ResizeObserver | null = null;
  let observedViewport: HTMLDivElement | null = null;
  let observedInner: HTMLDivElement | null = null;
  let observedRegion: HTMLElement | null = null;
  let lastColumnWidth = 0;
  let lastRegionHeight: number | undefined;
  let lastGutterVisible: boolean | undefined;

  const disconnect = () => {
    resizeObserver?.disconnect();
    resizeObserver = null;
    observedViewport = null;
    observedInner = null;
    observedRegion = null;
    lastColumnWidth = 0;
    lastRegionHeight = undefined;
    lastGutterVisible = undefined;
  };

  const syncTableWidths = (inner: HTMLDivElement | null = innerElement()) => {
    if (!inner || lastColumnWidth <= 0) {
      return;
    }
    const tables = inner.getElementsByClassName("markdown-table");
    if (!tables.length) {
      return;
    }
    const value = `${lastColumnWidth}px`;
    for (const table of tables) {
      if (
        table instanceof HTMLElement &&
        table.style.getPropertyValue("--chat-transcript-column-width") !== value
      ) {
        table.style.setProperty("--chat-transcript-column-width", value);
      }
    }
  };

  const update = () => {
    const viewport = scrollElement();
    const inner = innerElement();
    const region = viewport?.closest<HTMLElement>(".chat-main__conversation") ?? viewport;
    if (viewport === observedViewport && inner === observedInner && region === observedRegion) {
      return;
    }
    disconnect();
    if (!viewport?.isConnected || !inner || !viewport.contains(inner) || !region) {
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
        if (entry.target === inner) {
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
    resizeObserver.observe(inner, { box: "border-box" });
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
    return { viewport, inner, gutter, columnWidth, regionHeight: region.clientHeight };
  };

  const sync = (geometry = read()) => {
    if (!geometry) {
      return;
    }
    const { viewport, inner, gutter, columnWidth, regionHeight } = geometry;
    if (columnWidth > 0 && columnWidth !== lastColumnWidth) {
      lastColumnWidth = columnWidth;
      syncTableWidths(inner);
    }
    if (regionHeight !== lastRegionHeight) {
      lastRegionHeight = regionHeight;
      viewport.style.setProperty("--chat-position-rail-viewport-height", `${regionHeight}px`);
    }
    const gutterVisible = gutter >= 68;
    if (gutterVisible !== lastGutterVisible) {
      lastGutterVisible = gutterVisible;
      viewport.toggleAttribute("data-position-rail-gutter", gutterVisible);
    }
  };

  return { update, disconnect, read, sync, syncTableWidths };
}
