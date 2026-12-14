import { createChangeListeners } from "../../../src/shared/listeners.ts";
import { listen } from "./reactive/listener.ts";

const TOUCH_ONLY_QUERY = "(any-hover: none) and (any-pointer: coarse)";
const HARDWARE_ONLY_KEYS = new Set([
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

const changes = createChangeListeners({ snapshot: true });
const touchOnly = globalThis.matchMedia?.(TOUCH_ONLY_QUERY);
let hardwareKeyboard = false;

export const keyboardHints = {
  touchOnly: () => touchOnly?.matches ?? false,
  visible: () => hardwareKeyboard || !touchOnly?.matches,
  subscribe: changes.subscribe,
};

function isHardwareKeyboardEvent(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229 || event.key === "Unidentified") {
    return false;
  }
  if (event.metaKey || event.ctrlKey || event.altKey || HARDWARE_ONLY_KEYS.has(event.key)) {
    return true;
  }
  const target = event.composedPath()[0];
  return !(
    target instanceof HTMLElement &&
    (target.isContentEditable || target.matches("input, textarea, select"))
  );
}

export function installKeyboardHints(view: Window = window): void {
  if (touchOnly) {
    listen(touchOnly, "change", changes.publish);
  }
  const stop = listen(
    view,
    "keydown",
    (event) => {
      if (isHardwareKeyboardEvent(event)) {
        hardwareKeyboard = true;
        stop();
        changes.publish();
      }
    },
    true,
  );
}
