import { onSettled } from "solid-js";
import { t } from "../lib/reactive/i18n.ts";
import { IconButton } from "./solid/icon-button.tsx";
import "./solid/phone-sheet-surface.css";

/** Mount with the picker's own overlay so its sheet entrance settles before overlay-after-show. */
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
    let release: (() => void) | undefined;
    async function bindSwipe() {
      const { bindPickerSheetSwipe } = await import("./select-picker-sheet-swipe.ts");
      if (mounted) {
        release = bindPickerSheetSwipe(surface, grabber, () => {
          if (mounted) {
            props.dismiss();
          }
        });
      }
    }
    void bindSwipe();
    return () => {
      mounted = false;
      release?.();
      surface.removeAttribute("data-picker-phone-sheet");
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
