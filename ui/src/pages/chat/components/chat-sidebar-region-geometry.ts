import { cancelLayout, scheduleLayout } from "../../../lib/layout-frame.ts";
import { PRESENTATION_CHANGED_EVENT } from "../../../lib/presentation.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { reserveChatPanel } from "../../../lib/right-dock-width.ts";
import {
  fitSidebarLayout,
  SIDEBAR_DIVIDER_WIDTH_PX,
  sidebarDock,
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
  const presented = () => props.visualPresentation?.isPresented() !== false;
  const clearReservation = () => {
    const primary = props.elements?.primary;
    if (primary) {
      reserveChatPanel(primary, 0);
    }
  };
  const reserve = (regionWidth: number, primaryWidth: number) => {
    const elements = props.elements;
    if (!elements) {
      return;
    }
    const primary = elements.primary;
    const layout = props.layout;
    const sideBySide =
      presented() &&
      props.presentation !== "mobile" &&
      layout.open === true &&
      layout.expanded !== true &&
      sidebarDock(layout) !== "bottom";
    if (!sideBySide) {
      clearReservation();
      return;
    }
    const width = Math.max(0, regionWidth - primaryWidth);
    const project = (paneWidth: number) => {
      const column = fitSidebarLayout(layout, paneWidth)?.columns[0];
      return column ? Math.min(paneWidth, column.width + SIDEBAR_DIVIDER_WIDTH_PX) : paneWidth;
    };
    reserveChatPanel(primary, width, project, layout);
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
      const geometry = measured.map(({ slot, width }) => `${slot}:${width}`).join(":");
      return () => {
        if (!presented()) {
          clearReservation();
          return;
        }
        reserve(elements.shell.getBoundingClientRect().width, measured[0]!.width);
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
