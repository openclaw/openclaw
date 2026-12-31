import {
  defaultRangeExtractor,
  elementScroll,
  measureElement,
  observeElementOffset,
  observeElementRect,
  Virtualizer,
  type VirtualItem,
} from "@tanstack/virtual-core";
import { createMemo, createSignal, onSettled, useContext } from "solid-js";
import { createLayoutMeasurement } from "../lib/reactive/layout-measurement.ts";
import { SidebarScrollContext } from "./sidebar-context-controller.ts";

export function createSidebarRosterWindow<T extends { id: string }>(
  cards: () => readonly T[],
  activeId: () => string | undefined,
  presented: () => boolean,
) {
  const scroll = useContext(SidebarScrollContext);
  let list: HTMLDivElement;
  const [focusedId, setFocusedId] = createSignal<string>();
  const [itemsInView, setItemsInView] = createSignal<VirtualItem[]>([]);
  if (!scroll) {
    return {
      bind: (element: HTMLDivElement) => (list = element),
      cards,
      height: () => undefined,
      position: (_id: string) => undefined,
      index: (_id: string) => undefined,
      measure: () => (_element: HTMLElement) => {},
      focus: (_id: string) => {},
    };
  }
  const viewport = () => scroll.element();
  const publish = () => setItemsInView(virtualizer.getVirtualItems());
  const virtualizer = new Virtualizer<HTMLElement, HTMLElement>({
    count: 0,
    getScrollElement: () => viewport() ?? null,
    estimateSize: () => 46,
    measureElement: (element, entry, instance) => {
      const height = measureElement(element, entry, instance);
      const index = instance.indexFromElement(element);
      return height > 0
        ? height
        : (instance.itemSizeCache.get(instance.options.getItemKey(index)) ??
            instance.options.estimateSize(index));
    },
    observeElementRect,
    observeElementOffset,
    scrollToFn: elementScroll,
    overscan: 2,
    onChange: publish,
  });
  onSettled(() => {
    const { _didMount: mountVirtualizer } = virtualizer;
    return mountVirtualizer();
  });
  createLayoutMeasurement(
    () => ({ cards: cards(), active: activeId(), focused: focusedId(), presented: presented() }),
    (next) => {
      const scroller = viewport();
      if (!next?.presented || !scroller) {
        return;
      }
      const focusedIndex = next.cards.findIndex((card) => card.id === next.focused);
      const pinned = next.cards.flatMap((card, index) =>
        card.id === next.active || (focusedIndex >= 0 && Math.abs(index - focusedIndex) <= 1)
          ? [index]
          : [],
      );
      virtualizer.setOptions({
        ...virtualizer.options,
        count: next.cards.length,
        getItemKey: (index) => next.cards[index]!.id,
        scrollMargin:
          list.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top +
          scroller.scrollTop,
        rangeExtractor: (range) =>
          [...new Set([...defaultRangeExtractor(range), ...pinned])].toSorted((a, b) => a - b),
      });
      const { _willUpdate: updateVirtualizer } = virtualizer;
      updateVirtualizer();
      publish();
    },
    {
      targets: () => [
        list,
        ...(viewport() ? [viewport()!] : []),
        ...(scroll.content() ? [scroll.content()!] : []),
      ],
      changeTiming: "sync",
    },
  );
  const items = createMemo(() => new Map(itemsInView().map((item) => [item.key, item])));
  return {
    bind: (element: HTMLDivElement) => (list = element),
    cards: () => cards().filter((card) => items().has(card.id)),
    height: () => {
      itemsInView();
      return `${virtualizer.getTotalSize()}px`;
    },
    index: (id: string) => items().get(id)?.index,
    measure: () => {
      let element: HTMLElement;
      onSettled(() => {
        if (element.hasAttribute("data-index")) {
          virtualizer.measureElement(element);
        }
      });
      return (node: HTMLElement) => (element = node);
    },
    position: (id: string) => {
      const item = items().get(id);
      return item ? `${item.start - virtualizer.options.scrollMargin}px` : undefined;
    },
    focus: setFocusedId,
  };
}
