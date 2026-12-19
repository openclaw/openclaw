import { listen } from "./reactive/listener.ts";

const TEXT_ENTRY = 'input:not([type="checkbox"], [type="radio"]), textarea, select';
const MODIFIER_KEYS = new Set(["Alt", "AltGraph", "CapsLock", "Control", "Meta", "Shift"]);

let keyboardInput = false;
let unmarked: HTMLElement | undefined;

export function focusProgrammatically(element: HTMLElement, options?: FocusOptions): void {
  if (element.ownerDocument !== document || element.matches(TEXT_ENTRY)) {
    element.focus(options);
    return;
  }
  if (element.matches(":focus") && element.matches(":focus-visible") !== keyboardInput) {
    element.blur();
  }
  element.focus({ ...options, focusVisible: keyboardInput });
  unmarked = keyboardInput ? undefined : element;
}

if (typeof window !== "undefined") {
  listen(
    window,
    "keydown",
    (event: KeyboardEvent) => {
      if (MODIFIER_KEYS.has(event.key)) {
        return;
      }
      keyboardInput = true;
      const target = event.composedPath()[0];
      if (unmarked && target === unmarked) {
        setTimeout(() => {
          if (unmarked === target && unmarked.matches(":focus")) {
            focusProgrammatically(unmarked, { preventScroll: true });
          }
        }, 0);
      }
    },
    { capture: true, passive: true },
  );
  listen(window, "pointerdown", () => (keyboardInput = false), { capture: true, passive: true });
}
