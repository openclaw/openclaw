import { isAndroidBrowserPlatform } from "../lib/browser-platform.ts";
import { listen } from "../lib/reactive/listener.ts";
import { isMobileNavLayout } from "./mobile-nav-layout.ts";

const EDGE_SWIPE_START_PX = 32;
const ANDROID_CHAT_EDGE_PX = 80;
const MIN_OPEN_DISTANCE_PX = 44;
const OPEN_RATIO = 0.15;
const LOCK_DISTANCE_PX = 7;
const DIRECTION_RATIO = 1.25;
// Controls that use horizontal drags themselves. Links and buttons are absent
// on purpose: a drag past the tap slop never activates them.
const HORIZONTAL_DRAG_CONTROLS =
  "input, textarea, select, [role='slider'], [contenteditable]:not([contenteditable='false'])";

function ownsHorizontalDrag(target: Element, extendedEdge: boolean): boolean {
  if (target.matches(HORIZONTAL_DRAG_CONTROLS)) {
    return true;
  }
  if (
    extendedEdge &&
    target.matches("canvas, video, audio, pre, table, openclaw-canvas-widget-view")
  ) {
    return true;
  }
  const overflows = target instanceof HTMLElement && target.scrollWidth > target.clientWidth + 1;
  if (!extendedEdge && !overflows) {
    return false;
  }
  const style = getComputedStyle(target);
  if (extendedEdge && style.touchAction === "none") {
    return true;
  }
  if (!overflows || (style.overflowX !== "auto" && style.overflowX !== "scroll")) {
    return false;
  }
  // RTL scrollers rest at scrollLeft 0 and scroll left through negative offsets.
  const leftEdge = style.direction === "rtl" ? target.clientWidth - target.scrollWidth : 0;
  // Outside the original edge, leave the whole scroller to its content.
  return extendedEdge || target.scrollLeft > leftEdge + 1;
}

type Swipe = {
  identifier: number;
  startX: number;
  startY: number;
  lockedHorizontal: boolean;
};

export type NavDrawerHost = Pick<HTMLElement, "isConnected"> & {
  readonly element: HTMLElement;
  readonly navDrawerElement?: HTMLElement;
  readonly onboardingMode: boolean;
  readonly initialConnectionPending?: boolean;
  readonly navDrawerOpen: boolean;
};

export class NavDrawerSwipeOwner {
  private swipe: Swipe | null = null;
  private stops: (() => void)[] = [];

  constructor(
    private readonly host: NavDrawerHost,
    private readonly requestOpen: () => void,
  ) {}

  private canOpen(): boolean {
    return (
      isMobileNavLayout() &&
      !this.host.navDrawerOpen &&
      !this.host.onboardingMode &&
      !this.host.initialConnectionPending &&
      !document.openClawModalLayers?.size
    );
  }

  connect(): void {
    this.stops = [
      listen(this.host.element, "touchstart", this.handleStart, { passive: true }),
      listen(this.host.element, "touchmove", this.handleMove, { passive: false }),
      listen(this.host.element, "touchend", this.handleEnd, { passive: true }),
      listen(this.host.element, "touchcancel", this.cancel, { passive: true }),
    ];
  }

  disconnect(): void {
    this.stops.forEach((stop) => stop());
    this.reset();
  }

  reset(): void {
    this.swipe = null;
  }

  private openAfterSwipe(deltaX: number): void {
    const width = this.host.navDrawerElement?.getBoundingClientRect().width ?? 0;
    if (deltaX >= Math.max(MIN_OPEN_DISTANCE_PX, width * OPEN_RATIO)) {
      // Commit once intent is clear; a held gesture must not leave clipped
      // navigation text and a non-interactive scrim sitting over the chat.
      this.reset();
      this.requestOpen();
    }
  }

  private readonly cancel = (): void => this.reset();

  private readonly handleStart = (event: TouchEvent): void => {
    this.reset();
    if (!this.canOpen() || event.touches.length !== 1) {
      return;
    }
    const touch = event.touches[0];
    if (!touch) {
      return;
    }
    const path = event.composedPath();
    const content = path.find(
      (target): target is HTMLElement =>
        target instanceof HTMLElement && target.classList.contains("content"),
    );
    if (!content) {
      return;
    }
    const offset = touch.clientX - content.getBoundingClientRect().left;
    const extendedEdge = offset > EDGE_SWIPE_START_PX;
    // Android owns Back at the screen edge. Give the transcript a reachable
    // strip beside it, still measured from the content's safe-area inset.
    if (
      extendedEdge &&
      (offset > ANDROID_CHAT_EDGE_PX ||
        !isAndroidBrowserPlatform() ||
        !path.some(
          (target) => target instanceof Element && target.classList.contains("chat-thread"),
        ))
    ) {
      return;
    }
    const blocked = path
      .slice(0, path.indexOf(content))
      .some((target) => target instanceof Element && ownsHorizontalDrag(target, extendedEdge));
    if (blocked) {
      return;
    }
    this.swipe = {
      identifier: touch.identifier,
      startX: touch.clientX,
      startY: touch.clientY,
      lockedHorizontal: false,
    };
  };

  private readonly handleMove = (event: TouchEvent): void => {
    const swipe = this.swipe;
    const touch = swipe
      ? Array.from(event.touches).find((candidate) => candidate.identifier === swipe.identifier)
      : undefined;
    if (!this.canOpen() || !swipe || event.touches.length !== 1 || !touch) {
      this.cancel();
      return;
    }
    const deltaX = touch.clientX - swipe.startX;
    const deltaY = touch.clientY - swipe.startY;
    if (swipe.lockedHorizontal) {
      event.preventDefault();
      this.openAfterSwipe(deltaX);
      return;
    }
    const distanceX = Math.abs(deltaX);
    const distanceY = Math.abs(deltaY);
    if (Math.max(distanceX, distanceY) < LOCK_DISTANCE_PX) {
      return;
    }
    if (deltaX > 0 && distanceX >= distanceY * DIRECTION_RATIO) {
      swipe.lockedHorizontal = true;
      event.preventDefault();
      this.openAfterSwipe(deltaX);
    } else if (deltaX <= -LOCK_DISTANCE_PX || distanceY >= distanceX * DIRECTION_RATIO) {
      this.reset();
    }
  };

  private readonly handleEnd = (event: TouchEvent): void => {
    const swipe = this.swipe;
    const touch = swipe
      ? Array.from(event.changedTouches).find(
          (candidate) => candidate.identifier === swipe.identifier,
        )
      : undefined;
    if (!swipe || !touch || !swipe.lockedHorizontal || !this.canOpen()) {
      this.reset();
      return;
    }
    const deltaX = touch.clientX - swipe.startX;
    this.openAfterSwipe(deltaX);
    this.reset();
  };
}
