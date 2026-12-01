import { onSettled, Show } from "solid-js";
import "../styles/select-picker.css";
import { t } from "../lib/reactive/i18n.ts";
import { Icon } from "./solid/icon.tsx";
import { createPhoneSheetLayout } from "./solid/phone-sheet-layout.ts";

/** The sheet decorates the open picker's own overlay; the picker keeps focus and selection. */
export function PickerPhoneSheetChrome(props: {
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
    void import("../lib/motion/sheet-dismiss.ts").then(({ bindSheetDismissGesture }) => {
      if (mounted) {
        release = bindSheetDismissGesture({
          surface,
          handle: grabber,
          dismiss: () => {
            if (mounted) {
              props.dismiss();
            }
          },
        });
      }
    });
    return () => {
      mounted = false;
      release?.();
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
        class="picker-select__grabber"
        aria-hidden="true"
      />
      <button
        ref={props.closeRef}
        type="button"
        class="picker-select__sheet-close"
        aria-label={t("common.close")}
        onClick={() => props.dismiss()}
      >
        <Icon name="x" />
      </button>
    </>
  );
}

export function createPickerPhoneSheet(options: {
  open: () => boolean;
  wanted: () => boolean;
  surface: () => HTMLElement;
  dismiss: () => void;
}) {
  const layout = createPhoneSheetLayout();
  const applies = () => layout() && options.wanted();
  const active = () => options.open() && applies();
  return {
    active,
    applies,
    Chrome: () => (
      <Show when={active()}>
        <PickerPhoneSheetChrome surface={options.surface} dismiss={options.dismiss} />
      </Show>
    ),
  };
}
