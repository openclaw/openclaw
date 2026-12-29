import { cancelLayout, scheduleLayout } from "../../../lib/layout-frame.ts";
import { PRESENTATION_CHANGED_EVENT } from "../../../lib/presentation.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { reserveChatPanel } from "../../../lib/right-dock-width.ts";
import {
  fitSidebarLayout,
  SIDEBAR_DIVIDER_WIDTH_PX,
  sidebarActivePanel,
  sidebarDock,
  sidebarMainPanel,
} from "../sidebar-layout-geometry.ts";
import { SIDEBAR_GEOMETRY_COMMIT_EVENT } from "../sidebar-layout.ts";
import {
  splitColumnWidths,
  SPLIT_COLUMN_MIN_WIDTH_PX,
  SPLIT_DIVIDER_WIDTH_PX,
} from "../split-layout.ts";
import type { RegionElement, RegionProps } from "./chat-sidebar-region-types.ts";

export function projectSidebarPanelWidth(
  layout: RegionProps["layout"],
  paneWidth: number,
  conversationInMain: boolean,
): number {
  const rendered = fitSidebarLayout(layout, paneWidth) ?? layout;
  const column = rendered.columns[0];
  if (!column) {
    return 0;
  }
  return conversationInMain
    ? Math.min(paneWidth, column.width + SIDEBAR_DIVIDER_WIDTH_PX)
    : paneWidth - Math.min(paneWidth, column.width);
}

function splitColumnWeight(column: HTMLElement): number {
  const style = column.style;
  const weight = Number.parseFloat(style.flexGrow || style.flex);
  return Number.isFinite(weight) && weight > 0 ? weight : 1;
}

function splitDividerWidth(split: HTMLElement, columns: number): number {
  const dividers = [...split.children].filter((child) =>
    child.matches("resizable-divider"),
  ) as HTMLElement[];
  let total = 0;
  for (const divider of dividers) {
    const measured = divider.getBoundingClientRect().width;
    if (measured > 0) {
      total += measured;
      continue;
    }
    const computed = Number.parseFloat(getComputedStyle(divider).width);
    total += Number.isFinite(computed) && computed > 0 ? computed : SPLIT_DIVIDER_WIDTH_PX;
  }
  return dividers.length > 0 ? total : Math.max(0, columns - 1) * SPLIT_DIVIDER_WIDTH_PX;
}

function splitPaneProjection(region: HTMLElement): {
  key: string;
  paneWidth: (centerWidth: number) => number;
} {
  const split = region.closest<HTMLElement>(".chat-split-view");
  const ownColumn = region.closest<HTMLElement>(".chat-split-view__column");
  if (!split || !ownColumn || split.classList.contains("chat-split-view--narrow")) {
    return { key: "pane", paneWidth: (centerWidth) => centerWidth };
  }
  const columns = [...split.children].filter(
    (child): child is HTMLElement =>
      child instanceof HTMLElement && child.classList.contains("chat-split-view__column"),
  );
  const index = columns.indexOf(ownColumn);
  if (columns.length <= 1 || index < 0) {
    return { key: "pane", paneWidth: (centerWidth) => centerWidth };
  }
  const weights = columns.map(splitColumnWeight);
  const dividers = splitDividerWidth(split, columns.length);
  const key = `${index}:${weights.join(",")}:${dividers}`;
  return {
    key,
    paneWidth: (centerWidth) =>
      splitColumnWidths(centerWidth, weights, {
        minWidth: SPLIT_COLUMN_MIN_WIDTH_PX,
        dividers,
      })[index] ?? centerWidth,
  };
}

export function createSidebarRegionGeometry(
  host: RegionElement,
  props: RegionProps,
  panelElements: ReadonlyMap<string, HTMLDivElement>,
  panel: () => HTMLDivElement | undefined,
) {
  let previousGeometry = "";
  let stopPresentation = () => {};
  let preferredLayoutCache:
    | {
        layout: RegionProps["layout"];
        width: number;
        projected: RegionProps["layout"];
      }
    | undefined;
  const presented = () => props.visualPresentation?.isPresented() !== false;
  const preferredLayout = (layout: RegionProps["layout"]) => {
    const width = props.preferredWidth;
    const column = layout.columns[0];
    if (width === undefined || width <= 0 || !column || column.width === width) {
      return layout;
    }
    if (preferredLayoutCache?.layout === layout && preferredLayoutCache.width === width) {
      return preferredLayoutCache.projected;
    }
    const projected = { ...layout, columns: [{ ...column, width }] };
    preferredLayoutCache = { layout, width, projected };
    return projected;
  };
  const clearReservation = () => {
    const primary = props.elements?.primary;
    if (primary) {
      reserveChatPanel(primary, null);
    }
  };
  const reservationAt = (primaryWidth: number) => {
    const elements = props.elements;
    if (!elements) {
      return null;
    }
    const layout = preferredLayout(props.layout);
    const mainConversation = (sidebarMainPanel(layout)?.slot ?? "conversation") === "conversation";
    const sideConversation = sidebarActivePanel(layout)?.slot === "conversation";
    const canReserve =
      presented() &&
      props.presentation !== "mobile" &&
      layout.open === true &&
      layout.expanded !== true &&
      sidebarDock(layout) !== "bottom" &&
      (mainConversation || sideConversation);
    if (!canReserve) {
      return null;
    }
    const region = elements.shell;
    const regionWidth = region.clientWidth;
    const width = Math.max(0, regionWidth - primaryWidth);
    if (width <= 0) {
      return null;
    }
    const paneProjection = splitPaneProjection(region);
    const project = (paneWidth: number) =>
      projectSidebarPanelWidth(layout, paneWidth, mainConversation);
    return {
      width,
      paneWidth: paneProjection.paneWidth,
      paneKey: paneProjection.key,
      project,
      key: layout,
    };
  };
  const schedule = () => {
    if (!presented()) {
      cancelLayout(host);
      clearReservation();
      return;
    }
    scheduleLayout(host, () => {
      const elements = props.elements;
      if (!host.isConnected || !elements || !presented()) {
        clearReservation();
        return undefined;
      }
      const measured = [
        elements.primary,
        ...(props.layout.columns[0]?.panels.flatMap((entry) => {
          const element = panelElements.get(entry.id);
          return element ? [element] : [];
        }) ?? []),
      ].map((content) => ({
        slot: content.dataset.panelSlot ?? "conversation",
        width: content.getBoundingClientRect().width,
      }));
      const reservation = reservationAt(measured[0]!.width);
      const geometry = measured.map(({ slot, width }) => `${slot}:${width}`).join(":");
      return () => {
        if (!presented()) {
          clearReservation();
          return;
        }
        reserveChatPanel(elements.primary, reservation);
        panel()?.dispatchEvent(
          new CustomEvent(SIDEBAR_GEOMETRY_COMMIT_EVENT, {
            bubbles: true,
            detail: { widthChanged: geometry !== previousGeometry },
          }),
        );
        previousGeometry = geometry;
      };
    });
  };
  return {
    schedule,
    bindPresentation() {
      stopPresentation();
      const presentation = props.visualPresentation;
      stopPresentation = presentation
        ? listen(presentation.owner, PRESENTATION_CHANGED_EVENT, schedule)
        : () => {};
    },
    dispose() {
      stopPresentation();
      cancelLayout(host);
      clearReservation();
    },
  };
}
