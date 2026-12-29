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
import type { RegionElement, RegionProps } from "./chat-sidebar-region-types.ts";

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
    const split = region.closest(".chat-split-view");
    const regionWidth = region.clientWidth;
    const width = Math.max(0, regionWidth - primaryWidth);
    if (width <= 0) {
      return null;
    }
    const fraction =
      split && split.clientWidth > 0 ? Math.min(1, regionWidth / split.clientWidth) : 1;
    const project = (paneWidth: number) => {
      const column = fitSidebarLayout(layout, paneWidth)?.columns[0];
      if (!column) {
        return paneWidth;
      }
      return mainConversation
        ? Math.min(paneWidth, column.width + SIDEBAR_DIVIDER_WIDTH_PX)
        : paneWidth - Math.min(paneWidth, column.width);
    };
    return { width, fraction, key: layout, project };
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
