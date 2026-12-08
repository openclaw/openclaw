import { listen } from "../lib/reactive/listener.ts";
import type { BrowserHistory } from "./browser.ts";
import type { ControlUiReadinessOutlet } from "./control-ui-readiness.ts";

export function trackMainPaneScroll(
  history: BrowserHistory,
  pane: HTMLElement,
  readOutlet: () => ControlUiReadinessOutlet | undefined,
) {
  let pending: number | undefined;
  let frame: number | undefined;
  let observer: MutationObserver | undefined;
  const isOrdinaryPane = () => getComputedStyle(pane).overflowY === "auto";
  function cancel() {
    pending = undefined;
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
      frame = undefined;
    }
    observer?.disconnect();
    observer = undefined;
  }
  function present() {
    if (pending === undefined || frame !== undefined || !readOutlet()?.presentationSettled) {
      return;
    }
    frame = requestAnimationFrame(() => {
      frame = undefined;
      const destination = readOutlet();
      const top = pending;
      if (top === undefined || !destination?.presentationSettled) {
        return;
      }
      if (window.location.hash || !isOrdinaryPane()) {
        cancel();
        return;
      }
      if (top > 0 && pane.classList.contains("content--layout-pending")) {
        if (!observer) {
          observer = new MutationObserver(present);
          observer.observe(pane, { attributes: true, attributeFilter: ["class"] });
        }
        return;
      }
      cancel();
      pane.scrollTop = Math.min(top, Math.max(0, pane.scrollHeight - pane.clientHeight));
    });
  }
  const stop = history.trackEntryScroll({
    capture: () =>
      pending === undefined && readOutlet()?.presentationSettled && isOrdinaryPane()
        ? Math.max(0, pane.scrollTop)
        : undefined,
    restore: (top) => {
      cancel();
      pending = top;
      present();
    },
  });
  const stopInput = [
    listen(pane, "wheel", cancel, { passive: true, capture: true }),
    listen(pane, "pointerdown", cancel, { passive: true, capture: true }),
    listen(window, "keydown", cancel, { capture: true }),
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
