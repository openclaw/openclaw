import { isAndroidBrowserPlatform } from "../lib/browser-platform.ts";
import { listen } from "../lib/reactive/listener.ts";
import { isMobileNavLayout, usesBrowserDrawer } from "./mobile-nav-layout.ts";

const EDGE_SWIPE_START_PX = 32;
const ANDROID_CHAT_EDGE_PX = 80;
const OPEN_DISTANCE_PX = 36;
const FLICK_DISTANCE_PX = 28;
const FLICK_SPEED_PX_PER_MS = 0.32;
const LOCK_DISTANCE_PX = 7;
const DIRECTION_RATIO = 1.25;
const HORIZONTAL_DRAG_CONTROLS =
  "input, textarea, select, [role='slider'], [contenteditable]:not([contenteditable='false'])";

function ownsHorizontalDrag(target: Element, extendedEdge: boolean): boolean {
  if (target.matches(HORIZONTAL_DRAG_CONTROLS)) {
    return true;
  }
  if (
    extendedEdge &&
    target.matches("a[href], canvas, video, audio, pre, table, openclaw-canvas-widget-view")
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
  const leftEdge = style.direction === "rtl" ? target.clientWidth - target.scrollWidth : 0;
  return extendedEdge || target.scrollLeft > leftEdge + 1;
}

type Swipe = {
  identifier: number;
  startX: number;
  startY: number;
  startTime: number;
  lockedHorizontal: boolean;
};

export type NavDrawerHost = Pick<HTMLElement, "isConnected"> & {
  readonly element: HTMLElement;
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

  private canOpen(mobileLayout = isMobileNavLayout()): boolean {
    return (
      mobileLayout &&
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

  private readonly cancel = (): void => this.reset();

  private readonly handleStart = (event: TouchEvent): void => {
    this.reset();
    const mobileLayout = isMobileNavLayout();
    if (!this.canOpen(mobileLayout) || event.touches.length !== 1) {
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
    if (usesBrowserDrawer(mobileLayout)) {
      if (touch.clientX > window.innerWidth / 2) {
        return;
      }
    } else if (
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
      startTime: event.timeStamp,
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
    const distanceX = Math.abs(deltaX);
    const distanceY = Math.abs(deltaY);
    if (Math.max(distanceX, distanceY) < LOCK_DISTANCE_PX) {
      return;
    }
    if (deltaX >= distanceY * DIRECTION_RATIO) {
      swipe.lockedHorizontal = true;
      event.preventDefault();
      if (deltaX >= OPEN_DISTANCE_PX) {
        this.reset();
        this.requestOpen();
      }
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
    this.reset();
    if (!swipe || !touch || !swipe.lockedHorizontal || !this.canOpen()) {
      return;
    }
    const deltaX = touch.clientX - swipe.startX;
    const deltaY = Math.abs(touch.clientY - swipe.startY);
    const elapsed = event.timeStamp - swipe.startTime;
    const flick =
      deltaX >= FLICK_DISTANCE_PX && elapsed > 0 && deltaX / elapsed >= FLICK_SPEED_PX_PER_MS;
    if (deltaX >= deltaY * DIRECTION_RATIO && (deltaX >= OPEN_DISTANCE_PX || flick)) {
      this.requestOpen();
    }
  };
}
