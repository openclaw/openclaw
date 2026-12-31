import { createContext, createSignal } from "solid-js";
import { cancelLayout, scheduleLayout } from "../lib/layout-frame.ts";
import { elementRef } from "../lib/reactive/element-ref.ts";
import type { AppSidebarBase } from "./app-sidebar-base.ts";
import type { SidebarSessionsScrollState } from "./app-sidebar-session-types.ts";
import { observeScrollState } from "./scroll-state-observer.ts";
import { trackSidebarPointer, type SidebarOrderHold } from "./sidebar-session-order.ts";

export const SidebarOrderScope = createContext<
  ((update: (current: SidebarOrderHold | undefined) => SidebarOrderHold | undefined) => void) | null
>(null);

export const SidebarScrollContext = createContext<{
  element(): HTMLElement | undefined;
  content(): HTMLElement | undefined;
  observeContent(): (element: HTMLElement) => void;
  rowFloor(): number;
  captureRowFloor(value: number): void;
  registerWindow(read: () => readonly string[] | undefined): () => void;
  readAnchor(): { key: string; offset: number } | undefined;
  captureAnchor(anchor: { key: string; offset: number }): void;
  subscribeScroll(listener: (delta: number) => void): () => void;
  pointerHold(): SidebarOrderHold | undefined;
} | null>(null);

export function createSidebarScroll(
  host: Pick<
    AppSidebarBase,
    "isConnected" | "navigationView" | "contextualSidebar" | "sidebarSnapshot"
  > & {
    readonly snapshot: { capture(): void };
    effectiveSessionSortMode(): string;
  },
) {
  const restoreLayout = {};
  const positions = new Map<string, number>();
  const anchors = new Map<string, { key: string; offset: number }>();
  const scrollListeners = new Set<(delta: number) => void>();
  const windows = new Set<() => readonly string[] | undefined>();
  let rowFloor: number | undefined;
  const [pointerHold, setPointerHold] = createSignal<SidebarOrderHold>();
  const [state, setState] = createSignal<SidebarSessionsScrollState>("none");
  let presentedKey = "sessions";
  let scroller: HTMLElement | undefined;
  let content: HTMLElement | undefined;
  let observation: ReturnType<typeof observeScrollState> | undefined;
  const key = () =>
    host.navigationView === "sessions"
      ? (host.contextualSidebar?.key ?? "sessions")
      : host.navigationView;
  return {
    state,
    rowFloor: () => rowFloor ?? host.sidebarSnapshot?.rowFloor ?? 32,
    captureRowFloor(value: number) {
      rowFloor = value;
      host.snapshot.capture();
    },
    registerWindow(read: () => readonly string[] | undefined) {
      windows.add(read);
      return () => {
        windows.delete(read);
      };
    },
    windowKeys() {
      const keys = new Set<string>();
      for (const read of windows) {
        const sessionKeys = read();
        if (!sessionKeys) {
          return undefined;
        }
        for (const sessionKey of sessionKeys) {
          keys.add(sessionKey);
        }
      }
      return [...keys];
    },
    element: () => scroller,
    content: () => content,
    observeContent() {
      return elementRef((element: HTMLElement) => {
        if (typeof ResizeObserver === "undefined") {
          return undefined;
        }
        const observer = new ResizeObserver(() => observation?.schedule());
        observer.observe(element);
        return () => observer.disconnect();
      });
    },
    createContentRef() {
      return elementRef((element: HTMLElement) => {
        content = element;
        return () => {
          if (content === element) {
            content = undefined;
          }
        };
      });
    },
    readAnchor: () => anchors.get(key()),
    captureAnchor: (anchor: { key: string; offset: number }) => anchors.set(presentedKey, anchor),
    subscribeScroll(listener: (delta: number) => void) {
      scrollListeners.add(listener);
      return () => {
        scrollListeners.delete(listener);
      };
    },
    pointerHold,
    createRef() {
      return elementRef((element: HTMLElement) => {
        scroller = element;
        const bound = observeScrollState(element, (next) =>
          setState(
            !next.scrollable ? "none" : next.atStart ? "top" : next.atEnd ? "bottom" : "middle",
          ),
        );
        observation = bound;
        const lifetime = new AbortController();
        trackSidebarPointer(element, pointerHold, setPointerHold, host, lifetime.signal);
        return () => {
          cancelLayout(restoreLayout);
          lifetime.abort();
          bound.disconnect();
          if (observation === bound) {
            observation = undefined;
            scroller = undefined;
          }
        };
      });
    },
    capture() {
      if (host.isConnected && key() !== presentedKey && scroller) {
        positions.set(presentedKey, scroller.scrollTop);
      }
    },
    restore() {
      if (!host.isConnected) {
        return;
      }
      const next = key();
      if (next !== presentedKey) {
        presentedKey = next;
        const top = positions.get(next) ?? 0;
        scheduleLayout(restoreLayout, () => () => {
          if (scroller) {
            scroller.scrollTop = top;
          }
          observation?.schedule();
        });
      } else {
        observation?.schedule();
      }
    },
    onScroll: () => {
      if (scroller) {
        const top = scroller.scrollTop;
        const delta = top - (positions.get(presentedKey) ?? 0);
        positions.set(presentedKey, top);
        anchors.delete(presentedKey);
        for (const listener of scrollListeners) {
          listener(delta);
        }
      }
    },
  };
}
