import { createMemo, createSignal, onSettled, useContext } from "solid-js";
import { createLayoutMeasurement } from "../lib/reactive/layout-measurement.ts";
import { createResizeObserver } from "../lib/reactive/observers.ts";
import { createPendingFocus } from "../lib/reactive/pending-focus.ts";
import { trackSidebarRouteSelection } from "./app-sidebar-route-selection.ts";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import { visibleSessionChildren, type SidebarRecentSession } from "./app-sidebar-session-types.ts";
import { SidebarScrollContext } from "./sidebar-context-controller.ts";

type WindowItem = { row: SidebarRecentSession; index: number; top: number; height: number };
type GeometrySignature = [boolean] | [boolean, GeometrySignature[], string[]];

export function createSidebarSessionWindow(
  rows: () => readonly SidebarRecentSession[],
  host: () => SessionListHost,
  enabled: () => boolean,
) {
  const scroll = useContext(SidebarScrollContext);
  let list: HTMLDivElement;
  const [rowFloor, setRowFloor] = createSignal(scroll?.rowFloor() ?? 32);
  const [focusedKey, setFocusedKey] = createSignal<string>();
  const [view, setView] = createSignal<{ items: WindowItem[]; height: number }>();
  const retained = (
    row: SidebarRecentSession,
    focused: string | undefined,
    highlighted: string | null,
  ): boolean =>
    row.key === highlighted ||
    row.key === focused ||
    host().selectedSessionKeys.has(row.key) ||
    host().sessionOrganizer.draggingSessionKey === row.key ||
    host().sidebarMenus.sessionMenu?.session.key === row.key ||
    row.children.some((child) => retained(child, focused, highlighted));
  const describe = (
    row: SidebarRecentSession,
  ): { height: number; signature: GeometrySignature } => {
    const preview =
      host().sessionsShowPreview &&
      Boolean(row.snapshotSubtitle?.subtitle || row.lastMessagePreview || row.channelPresentation);
    const ownHeight = Math.max(preview ? 44 : 32, rowFloor());
    if (!host().isSessionChildrenExpanded(row)) {
      return { height: ownHeight, signature: [preview] };
    }
    const children = visibleSessionChildren({
      route: () => trackSidebarRouteSelection(host()),
      session: row,
      fullyShown: host().isSessionChildrenFullyShown(row.key),
    }).map(describe);
    const errors = (row.childLoadParentKeys ?? [row.key]).map(
      (key) => host().sessionData.childSessionErrorsByParent.get(key) ?? "",
    );
    return {
      height:
        ownHeight +
        children.reduce((height, child) => height + child.height, 0) +
        (children.length < row.children.length ? 28 : 0),
      signature: [preview, children.map((child) => child.signature), errors],
    };
  };
  const inputs = createMemo(() => {
    const source = enabled() ? rows() : [];
    const focusedIndex = source.findIndex((row) => row.key === focusedKey());
    const { highlightedKey } = trackSidebarRouteSelection(host());
    return source.map((row, index) => {
      const description = describe(row);
      return {
        row,
        height: description.height,
        signature: JSON.stringify(description.signature),
        retained:
          retained(row, focusedKey(), highlightedKey) ||
          (focusedIndex >= 0 && Math.abs(index - focusedIndex) <= 1),
      };
    });
  });
  if (!scroll) {
    return {
      bind: (element: HTMLDivElement) => (list = element),
      rows,
      trailingSpace: () => undefined,
      spaceBefore: (_key: string) => undefined,
      focus: (_key: string) => {},
      rowRef: (_key: () => string) => (_element: HTMLDivElement) => {},
    };
  }
  createPendingFocus(
    () => {
      rows();
      const active = list?.ownerDocument.activeElement;
      return active instanceof HTMLElement && list.contains(active) ? { active } : null;
    },
    {
      requested: (request) =>
        Boolean(
          request &&
          request.active.isConnected &&
          list.contains(request.active) &&
          request.active.ownerDocument.activeElement === request.active.ownerDocument.body,
        ),
      focus: (request) => request?.active.focus({ preventScroll: true }),
    },
  );
  const measured = new Map<string, { signature: string; height: number }>();
  const mounted = new Map<string, HTMLDivElement>();
  const [mountRevision, setMountRevision] = createSignal(0);
  let current: ReturnType<typeof inputs> = [];
  let positions: WindowItem[] = [];
  let totalHeight = 0;
  let viewportHeight = 0;
  let margin = 0;
  let layout = "";
  let restored = false;
  const restoreAnchor = scroll.readAnchor();
  const anchorAt = (top: number) =>
    top < 0 || top >= totalHeight ? undefined : positions.findLast((item) => item.top <= top);
  const windowAt = (offset: number) => {
    const top = offset - margin;
    const first = positions.findIndex((item) => item.top + item.height > top);
    const beyond = positions.findIndex((item) => item.top >= top + viewportHeight);
    const { highlightedKey } = host().sidebarRouteSelection();
    const start = first < 0 ? positions.length : Math.max(0, first - 2);
    const end =
      beyond < 0 ? positions.length : beyond === 0 ? 0 : Math.min(positions.length, beyond + 2);
    return positions.filter(
      (item, index) =>
        (index >= start && index < end) ||
        current[index]!.retained ||
        retained(item.row, focusedKey(), highlightedKey),
    );
  };
  const publish = () => {
    const scroller = scroll.element();
    if (!scroller) {
      return;
    }
    const top = scroller.scrollTop - margin;
    const anchor = restored && anchorAt(top);
    if (anchor) {
      scroll.captureAnchor({ key: anchor.row.key, offset: top - anchor.top });
    }
    const items = windowAt(scroller.scrollTop);
    setView((previous) =>
      previous?.height === totalHeight &&
      previous.items.length === items.length &&
      previous.items.every(
        (item, index) =>
          item.row === items[index]!.row &&
          item.top === items[index]!.top &&
          item.height === items[index]!.height &&
          item.index === items[index]!.index,
      )
        ? previous
        : { items, height: totalHeight },
    );
  };
  const rebuild = () => {
    const scroller = scroll.element();
    const anchor = scroller && anchorAt(scroller.scrollTop - margin);
    const previous = positions;
    let top = 0;
    positions = current.map((input, index) => {
      const known = measured.get(input.row.key);
      const height = known?.signature === input.signature ? known.height : input.height;
      const item = { row: input.row, index, top, height };
      top += height;
      return item;
    });
    totalHeight = top;
    const next = anchor && positions.find((item) => item.row.key === anchor.row.key);
    const settle = scroll.pointerHold()?.settle;
    if (settle) {
      settle();
    } else if (scroller && anchor && next) {
      let shift = next.top - anchor.top;
      if (shift && next.index < anchor.index) {
        const bottom = scroller.scrollTop - margin + viewportHeight;
        const visible = new Map<string, WindowItem>();
        for (let index = anchor.index + 1; index < previous.length; index++) {
          const item = previous[index]!;
          if (item.top >= bottom) {
            break;
          }
          visible.set(item.row.key, item);
        }
        let nearest = previous.length;
        for (let index = anchor.index; index < positions.length; index++) {
          const item = positions[index]!;
          const before = visible.get(item.row.key);
          if (before && before.index < nearest) {
            nearest = before.index;
            shift = item.top - before.top;
          }
        }
      }
      if (shift) {
        scroller.scrollTop += shift;
      }
    }
    publish();
  };
  const scheduleMeasurement = createLayoutMeasurement(
    () => ({ items: inputs(), rowFloor: rowFloor() }),
    (request) => {
      const scroller = scroll.element();
      if (!request || !scroller) {
        return undefined;
      }
      const style = getComputedStyle(scroller);
      const nextRowFloor =
        Number.parseFloat(style.getPropertyValue("--sidebar-session-row-floor")) || 32;
      const nextLayout = [
        scroller.clientWidth,
        style.getPropertyValue("--control-ui-text-scale"),
        style.getPropertyValue("--sidebar-session-row-floor"),
        style.getPropertyValue("--sidebar-session-link-padding-block"),
      ].join(":");
      const nextHeight = scroller.clientHeight;
      const nextMargin =
        list.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        scroller.scrollTop;
      return () => {
        scroll.captureRowFloor(nextRowFloor);
        if (request.rowFloor !== nextRowFloor) {
          setRowFloor(nextRowFloor);
          return;
        }
        if (layout !== nextLayout) {
          for (const key of measured.keys()) {
            if (!mounted.has(key)) {
              measured.delete(key);
            }
          }
        }
        layout = nextLayout;
        viewportHeight = nextHeight;
        margin = nextMargin;
        current = request.items;
        const keys = new Set(current.map((item) => item.row.key));
        for (const key of measured.keys()) {
          if (!keys.has(key)) {
            measured.delete(key);
          }
        }
        rebuild();
        if (!restored && current.length) {
          const restoredItem =
            restoreAnchor && positions.find((item) => item.row.key === restoreAnchor.key);
          if (restoredItem) {
            scroller.scrollTop = margin + restoredItem.top + restoreAnchor!.offset;
          }
          restored = true;
          publish();
        }
      };
    },
    {
      targets: () => [
        list,
        ...(scroll.element() ? [scroll.element()!] : []),
        ...(scroll.content() ? [scroll.content()!] : []),
      ],
    },
  );
  createResizeObserver(
    () => {
      mountRevision();
      return [...mounted.values()];
    },
    (entries) => {
      let changed = false;
      for (const entry of entries) {
        const key = entry.target.getAttribute("data-session-window-key");
        const input = current.find((item) => item.row.key === key);
        if (!input || !key) {
          continue;
        }
        const height = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height;
        const previous = measured.get(key);
        if (height > 0 && (previous?.signature !== input.signature || previous.height !== height)) {
          measured.set(key, { signature: input.signature, height });
          changed = true;
        }
      }
      if (changed) {
        scheduleMeasurement();
      }
    },
  );
  onSettled(() => scroll.subscribeScroll(publish));
  onSettled(() =>
    scroll.registerWindow(() => {
      const source = inputs();
      if (source.length === 0) {
        return [];
      }
      return view() && current === source ? windowAt(0).map((item) => item.row.key) : undefined;
    }),
  );
  const items = createMemo(() => {
    const ready = view();
    if (ready && (ready.height > 0 || inputs().length === 0)) {
      return new Map(ready.items.map((item) => [item.row.key, item]));
    }
    const keys = new Set(host().sidebarSnapshot?.windowKeys);
    let top = 0;
    return new Map(
      inputs().flatMap((input, index) => {
        const item = { row: input.row, index, top, height: input.height };
        top += input.height;
        return keys.has(input.row.key) ? [[input.row.key, item] as const] : [];
      }),
    );
  });
  const spacing = createMemo(() => {
    const visible = items();
    const before = new Map<string, number>();
    let gap = 0;
    for (const input of inputs()) {
      if (visible.has(input.row.key)) {
        if (gap) {
          before.set(input.row.key, gap);
        }
        gap = 0;
      } else {
        const known = measured.get(input.row.key);
        gap += known?.signature === input.signature ? known.height : input.height;
      }
    }
    return { before, trailing: gap };
  });
  return {
    bind: (element: HTMLDivElement) => (list = element),
    rows: () => rows().filter((row) => items().has(row.key)),
    trailingSpace: () => `${spacing().trailing}px`,
    spaceBefore: (key: string) => `${spacing().before.get(key) ?? 0}px`,
    focus: setFocusedKey,
    rowRef(key: () => string) {
      let element: HTMLDivElement;
      onSettled(() => {
        const currentKey = key();
        mounted.set(currentKey, element);
        setMountRevision((value) => value + 1);
        return () => {
          mounted.delete(currentKey);
          setMountRevision((value) => value + 1);
        };
      });
      return (node: HTMLDivElement) => (element = node);
    },
  };
}
