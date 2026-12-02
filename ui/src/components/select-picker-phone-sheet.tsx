import { onSettled } from "solid-js";
import { bindSheetDismissGesture } from "../lib/motion/sheet-dismiss.ts";
import { t } from "../lib/reactive/i18n.ts";
import { IconButton } from "./solid/icon-button.tsx";
import "./solid/phone-sheet.css";

/** The sheet decorates the open picker's own overlay; the picker keeps focus and selection. */
export default function PickerPhoneSheetChrome(props: {
  surface: () => HTMLElement;
  dismiss: () => void;
  closeRef?: (element: HTMLButtonElement) => void;
}) {
  let grabber!: HTMLDivElement;
  onSettled(() => {
    const surface = props.surface();
    surface.setAttribute("data-picker-phone-sheet", "");
    let mounted = true;
    const release = bindSheetDismissGesture({
      surface,
      handle: grabber,
      dismiss: () => {
        if (mounted) {
          props.dismiss();
        }
      },
    });
    return () => {
      mounted = false;
      release();
      surface.removeAttribute("data-picker-phone-sheet");
      // A menu can return to an anchored page after a swipe on the same surface.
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
  });
  return (
    <>
      <div
        ref={(element) => (grabber = element)}
        class="oc-sheet__grabber picker-select__grabber"
        aria-hidden="true"
      />
      <IconButton
        ref={props.closeRef}
        icon="x"
        tooltip={false}
        class="picker-select__sheet-close"
        label={t("common.close")}
        onClick={() => props.dismiss()}
      />
    </>
  );
}
