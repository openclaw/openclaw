/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import { NavDrawerSwipeOwner } from "./nav-drawer-swipe.runtime.ts";
vi.mock("./mobile-nav-layout.ts", () => ({ isMobileNavLayout: () => true }));
const previousLayers = document.openClawModalLayers;
let owner: NavDrawerSwipeOwner | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  owner?.disconnect();
  host?.remove();
  document.openClawModalLayers = previousLayers;
});

function setupSwipe(target = "p", connecting = false) {
  document.openClawModalLayers = new Set();
  const element = document.createElement("div");
  host = element;
  element.innerHTML =
    `<div class="content"><div class="chat-thread"><${target}></${target}></div></div>` +
    '<nav class="shell-nav"></nav><div class="shell-nav-backdrop"></div>';
  document.body.append(element);
  const open = vi.fn();
  owner = new NavDrawerSwipeOwner(
    {
      element,
      get isConnected() {
        return element.isConnected;
      },
      onboardingMode: false,
      initialConnectionPending: connecting,
      navDrawerOpen: false,
    },
    open,
  );
  owner.connect();
  const touch = (type: string, x: number, y = 100, timeStamp = 0) => {
    const event = new Event(type, { bubbles: true, cancelable: true, composed: true });
    const points = [{ identifier: 1, clientX: x, clientY: y }];
    Object.defineProperties(event, {
      timeStamp: { value: timeStamp },
      touches: { value: type === "touchend" ? [] : points },
      changedTouches: { value: points },
    });
    element.querySelector(target)!.dispatchEvent(event);
    return event;
  };
  return { touch, open };
}

it.each([
  { gesture: "quick flick", dx: 32, dy: 3, ms: 95, opens: true },
  { gesture: "slow drift", dx: 32, dy: 3, ms: 280, opens: false },
  { gesture: "small flick", dx: 24, dy: 1, ms: 40, opens: false },
  { gesture: "steady swipe", dx: 36, dy: 5, ms: 300, opens: true },
  { gesture: "turn into a scroll", dx: 55, dy: 80, ms: 110, opens: false },
])("distinguishes a $gesture from other edge gestures", ({ dx, dy, ms, opens }) => {
  const { touch, open } = setupSwipe();
  touch("touchstart", 20, 100, 1000);
  touch("touchmove", 32, 102, 1020);
  touch("touchmove", 20 + dx, 100 + dy, 1000 + ms - 5);
  touch("touchend", 20 + dx, 100 + dy, 1000 + ms);
  expect(open).toHaveBeenCalledTimes(opens ? 1 : 0);
});

it.each([
  { gesture: "pauses", endX: 52, ms: 300 },
  { gesture: "pulls back", endX: 30, ms: 80 },
])("waits for release when a short flick $gesture", ({ endX, ms }) => {
  const { touch, open } = setupSwipe();
  touch("touchstart", 20, 100, 1000);
  touch("touchmove", 52, 100, 1050);
  expect(open).not.toHaveBeenCalled();
  touch("touchend", endX, 100, 1000 + ms);
  expect(open).not.toHaveBeenCalled();
});

it.each([
  { modal: "none", startX: 24 },
  { modal: "before", startX: 24 },
  { modal: "during", startX: 24 },
  { modal: "connecting", startX: 24 },
  { modal: "none", startX: 32 },
  { modal: "none", startX: 33 },
  { modal: "none", startX: 160 },
  { modal: "none", startX: 56, android: true, target: "p", opens: true },
  { modal: "none", startX: 56, android: true, target: "canvas", opens: false },
  { modal: "none", startX: 81, android: true, target: "p", opens: false },
])(
  "opens only from the left edge when navigation is available ($modal, x=$startX)",
  ({ modal, startX, android, target = "video", opens }) => {
    if (android) {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Android 14)");
    }
    const { touch, open } = setupSwipe(target, modal === "connecting");
    if (modal === "before") {
      document.openClawModalLayers.add(document.createElement("div"));
    }
    touch("touchstart", startX);
    if (modal === "during") {
      document.openClawModalLayers.add(document.createElement("div"));
    }
    const move = touch("touchmove", startX + 100);
    touch("touchend", startX + 100);
    const shouldOpen = opens ?? (modal === "none" && startX <= 32);
    expect(move.defaultPrevented).toBe(shouldOpen);
    expect(open).toHaveBeenCalledTimes(shouldOpen ? 1 : 0);
  },
);

it("preserves menu focus when gesture support connects to an open drawer", () => {
  const element = document.createElement("div");
  host = element;
  const drawer = element.appendChild(document.createElement("nav"));
  drawer.className = "shell-nav";
  const first = drawer.appendChild(document.createElement("button"));
  const selected = drawer.appendChild(document.createElement("button"));
  for (const button of [first, selected]) {
    Object.defineProperty(button, "checkVisibility", { value: () => true });
  }
  document.body.append(element);
  selected.focus();
  owner = new NavDrawerSwipeOwner(
    {
      element,
      get isConnected() {
        return element.isConnected;
      },
      onboardingMode: false,
      navDrawerOpen: true,
    },
    vi.fn(),
  );

  owner.connect();

  expect(document.activeElement).toBe(selected);
});
