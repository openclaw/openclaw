import type { JSX } from "@solidjs/web";
import {
  defaultRangeExtractor,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  Virtualizer,
  type VirtualItem,
} from "@tanstack/virtual-core";
import { createMemo, createProjection, createSignal, onSettled, Show } from "solid-js";
import { createLayoutMeasurement } from "../../../lib/reactive/layout-measurement.ts";

export type ModelPickerRowRenderer = (key: string, render: () => JSX.Element) => JSX.Element;

/** One scroll owner for grouped models, search results, targets, and accounts. */
export function createModelPickerWindow(
  rows: () => readonly string[],
  highlighted: () => string | undefined,
  shortcuts: () => readonly string[],
  pinHeading: () => boolean,
) {
  let viewport: HTMLDivElement;
  const [window, setWindow] = createSignal<{ items: VirtualItem[]; height: number }>({
    items: [],
    height: 0,
  });
  // Only the leading provider heading sticks; later sections keep their virtual offset.
  const stickyHeading = () => {
    const first = rows()[0];
    return pinHeading() && first?.startsWith("heading:") ? first : undefined;
  };
  const itemKey = createMemo(() => {
    const source = rows();
    return (index: number) => source[index]!;
  });
  const publish = () =>
    setWindow({ items: virtualizer.getVirtualItems(), height: virtualizer.getTotalSize() });
  const virtualizer = new Virtualizer<HTMLDivElement, HTMLDivElement>({
    count: 0,
    getScrollElement: () => viewport,
    estimateSize: () => 32,
    observeElementRect,
    observeElementOffset,
    scrollToFn: elementScroll,
    overscan: 5,
    // Row measurement changes the list height; apply it outside resize delivery.
    useAnimationFrameWithResizeObserver: true,
    onChange: publish,
  });
  onSettled(() => {
    // Virtual-core exposes its adapter lifecycle as bound arrow functions.
    const { _didMount: mountVirtualizer } = virtualizer;
    return mountVirtualizer();
  });
  createLayoutMeasurement(
    () => ({
      rows: rows(),
      highlighted: highlighted(),
      shortcuts: shortcuts(),
      itemKey: itemKey(),
      stickyHeading: stickyHeading(),
    }),
    (next) => {
      if (!next) {
        return;
      }
      const pinned = new Set([...next.shortcuts, next.highlighted, next.stickyHeading]);
      const pinnedIndexes = next.rows.flatMap((key, index) => (pinned.has(key) ? [index] : []));
      virtualizer.setOptions({
        ...virtualizer.options,
        count: next.rows.length,
        getItemKey: next.itemKey,
        // Keep the active descendant and digit shortcuts addressable offscreen.
        rangeExtractor: (range) =>
          [...new Set([...defaultRangeExtractor(range), ...pinnedIndexes])].toSorted(
            (a, b) => a - b,
          ),
      });
      const { _willUpdate: updateVirtualizer } = virtualizer;
      updateVirtualizer();
      publish();
    },
    { targets: () => [viewport], changeTiming: "sync" },
  );
  const items = createProjection<Record<string, VirtualItem | undefined>>(() =>
    Object.fromEntries(window().items.map((item) => [item.key, item])),
  );
  const keys = createMemo(() => window().items.map((item) => String(item.key)), {
    equals: (before, after) =>
      before.length === after.length && before.every((key, index) => key === after[index]),
  });
  function Row(props: { rowKey: string; render: () => JSX.Element }) {
    let element: HTMLDivElement;
    onSettled(() => {
      virtualizer.measureElement(element);
      return () => virtualizer.measureElement(null);
    });
    return (
      <div
        ref={(node) => (element = node)}
        class="chat-controls__model-virtual-row"
        data-index={items[props.rowKey]?.index}
        data-chat-model-heading={props.rowKey === stickyHeading() ? "" : undefined}
        style={{
          transform:
            props.rowKey === stickyHeading()
              ? undefined
              : `translateY(${items[props.rowKey]?.start ?? 0}px)`,
        }}
      >
        {props.render()}
      </div>
    );
  }
  const renderRow: ModelPickerRowRenderer = (key, render) => (
    <Show when={items[key]}>
      <Row rowKey={key} render={render} />
    </Show>
  );
  return {
    bind: (element: HTMLDivElement) => (viewport = element),
    height: () => window().height,
    keys,
    has: (key: string) => Boolean(items[key]),
    renderRow,
    reveal(key: string) {
      const index = rows().indexOf(key);
      if (index >= 0) {
        const row = virtualizer.measurementsCache[index];
        const top = virtualizer.scrollOffset ?? 0;
        const height = virtualizer.scrollRect?.height ?? 0;
        // Leave any pending reveal to settle; an in-view key needs no new scroll.
        if (row && row.start >= top && row.end <= top + height) {
          return;
        }
        virtualizer.scrollToIndex(index, { align: "auto" });
        publish();
      }
    },
  };
}
