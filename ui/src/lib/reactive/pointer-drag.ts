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
  /** Latest move not yet delivered, and its frame, with move coalescing on. */
  pending?: PointerEvent;
  frame: number;
};

type PointerDragOptions = {
  cancelOnEscape?: boolean;
  /** Deliver at most one move per animation frame: the latest. End delivers a pending move first. */
  coalesceMoves?: boolean;
};

/** Own one pointer's capture and listeners; callers own admission, geometry, and commit policy. */
export function createPointerDrag(options?: PointerDragOptions) {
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
    current.target.ownerDocument.defaultView?.cancelAnimationFrame(current.frame);
    const pending = current.pending;
    current.pending = undefined;
    if (event) {
      if (pending) {
        current.handlers.move(pending);
      }
      current.handlers.end(event);
    } else {
      current.handlers.cancel();
    }
  };
  const dispose = () => {
    disposed = true;
    finish();
  };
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
        frame: 0,
      };
      const owns = (next: PointerEvent) =>
        active === current && next.pointerId === current.pointerId;
      const move = (next: PointerEvent) => {
        if (!options?.coalesceMoves) {
          handlers.move(next);
          return;
        }
        if (!current.pending) {
          current.frame = view.requestAnimationFrame(() => {
            const pending = current.pending;
            current.pending = undefined;
            if (pending && active === current) {
              handlers.move(pending);
            }
          });
        }
        current.pending = next;
      };
      active = current;
      current.stops = [
        listen(view, "pointermove", (next) => owns(next) && move(next)),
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
