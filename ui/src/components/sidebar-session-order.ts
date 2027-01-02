import { anchorFromNavigationEvent } from "../lib/navigation-click.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";

export type SidebarOrderHold = {
  section?: string;
  editors?: number;
  settle?: () => void;
  arrange(
    current: readonly SidebarRecentSession[],
    previous: readonly SidebarRecentSession[],
  ): readonly SidebarRecentSession[];
  display?(rows: readonly SidebarRecentSession[]): readonly SidebarRecentSession[];
};

const APPROACH_MS = 1500;
const PRESS_TIMEOUT_MS = 5000;
const TOUCH_CLICK_GRACE_MS = 400;

export function holdSessionOrder(
  current: readonly SidebarRecentSession[],
  previous: readonly SidebarRecentSession[],
): readonly SidebarRecentSession[] {
  if (current === previous) {
    return current;
  }
  const remaining = new Map(current.map((row) => [row.key, row]));
  const held: SidebarRecentSession[] = [];
  for (const row of previous) {
    const next = remaining.get(row.key);
    if (next) {
      const children = holdSessionOrder(next.children, row.children);
      held.push(children === next.children ? next : { ...next, children });
      remaining.delete(row.key);
    }
  }
  held.push(...remaining.values());
  return held.every((row, index) => row === current[index]) ? current : held;
}

function createPointerHold(section: string, settle: () => void): SidebarOrderHold {
  let displayed: readonly SidebarRecentSession[] = [];
  return {
    section,
    settle,
    arrange(current, previous) {
      displayed = holdSessionOrder(current, previous);
      return displayed;
    },
    display(rows) {
      const keys = new Set(displayed.map((row) => row.key));
      let index = 0;
      return rows.map((row) => (keys.has(row.key) ? displayed[index++]! : row));
    },
  };
}

const rowAt = (event: Event) =>
  event.target instanceof Element
    ? event.target.closest(".sidebar-session-window [data-session-key]")
    : null;
const sectionOf = (row: Element | null) =>
  row?.closest<HTMLElement>("[data-session-section]")?.dataset.sessionSection;

export function trackSidebarPointer(
  list: HTMLElement,
  pointerHold: () => SidebarOrderHold | undefined,
  setPointerHold: (hold: SidebarOrderHold | undefined) => void,
  host: { effectiveSessionSortMode(): string },
  signal: AbortSignal,
) {
  let touchedLink: HTMLAnchorElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let aimed: { row: Element; top: number; scrollTop: number } | undefined;
  const drift = () =>
    aimed?.row.isConnected ? aimed.row.getBoundingClientRect().top - aimed.top : 0;
  const settle = () => {
    const shift = drift();
    if (aimed && shift) {
      list.scrollTop += shift;
      aimed.scrollTop = list.scrollTop;
    }
  };
  const release = () => {
    clearTimeout(timer);
    setPointerHold(undefined);
  };
  const schedule = (milliseconds: number) => {
    clearTimeout(timer);
    timer = setTimeout(release, milliseconds);
  };
  const releaseSoon = (milliseconds = 0) => {
    if (pointerHold()) {
      schedule(milliseconds);
    }
  };
  const hold = (event: PointerEvent, milliseconds: number) => {
    const row = rowAt(event);
    const section = sectionOf(row);
    if (
      !row ||
      section === undefined ||
      !event.isPrimary ||
      host.effectiveSessionSortMode() !== "updated"
    ) {
      return;
    }
    aimed = { row, top: row.getBoundingClientRect().top, scrollTop: list.scrollTop };
    if (pointerHold()?.section !== section) {
      setPointerHold(createPointerHold(section, settle));
    }
    schedule(milliseconds);
  };
  const approach = (event: PointerEvent) => {
    if (event.pointerType === "touch") {
      return;
    }
    if (pointerHold() && pointerHold()?.section !== sectionOf(rowAt(event))) {
      release();
    }
    if (!event.buttons) {
      hold(event, APPROACH_MS);
    }
  };
  listen(list, "pointermove", approach, { signal });
  listen(
    list,
    "pointerdown",
    (event) => {
      if (event.isPrimary) {
        const link = event.pointerType === "touch" ? anchorFromNavigationEvent(event) : null;
        touchedLink = link?.classList.contains("sidebar-recent-session__link") ? link : null;
      }
      if (event.button === 0) {
        hold(event, PRESS_TIMEOUT_MS);
      }
    },
    { signal },
  );
  listen(
    list,
    "pointerup",
    (event) => {
      if (event.isPrimary) {
        releaseSoon(event.pointerType === "touch" ? TOUCH_CLICK_GRACE_MS : 0);
      }
    },
    { signal },
  );
  listen(
    list,
    "pointercancel",
    () => {
      touchedLink = null;
      release();
    },
    { signal },
  );
  listen(
    list,
    "pointerleave",
    (event) => {
      if (event.pointerType !== "touch") {
        release();
      }
    },
    { signal },
  );
  listen(list, "dragstart", release, { signal });
  listen(
    document,
    "keydown",
    (event) => {
      if (!["Alt", "Control", "Meta", "Shift"].includes(event.key)) {
        release();
      }
    },
    { signal },
  );
  listen(signal, "abort", () => releaseSoon());
  listen(list, "wheel", release, { passive: true, signal });
  listen(
    list,
    "scroll",
    () => {
      if (pointerHold() && list.scrollTop !== aimed?.scrollTop && Math.abs(drift()) >= 1) {
        release();
      }
    },
    { passive: true, signal },
  );
  listen(
    list,
    "click",
    (event) => {
      const link = touchedLink;
      touchedLink = null;
      releaseSoon();
      if (link && event.detail !== 0 && anchorFromNavigationEvent(event) !== link) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    { capture: true, signal },
  );
}
