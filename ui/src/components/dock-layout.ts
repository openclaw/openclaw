import { observeWindowResize } from "../lib/reactive/window-resize.ts";
import type { DockPanelLayoutStore, DockPanelPlacement } from "./dock-panel-layout.ts";
import {
  startDockReservationPreview,
  type DockReservationPreview,
} from "./dock-reservation-preview.ts";

/** Geometry and open intent stay synchronous for panel actions and persistence. */
export function createDockLayout<TDock extends DockPanelPlacement>(deps: {
  layout: DockPanelLayoutStore<TDock>;
  reservationPrefix: string;
  rightSidebar?: () =>
    | { width: number; minWidth: number; maxWidth: number; persist: () => void }
    | undefined;
  isAvailable: () => boolean;
  isEmbedded?: () => boolean;
  isFullscreen?: () => boolean;
  onResize?: () => void;
  notify: () => void;
}) {
  let suppressed = false;
  let persistedOpen = false;
  let stopResize: (() => void) | undefined;
  let preview: DockReservationPreview | undefined;
  const clearPreview = () => {
    preview?.clear();
    preview = undefined;
  };
  const isFullscreen = () => deps.isFullscreen?.() === true;
  // Embedded/fullscreen parents own geometry; only standalone docks reserve the viewport.
  const reservesViewport = () => !isFullscreen() && !deps.isEmbedded?.();
  const resizeBounds = () => {
    const sidebar = deps.rightSidebar?.();
    const horizontal = !sidebar && dock.dock === "bottom";
    const size = horizontal ? window.innerHeight : window.innerWidth;
    return {
      sidebar,
      horizontal,
      size,
      current: sidebar ? Math.min(sidebar.width, size) : horizontal ? dock.height : dock.width,
      min: sidebar
        ? Math.min(sidebar.minWidth, size)
        : horizontal
          ? deps.layout.minHeight
          : deps.layout.minWidth,
      max: sidebar
        ? Math.min(sidebar.maxWidth, size)
        : horizontal
          ? deps.layout.maxHeight()
          : deps.layout.maxWidth(),
    };
  };
  const dock = {
    open: false,
    dock: deps.layout.defaults.dock,
    height: deps.layout.defaults.height,
    width: deps.layout.defaults.width,

    get frame(): { dock: TDock | "right"; size: string; rightOnly: boolean } {
      const sidebar = deps.rightSidebar?.();
      return sidebar
        ? { dock: "right", size: `min(${sidebar.width}px, 100vw)`, rightOnly: true }
        : {
            dock: dock.dock,
            size: `${dock.dock === "bottom" ? dock.height : dock.width}px`,
            rightOnly: false,
          };
    },

    connect() {
      if (isFullscreen()) {
        dock.open = deps.isAvailable();
        return;
      }
      const layout = deps.layout.load();
      persistedOpen = layout.open;
      dock.open = layout.open && deps.isAvailable();
      dock.dock = layout.dock;
      dock.height = layout.height;
      dock.width = Math.min(layout.width, deps.layout.maxWidth());
      stopResize = observeWindowResize(window, () => {
        const height = Math.min(dock.height, deps.layout.maxHeight());
        const width = Math.min(dock.width, deps.layout.maxWidth());
        if (height === dock.height && width === dock.width && !deps.rightSidebar?.()) {
          return;
        }
        clearPreview();
        dock.height = height;
        dock.width = width;
        dock.syncReservation();
        deps.onResize?.();
        deps.notify();
      });
    },

    dispose() {
      clearPreview();
      stopResize?.();
      stopResize = undefined;
      if (reservesViewport()) {
        const root = document.documentElement.style;
        root.setProperty(`--oc-${deps.reservationPrefix}-reserve-bottom`, "0px");
        root.setProperty(`--oc-${deps.reservationPrefix}-reserve-right`, "0px");
      }
    },

    setOpen(open: boolean, persist = true) {
      dock.open = open;
      dock.syncReservation();
      if (persist) {
        dock.persist();
      }
      deps.notify();
    },

    hideWithoutPersisting() {
      dock.setOpen(false, false);
    },

    /** Route takeovers preserve saved intent; explicit opens still win. */
    setSuppressed(next: boolean): boolean {
      if (suppressed === next) {
        return false;
      }
      suppressed = next;
      if (next) {
        dock.hideWithoutPersisting();
        return false;
      }
      return dock.restoreOpenState();
    },

    restoreOpenState(): boolean {
      if (suppressed || !deps.isAvailable() || dock.open || (!isFullscreen() && !persistedOpen)) {
        return false;
      }
      dock.setOpen(true, false);
      return true;
    },

    setDock(placement: TDock, persist = true) {
      dock.dock = placement;
      clearPreview();
      dock.syncReservation();
      if (persist) {
        dock.persist();
      }
      deps.notify();
    },

    persist() {
      persistedOpen = dock.open;
      deps.layout.save({
        open: dock.open,
        dock: dock.dock,
        height: dock.height,
        width: dock.width,
      });
    },

    syncReservation() {
      // Presentation updates during a drag must not publish the preview on <html>.
      if (preview && dock.open && deps.isAvailable() && reservesViewport()) {
        return;
      }
      clearPreview();
      if (!reservesViewport()) {
        return;
      }
      const visible = deps.isAvailable() && dock.open;
      const frame = dock.frame;
      const root = document.documentElement.style;
      root.setProperty(
        `--oc-${deps.reservationPrefix}-reserve-bottom`,
        visible && frame.dock === "bottom" ? frame.size : "0px",
      );
      root.setProperty(
        `--oc-${deps.reservationPrefix}-reserve-right`,
        visible && frame.dock === "right"
          ? frame.rightOnly
            ? `var(--oc-${deps.reservationPrefix}-sidebar-reserve-right, ${frame.size})`
            : frame.size
          : "0px",
      );
    },

    resize(event: CustomEvent<{ splitRatio: number }>) {
      // Window resize listeners would publish every dock's reservation mid-drag.
      event.stopPropagation();
      const { sidebar, horizontal, min, max, size } = resizeBounds();
      const next = Math.min(max, Math.max(min, (1 - event.detail.splitRatio) * size));
      if (sidebar) {
        if (max <= min) {
          return;
        }
        sidebar.width = Math.round(next);
      } else if (horizontal) {
        dock.height = next;
      } else {
        dock.width = next;
      }
      // A drag frame writes the live reservation only to its readers; writing
      // <html> would restyle the whole page. Closed, embedded, and left/main
      // docks reserve nothing, so no reader changes.
      const side = sidebar ? "right" : dock.dock;
      if (
        (side === "bottom" || side === "right") &&
        reservesViewport() &&
        deps.isAvailable() &&
        dock.open
      ) {
        preview ??= startDockReservationPreview(deps.reservationPrefix);
        preview.apply(side, sidebar?.width ?? next);
      }
      deps.onResize?.();
      deps.notify();
    },

    finishResize() {
      if (preview) {
        clearPreview();
        dock.syncReservation();
      }
      const sidebar = deps.rightSidebar?.();
      if (sidebar) {
        sidebar.persist();
      } else {
        dock.persist();
      }
    },

    get resizer() {
      if (isFullscreen() || dock.dock === "main" || (!dock.open && !deps.isEmbedded?.())) {
        return null;
      }
      const { sidebar, horizontal, size, min, max, current } = resizeBounds();
      if (sidebar && max <= min) {
        return null;
      }
      return {
        orientation: horizontal ? ("horizontal" as const) : ("vertical" as const),
        splitRatio: 1 - current / size,
        minRatio: 1 - max / size,
        maxRatio: 1 - min / size,
        measureRatio: () => {
          const bounds = resizeBounds();
          return 1 - bounds.current / bounds.size;
        },
        measureSize: () => (horizontal ? window.innerHeight : window.innerWidth),
      };
    },
  };
  return dock;
}

export type DockLayout<TDock extends DockPanelPlacement> = ReturnType<
  typeof createDockLayout<TDock>
>;
