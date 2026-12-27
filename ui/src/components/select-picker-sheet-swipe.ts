import { bindSheetDismissGesture } from "../lib/motion/sheet-dismiss.ts";

export function bindPickerSheetSwipe(
  surface: HTMLElement,
  handle: HTMLElement,
  dismiss: () => void,
) {
  const release = bindSheetDismissGesture({ surface, handle, dismiss });
  return () => {
    release();
    if (surface.style.pointerEvents === "none" || surface.style.transform) {
      for (const animation of surface.getAnimations()) {
        if (animation.effect?.getTiming().fill === "forwards") {
          animation.cancel();
        }
      }
      surface.style.removeProperty("transform");
      surface.style.removeProperty("pointer-events");
    }
  };
}
