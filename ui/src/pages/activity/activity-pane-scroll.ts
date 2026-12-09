import type { HistoryEntryLifecycle } from "../../app/browser.ts";
import { cancelLayout, scheduleLayout } from "../../lib/layout-frame.ts";

export type ActivityHistoryChange = Parameters<
  Parameters<HistoryEntryLifecycle["subscribeBeforeNavigation"]>[0]
>[0];

type ActivityPaneMode = "sessions" | "live";
type Position = { mode: ActivityPaneMode; top: number };

export function createActivityPaneScroll() {
  const positions = new Map<string, Position>();
  const layout = {};
  let pane: { mode: ActivityPaneMode; element: HTMLElement; ready: () => boolean } | undefined;
  let pending: Position | undefined;

  function restoreAfterCommit() {
    if (!pending) {
      return;
    }
    scheduleLayout(layout, () => {
      const target = pane;
      const restore = pending;
      if (
        !target ||
        !restore ||
        target.mode !== restore.mode ||
        !target.element.isConnected ||
        !target.ready()
      ) {
        return;
      }
      const scrollable = getComputedStyle(target.element).overflowY === "auto";
      return () => {
        if (pane === target && pending === restore) {
          pending = undefined;
          if (scrollable) {
            target.element.scrollTop = restore.top;
          }
        }
      };
    });
  }

  return {
    beforeNavigation({ departingKey, arrivingKey, kind }: ActivityHistoryChange) {
      if (departingKey === arrivingKey) {
        return;
      }
      if (departingKey !== null && !pending && pane?.ready() && pane.element.isConnected) {
        const top = pane.element.scrollTop;
        if (top > 0) {
          positions.set(departingKey, { mode: pane.mode, top });
        } else {
          positions.delete(departingKey);
        }
      }
      const next = kind === "pop" && arrivingKey !== null ? positions.get(arrivingKey) : undefined;
      pending = next?.mode !== pane?.mode ? next : undefined;
      cancelLayout(layout);
    },
    present(mode: ActivityPaneMode, element: HTMLElement, ready: () => boolean) {
      const current = { mode, element, ready };
      pane = current;
      restoreAfterCommit();
      return () => {
        if (pane === current) {
          pane = undefined;
        }
      };
    },
    restoreAfterCommit,
    dispose() {
      cancelLayout(layout);
    },
  };
}

export type ActivityPaneScroll = ReturnType<typeof createActivityPaneScroll>;
