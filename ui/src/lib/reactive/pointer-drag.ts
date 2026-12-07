import { onCleanup, onSettled } from "solid-js";
import { listen } from "./listener.ts";

type PointerDragHandlers = {
  move: (event: PointerEvent) => void;
  end: (event: PointerEvent) => void;
  cancel: () => void;
};

type PointerDragSession = {
  pointerId: number;
  target: HTMLElement;
  handlers: PointerDragHandlers;
  stops: Array<() => void>;
};

/** Own one pointer's capture and listeners; callers own admission, geometry, and commit policy. */
export function createPointerDrag(options?: { cancelOnEscape: boolean }) {
  let active: PointerDragSession | undefined;
  let disposed = false;

  const finish = (event?: PointerEvent) => {
    const current = active;
    if (!current) {
      return;
    }
    active = undefined;
    current.stops.forEach((stop) => stop());
    // Releasing capture may synchronously emit lostpointercapture. It must not complete twice.
    if (current.target.hasPointerCapture(current.pointerId)) {
      current.target.releasePointerCapture(current.pointerId);
    }
    if (event) {
      current.handlers.end(event);
    } else {
      current.handlers.cancel();
    }
  };
  const dispose = () => {
    disposed = true;
    finish();
  };
  // Cancelling notifies callers, which may publish their own state: a settled drag retires in its
  // returned cleanup. The owned cleanup only covers a drag owner that never settled.
  onSettled(() => dispose);
  onCleanup(dispose);

  return {
    cancel: () => finish(),
    start(event: PointerEvent, target: HTMLElement, handlers: PointerDragHandlers): boolean {
      const view = target.ownerDocument.defaultView;
      if (disposed || active || !view) {
        return false;
      }
      try {
        target.setPointerCapture(event.pointerId);
      } catch (error) {
        // Synthetic pointer events have no browser-owned pointer to capture; window tracking works.
        if (!(error instanceof DOMException) || error.name !== "NotFoundError") {
          throw error;
        }
      }
      const current: PointerDragSession = {
        pointerId: event.pointerId,
        target,
        handlers,
        stops: [],
      };
      const owns = (next: PointerEvent) =>
        active === current && next.pointerId === current.pointerId;
      active = current;
      current.stops = [
        listen(view, "pointermove", (next) => owns(next) && handlers.move(next)),
        listen(view, "pointerup", (next) => owns(next) && finish(next)),
        listen(view, "pointercancel", (next) => owns(next) && finish()),
        listen(target, "lostpointercapture", (next) => owns(next) && finish()),
        listen(view, "blur", () => finish()),
      ];
      if (options?.cancelOnEscape) {
        // A sortable gesture handles Escape before the Settings shell's back shortcut.
        current.stops.push(
          listen(
            target.ownerDocument,
            "keydown",
            (key) => {
              if (key.key === "Escape") {
                key.preventDefault();
                key.stopPropagation();
                finish();
              }
            },
            true,
          ),
        );
      }
      return true;
    },
  };
}
