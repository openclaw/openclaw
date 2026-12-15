import { createContext, createSignal, onSettled, useContext } from "solid-js";
import { createTimeout } from "../lib/reactive/timers.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";
import { SidebarScrollContext } from "./sidebar-context-controller.ts";

const APPROACH_MS = 1500;
const PRESS_TIMEOUT_MS = 5000;
const TOUCH_CLICK_GRACE_MS = 400;

export function createSidebarOrderScope(sortByActivity: () => boolean) {
  const scroll = useContext(SidebarScrollContext);
  const [holds, setHolds] = createSignal(0);
  function hold() {
    setHolds((count) => count + 1);
    return () => setHolds((count) => count - 1);
  }
  let release: (() => void) | undefined;
  const timeout = createTimeout(endPointer);
  function endPointer() {
    if (!release) {
      return;
    }
    timeout.cancel();
    release();
    release = undefined;
  }
  onSettled(() => scroll?.subscribeScroll(endPointer));
  return {
    held: () => holds() > 0,
    hold,
    endPointer,
    approach(event: PointerEvent) {
      if (event.isPrimary && !event.buttons && event.pointerType !== "touch" && sortByActivity()) {
        release ??= hold();
        timeout.schedule(APPROACH_MS);
      }
    },
    press(event: PointerEvent) {
      if (event.isPrimary && event.button === 0 && sortByActivity()) {
        release ??= hold();
        timeout.schedule(PRESS_TIMEOUT_MS);
      }
    },
    lift(event: PointerEvent) {
      if (release && event.isPrimary) {
        timeout.schedule(event.pointerType === "touch" ? TOUCH_CLICK_GRACE_MS : 0);
      }
    },
  };
}

export const SidebarOrderScope = createContext<ReturnType<typeof createSidebarOrderScope> | null>(
  null,
);

export function holdSessionOrder(
  current: readonly SidebarRecentSession[],
  previous: readonly SidebarRecentSession[] | undefined,
  isHeld: (() => boolean) | undefined,
): readonly SidebarRecentSession[] {
  if (current.length < 2 || !previous?.length || !isHeld?.() || current === previous) {
    return current;
  }
  const remaining = new Map(current.map((row) => [row.key, row]));
  const held: SidebarRecentSession[] = [];
  for (const row of previous) {
    const next = remaining.get(row.key);
    if (next) {
      held.push(next);
      remaining.delete(row.key);
    }
  }
  return [...held, ...remaining.values()];
}
