import { listen } from "../lib/reactive/listener.ts";
import { isScrollIntentKey } from "../lib/scroll-behavior.ts";
import type { HistoryEntryLifecycle } from "./browser.ts";
import type { ControlUiReadinessOutlet } from "./control-ui-readiness.ts";

const offsetsByHistory = new WeakMap<HistoryEntryLifecycle, Map<string | null, number>>();

function trackEntryScroll(
  history: HistoryEntryLifecycle,
  capture: () => number | undefined,
  restore: (top?: number) => void,
): () => void {
  let offsets = offsetsByHistory.get(history);
  if (!offsets) {
    offsets = new Map();
    offsetsByHistory.set(history, offsets);
  }
  const positions = offsets;
  return history.subscribeBeforeNavigation(({ kind, departingKey, arrivingKey }) => {
    if (departingKey !== null) {
      const top = capture();
      if (top !== undefined) {
        positions.set(departingKey, top);
      }
    }
    restore(kind === "push" ? 0 : positions.get(arrivingKey));
  });
}

export function trackMainPaneScroll(
  history: HistoryEntryLifecycle,
  pane: HTMLElement,
  readOutlet: () => Pick<ControlUiReadinessOutlet, "presentationSettled"> | undefined,
) {
  let pending: number | undefined;
  let frame: number | undefined;
  const observer = new MutationObserver(present);
  const isOrdinaryPane = () => getComputedStyle(pane).overflowY === "auto";
  function cancel() {
    pending = undefined;
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
      frame = undefined;
    }
    observer.disconnect();
  }
  function present() {
    const top = pending;
    if (top === undefined || frame !== undefined) {
      return;
    }
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (!readOutlet()?.presentationSettled) {
        return;
      }
      if (window.location.hash || !isOrdinaryPane()) {
        cancel();
        return;
      }
      if (top > 0 && pane.classList.contains("content--layout-pending")) {
        observer.observe(pane, { attributeFilter: ["class"] });
        return;
      }
      cancel();
      pane.scrollTop = top;
    });
  }
  const stop = trackEntryScroll(
    history,
    () =>
      pending === undefined && readOutlet()?.presentationSettled && isOrdinaryPane()
        ? Math.max(0, pane.scrollTop)
        : undefined,
    (top) => {
      cancel();
      pending = top;
      present();
    },
  );
  function onKeyDown(event: KeyboardEvent) {
    if (isScrollIntentKey(event.key)) {
      cancel();
    }
  }
  const stopInput = [
    listen(pane, "wheel", cancel, { passive: true, capture: true }),
    listen(pane, "pointerdown", cancel, { passive: true, capture: true }),
    listen(window, "keydown", onKeyDown, { capture: true }),
  ];
  return {
    present,
    stop: () => {
      cancel();
      stop();
      stopInput.forEach((release) => release());
    },
  };
}
