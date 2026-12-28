import { listen } from "./reactive/listener.ts";

const TEXT_ENTRY = 'input:not([type="checkbox"], [type="radio"]), textarea, select';
const MODIFIER_KEYS = new Set(["Alt", "AltGraph", "CapsLock", "Control", "Meta", "Shift"]);

let keyboardInput = false;
let unmarked: WeakRef<HTMLElement> | undefined;
let pointerTargets: WeakRef<Element>[] = [];

export const PRESSED_CONTROL = "a[href], button, [tabindex]:not([tabindex='-1'])";

/**
 * The element last pressed anywhere on the page, or the control around it once the pressed part is
 * gone, like a badge that opening its chat removes. WebKit does not focus a clicked link or button.
 */
export function lastPointerTarget(): Element | undefined {
  return pointerTargets.map((ref) => ref.deref()).find((target) => target?.isConnected);
}

export function focusProgrammatically(element: HTMLElement, options?: FocusOptions): void {
  if (element.ownerDocument !== document || element.matches(TEXT_ENTRY)) {
    element.focus(options);
    return;
  }
  if (element.matches(":focus") && element.matches(":focus-visible") !== keyboardInput) {
    element.blur();
  }
  element.focus({ ...options, focusVisible: keyboardInput });
  unmarked = keyboardInput ? undefined : new WeakRef(element);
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
      const target = unmarked?.deref();
      if (target && event.composedPath()[0] === target) {
        setTimeout(() => {
          if (unmarked?.deref() === target && target.matches(":focus")) {
            focusProgrammatically(target, { preventScroll: true });
          }
        }, 0);
      }
    },
    { capture: true, passive: true },
  );
  listen(
    window,
    "pointerdown",
    (event: PointerEvent) => {
      keyboardInput = false;
      const target = event.target instanceof Element ? event.target : null;
      pointerTargets = [target, target?.closest(PRESSED_CONTROL)].flatMap((element) =>
        element ? [new WeakRef(element)] : [],
      );
    },
    { capture: true, passive: true },
  );
}
