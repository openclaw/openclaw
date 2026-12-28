import { listen } from "./reactive/listener.ts";

const TEXT_ENTRY = 'input:not([type="checkbox"], [type="radio"]), textarea, select';
const MODIFIER_KEYS = new Set(["Alt", "AltGraph", "CapsLock", "Control", "Meta", "Shift"]);

let keyboardInput = false;
let unmarked: WeakRef<HTMLElement> | undefined;
let pointerTarget: WeakRef<Element> | undefined;

/** The element last pressed anywhere on the page. WebKit does not focus a clicked link or button. */
export function lastPointerTarget(): Element | undefined {
  const target = pointerTarget?.deref();
  return target?.isConnected ? target : undefined;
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
      pointerTarget = event.target instanceof Element ? new WeakRef(event.target) : undefined;
    },
    { capture: true, passive: true },
  );
}
