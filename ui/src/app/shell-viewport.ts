import { listen } from "../lib/reactive/listener.ts";

export const MOBILE_NAV_MAX_WIDTH = 900;
const COMPACT_WIDTH = 932;
const COMPACT_HEIGHT = 500;
export const COMPACT_LANDSCAPE = `(max-width: ${COMPACT_WIDTH}px) and (max-height: ${COMPACT_HEIGHT}px) and (orientation: landscape)`;
const KEYBOARD_MIN_SHRINK = 80;
const KEYBOARD_DISMISS_MS = 500;
const PRESS_AND_HOLD_MS = 300;

type ShellViewportSnapshot = Readonly<{
  width: number;
  layoutHeight: number;
  height: number;
  offsetTop: number;
  nativeScale: boolean;
  keyboardVisible: boolean;
  focusHeight: number | null;
}>;

let snapshot: ShellViewportSnapshot | undefined;
let drawerKeyboard: (() => boolean) | undefined;
let drawerChanged: ((open: boolean) => void) | undefined;
const listeners = new Set<() => void>();

export const shellViewport = {
  setNavDrawerOpen(open: boolean): void {
    drawerChanged?.(open);
  },
  get drawerKeyboard(): boolean {
    return drawerKeyboard?.() ?? false;
  },
  get snapshot(): ShellViewportSnapshot | undefined {
    return snapshot;
  },
  subscribe(notify: () => void): () => void {
    listeners.add(notify);
    return () => listeners.delete(notify);
  },
};

function publish(next: ShellViewportSnapshot | undefined): void {
  snapshot = next;
  listeners.forEach((notify) => notify());
}

function hasKeyboardFocus(): boolean {
  let target = document.activeElement;
  while (target?.shadowRoot?.activeElement) {
    target = target.shadowRoot.activeElement;
  }
  if (target instanceof HTMLTextAreaElement) {
    return !target.readOnly && !target.disabled;
  }
  if (target instanceof HTMLInputElement) {
    return (
      !target.readOnly &&
      !target.disabled &&
      ![
        "button",
        "checkbox",
        "color",
        "file",
        "hidden",
        "image",
        "radio",
        "range",
        "reset",
        "submit",
      ].includes(target.type)
    );
  }
  return target instanceof HTMLElement && target.isContentEditable;
}

function consumesVerticalPan(path: readonly EventTarget[], deltaY: number): boolean {
  for (const target of path) {
    if (!(target instanceof Element) || target === document.documentElement) {
      continue;
    }
    if (target.scrollHeight - target.clientHeight < 1) {
      continue;
    }
    const overflow = getComputedStyle(target).overflowY;
    if (overflow !== "auto" && overflow !== "scroll") {
      continue;
    }
    if (
      deltaY > 0
        ? target.scrollTop > 0
        : target.scrollTop + target.clientHeight < target.scrollHeight - 1
    ) {
      return true;
    }
  }
  return false;
}

function lockKeyboardPan(viewport: VisualViewport): () => void {
  let start: { x: number; y: number; time: number } | null = null;
  let block: boolean | null = null;
  const stops = [
    listen(
      document,
      "touchstart",
      (event: TouchEvent) => {
        const touch = event.touches.length === 1 ? event.touches[0] : undefined;
        start = touch ? { x: touch.clientX, y: touch.clientY, time: event.timeStamp } : null;
        block = null;
      },
      { passive: true, capture: true },
    ),
    listen(
      document,
      "touchmove",
      (event: TouchEvent) => {
        const touch = event.touches.length === 1 ? event.touches[0] : undefined;
        if (!start || !touch) {
          return;
        }
        if (block === null) {
          const deltaX = touch.clientX - start.x;
          const deltaY = touch.clientY - start.y;
          if (deltaY === 0 || Math.abs(deltaX) > Math.abs(deltaY)) {
            return;
          }
          block =
            event.timeStamp - start.time < PRESS_AND_HOLD_MS &&
            !(deltaY > 0 && viewport.offsetTop > 0) &&
            !consumesVerticalPan(event.composedPath(), deltaY);
        }
        if (block && event.cancelable) {
          event.preventDefault();
        }
      },
      { passive: false, capture: true },
    ),
  ];
  return () => stops.forEach((stop) => stop());
}

function refreshStandaloneViewportFit(): (() => void) | undefined {
  if (
    !window.matchMedia?.(
      "(display-mode: standalone) and (orientation: landscape) and (height < 100lvh)",
    ).matches
  ) {
    return undefined;
  }
  const meta = document.getElementsByName("viewport").item(0);
  if (!(meta instanceof HTMLMetaElement) || !meta.content.includes("viewport-fit=cover")) {
    return undefined;
  }
  const original = meta.content;
  const temporary = original.replace("viewport-fit=cover", "viewport-fit=contain");
  meta.content = temporary;
  const restore = () => {
    if (meta.content === temporary) {
      meta.content = original;
    }
  };
  const frame = requestAnimationFrame(restore);
  return () => {
    cancelAnimationFrame(frame);
    restore();
  };
}

export function connectShellViewport(isChatRoute?: () => boolean): () => void {
  const viewport = window.visualViewport;
  if (!viewport) {
    return () => {};
  }
  const root = document.documentElement;
  const landscapeBrowser = window.matchMedia?.(
    "(display-mode: browser) and (pointer: coarse) and (orientation: landscape)",
  );
  let frame: number | null = null;
  let checkFit = true;
  let restoreFit: (() => void) | undefined;
  let focusHeight: number | null = null;
  let width = root.clientWidth || window.innerWidth;
  let unlockPan: (() => void) | null = null;
  let portrait: { width: number; height: number } | undefined;
  let chatWidth = 0;
  let chatHeight = 0;
  let dismissal: number | undefined;
  let drawerHold = false;
  const drawerLayout = (layoutWidth: number, height: number) =>
    (layoutWidth <= MOBILE_NAV_MAX_WIDTH && height >= layoutWidth) ||
    (layoutWidth <= COMPACT_WIDTH && height <= COMPACT_HEIGHT);
  const holdingDrawer = () => drawerHold || dismissal !== undefined;
  const visibleHeight = (layoutHeight = root.clientHeight || window.innerHeight) =>
    viewport.height > 0 ? viewport.height : layoutHeight;
  drawerKeyboard = () => {
    const height = visibleHeight();
    return (
      chatWidth === window.innerWidth &&
      drawerLayout(chatWidth, chatHeight) &&
      (holdingDrawer() ||
        chatHeight - window.innerHeight >= KEYBOARD_MIN_SHRINK ||
        (viewport.scale === 1 &&
          (chatHeight - height >= KEYBOARD_MIN_SHRINK ||
            (Math.round(height) <= chatHeight && window.innerHeight > chatHeight)))) &&
      isChatRoute?.() === true
    );
  };
  const inChatComposer = (target: EventTarget | null) =>
    target instanceof Element &&
    target.closest("openclaw-chat-pane .agent-chat__composer-combobox");
  const trackChatInput = (focused: boolean, keyboard: boolean) => {
    const { innerWidth, innerHeight } = window;
    if (
      (!focused || drawerHold) &&
      holdingDrawer() &&
      Math.round(visibleHeight()) < Math.max(chatHeight, innerHeight) &&
      shellViewport.drawerKeyboard
    ) {
      return;
    }
    window.clearTimeout(dismissal);
    dismissal = undefined;
    drawerHold = false;
    if (!focused || !inChatComposer(document.activeElement) || !isChatRoute?.()) {
      chatWidth = 0;
      portrait = undefined;
      return;
    }
    if (
      innerHeight >= innerWidth &&
      (portrait?.width !== innerWidth || innerHeight > portrait.height)
    ) {
      portrait = { width: innerWidth, height: innerHeight };
    }
    if (portrait?.width === innerWidth) {
      chatHeight = portrait.height;
    } else if (
      innerWidth !== chatWidth ||
      (!keyboard && Math.round(viewport.height) === innerHeight)
    ) {
      chatHeight = innerHeight;
    }
    chatWidth = innerWidth;
  };
  const update = () => {
    frame = null;
    const layoutHeight = root.clientHeight || window.innerHeight;
    const nextWidth = root.clientWidth || window.innerWidth;
    const height = visibleHeight(layoutHeight);
    const offsetTop = Math.max(0, viewport.offsetTop);
    const focused = hasKeyboardFocus();
    if (width !== nextWidth || !focused) {
      focusHeight = focused ? layoutHeight : null;
    }
    width = nextWidth;
    if (focused) {
      focusHeight ??= Math.max(layoutHeight, height);
    }
    const nativeScale = viewport.scale === 1;
    const keyboard =
      nativeScale &&
      focused &&
      Math.max(layoutHeight, focusHeight ?? 0) - height >= KEYBOARD_MIN_SHRINK;
    trackChatInput(focused, keyboard);
    if (checkFit || (snapshot?.keyboardVisible && !keyboard && !focused)) {
      checkFit = false;
      restoreFit?.();
      restoreFit = nativeScale ? refreshStandaloneViewportFit() : undefined;
    }
    if (nativeScale && viewport.height > 0 && landscapeBrowser?.matches) {
      root.style.setProperty("--shell-canvas-height", "min(100lvh, var(--shell-viewport-height))");
    } else {
      root.style.removeProperty("--shell-canvas-height");
    }
    root.toggleAttribute("data-shell-keyboard", keyboard);
    if (keyboard) {
      root.style.setProperty("--shell-safe-area-bottom", "0px");
      unlockPan ??= lockKeyboardPan(viewport);
    } else {
      root.style.removeProperty("--shell-safe-area-bottom");
      unlockPan?.();
      unlockPan = null;
    }

    if (nativeScale) {
      root.style.setProperty("--shell-visible-height", `${height}px`);
      root.style.setProperty("--shell-viewport-height", `${height + offsetTop}px`);
    } else {
      root.style.removeProperty("--shell-viewport-height");
      root.style.removeProperty("--shell-visible-height");
    }
    publish({
      width,
      layoutHeight,
      height,
      offsetTop,
      nativeScale,
      keyboardVisible: keyboard,
      focusHeight,
    });
  };
  const schedule = () => {
    frame ??= requestAnimationFrame(update);
  };
  const releaseDrawer = () => {
    if (!holdingDrawer()) {
      chatWidth = 0;
      schedule();
    }
  };
  drawerChanged = (open) => {
    if (open) {
      drawerHold = shellViewport.drawerKeyboard;
    } else if (drawerHold) {
      drawerHold = false;
      releaseDrawer();
    }
  };
  const stops = [
    listen(viewport, "resize", schedule),
    listen(viewport, "scroll", schedule),
    listen(window, "resize", schedule),
    listen(window, "orientationchange", () => {
      checkFit = true;
      if (holdingDrawer()) {
        chatWidth = 0;
      }
      schedule();
    }),
    listen(document, "focusin", () => {
      if (hasKeyboardFocus()) {
        focusHeight ??= visibleHeight();
        trackChatInput(true, snapshot?.keyboardVisible === true);
      }
      schedule();
    }),
    listen(document, "focusout", (event) => {
      if (dismissal === undefined && shellViewport.drawerKeyboard && inChatComposer(event.target)) {
        dismissal = window.setTimeout(() => {
          dismissal = undefined;
          releaseDrawer();
        }, KEYBOARD_DISMISS_MS);
      }
      schedule();
    }),
  ];
  update();
  return () => {
    stops.forEach((stop) => stop());
    restoreFit?.();
    unlockPan?.();
    if (frame !== null) {
      cancelAnimationFrame(frame);
    }
    root.style.removeProperty("--shell-canvas-height");
    root.style.removeProperty("--shell-viewport-height");
    root.style.removeProperty("--shell-visible-height");
    root.style.removeProperty("--shell-safe-area-bottom");
    root.removeAttribute("data-shell-keyboard");
    window.clearTimeout(dismissal);
    drawerChanged = undefined;
    drawerKeyboard = undefined;
    publish(undefined);
  };
}
