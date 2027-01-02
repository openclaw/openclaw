import { listen } from "../lib/reactive/listener.ts";

export const MOBILE_NAV_MAX_WIDTH = 900;
export const COMPACT_WIDTH = 932;
export const COMPACT_HEIGHT = 500;
export const COMPACT_LANDSCAPE = `(max-width: ${COMPACT_WIDTH}px) and (max-height: ${COMPACT_HEIGHT}px) and (orientation: landscape)`;
export const KEYBOARD_MIN_SHRINK = 80;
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
type ChatDrawerKeyboard = {
  matches(): boolean;
  track(focused: boolean, keyboard: boolean): void;
  setOpen(open: boolean): void;
  blur(target: EventTarget | null): void;
  rotate(): void;
  dispose(): void;
};
type ChatDrawerFactory = (
  viewport: VisualViewport,
  isChatRoute: () => boolean,
  visibleHeight: () => number,
  schedule: () => void,
) => ChatDrawerKeyboard;
let createDrawer: ChatDrawerFactory | undefined;
let drawer: ChatDrawerKeyboard | undefined;

const listeners = new Set<() => void>();

export const shellViewport = {
  compactHeaderQuery: `(max-width: 640px), ${COMPACT_LANDSCAPE}`,
  registerChatDrawerKeyboard(create: ChatDrawerFactory): void {
    createDrawer = create;
  },
  setNavDrawerOpen(open: boolean): void {
    drawer?.setOpen(open);
  },
  get drawerKeyboard(): boolean {
    return drawer?.matches() ?? false;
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
  const visibleHeight = (layoutHeight = root.clientHeight || window.innerHeight) =>
    viewport.height > 0 ? viewport.height : layoutHeight;
  const trackChatInput = (focused: boolean, keyboard: boolean) => {
    if (focused && isChatRoute) {
      drawer ??= createDrawer?.(viewport, isChatRoute, visibleHeight, schedule);
    }
    drawer?.track(focused, keyboard);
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
  const stops = [
    listen(viewport, "resize", schedule),
    listen(viewport, "scroll", schedule),
    listen(window, "resize", schedule),
    listen(window, "orientationchange", () => {
      checkFit = true;
      drawer?.rotate();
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
      drawer?.blur(event.target);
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
    drawer?.dispose();
    drawer = undefined;
    publish(undefined);
  };
}
