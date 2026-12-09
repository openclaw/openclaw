import type { HistoryEntryLifecycle } from "../../app/browser.ts";
import { cancelLayout, scheduleLayout } from "../../lib/layout-frame.ts";
import { listen } from "../../lib/reactive/listener.ts";

export type ActivityHistoryChange = Parameters<
  Parameters<HistoryEntryLifecycle["subscribeBeforeNavigation"]>[0]
>[0];

type ActivityPaneMode = "sessions" | "live";
type Position = { mode: ActivityPaneMode; top: number; chatLink?: string };

type ChatArrival = { activityKey: string; position: Position; consume: () => void };
const chatArrivals = new WeakMap<HistoryEntryLifecycle, ChatArrival>();

function armChatReturn(
  history: HistoryEntryLifecycle,
  activityKey: string,
  chatKey: string,
  position: Position,
  signal: AbortSignal | undefined,
) {
  if (signal?.aborted) {
    return;
  }
  let arrival: ChatArrival | undefined;
  const consume = () => {
    stop();
    stopAbort?.();
    if (arrival && chatArrivals.get(history) === arrival) {
      chatArrivals.delete(history);
    }
  };
  const stop = history.subscribeBeforeNavigation(({ departingKey, arrivingKey, kind }) => {
    if (arrival) {
      consume();
    } else if (departingKey === chatKey) {
      if (kind === "pop" && arrivingKey === activityKey) {
        arrival = { activityKey, position, consume };
        chatArrivals.set(history, arrival);
      } else {
        consume();
      }
    }
  });
  const stopAbort = signal && listen(signal, "abort", consume, { once: true });
}

export function createActivityPaneScroll(history?: HistoryEntryLifecycle, signal?: AbortSignal) {
  const positions = new Map<string, Position>();
  const layout = {};
  let pane: { mode: ActivityPaneMode; element: HTMLElement; ready: () => boolean } | undefined;
  let pending: Position | undefined;
  let openingChat: string | undefined;
  let returningLink: HTMLAnchorElement | undefined;
  const arrival = history && chatArrivals.get(history);
  if (arrival && history?.currentKey() === arrival.activityKey) {
    pending = arrival.position;
    arrival.consume();
  }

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
          if (
            restore.chatLink &&
            returningLink?.isConnected &&
            document.activeElement === document.body
          ) {
            returningLink.focus({ preventScroll: true });
          }
        }
      };
    });
  }

  return {
    rememberChatLink(key: string) {
      openingChat = key;
    },
    presentLink(key: string, link: HTMLElement) {
      if (key === pending?.chatLink && link instanceof HTMLAnchorElement) {
        returningLink = link;
        return () => {
          if (returningLink === link) {
            returningLink = undefined;
          }
        };
      }
      return undefined;
    },
    beforeNavigation({ departingKey, arrivingKey, kind }: ActivityHistoryChange) {
      if (departingKey === arrivingKey) {
        return;
      }
      if (departingKey !== null && !pending && pane?.ready() && pane.element.isConnected) {
        const top = pane.element.scrollTop;
        const position = { mode: pane.mode, top };
        if (top > 0) {
          positions.set(departingKey, position);
        } else {
          positions.delete(departingKey);
        }
        if (kind === "push" && arrivingKey && history && pane.mode === "sessions" && openingChat) {
          armChatReturn(
            history,
            departingKey,
            arrivingKey,
            { ...position, chatLink: openingChat },
            signal,
          );
        }
      }
      openingChat = undefined;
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
