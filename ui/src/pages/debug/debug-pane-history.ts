import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { listen } from "../../lib/reactive/listener.ts";

type Scope = { client: GatewayBrowserClient | null; agent: string | null };
type Pane = "lanes" | "models";
type Panes = Record<Pane, Element | null>;
type Snapshot = Scope & { page: number; lanes: number; models: number };

const positions = new WeakMap<NavigationHistoryEntry, Snapshot>();

function scrollingPane(element: Element | null): HTMLElement | undefined {
  return element instanceof HTMLElement &&
    element.isConnected &&
    element.scrollHeight > element.clientHeight &&
    getComputedStyle(element).overflowY === "auto"
    ? element
    : undefined;
}

export function bindDebugPaneHistory(options: {
  host: HTMLElement;
  panes: () => Panes;
  scope: () => Scope;
  ready: () => boolean;
}) {
  const { host, panes, scope, ready } = options;
  const navigation = globalThis.navigation;
  const entry = navigation?.currentEntry;
  const page = host.closest("main.content");
  if (!entry || !page) {
    return undefined;
  }
  let pending = positions.get(entry);
  positions.delete(entry);
  let frame: number | undefined;

  function cancel() {
    pending = undefined;
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
      frame = undefined;
    }
  }

  let visit = entry;
  const stopNavigation = listen(navigation, "currententrychange", () => {
    const next = navigation.currentEntry;
    if (next?.key === visit.key) {
      visit = next;
      return;
    }
    if (pending) {
      positions.set(visit, pending);
    } else if (ready()) {
      const { lanes, models } = panes();
      const lanesTop = scrollingPane(lanes)?.scrollTop ?? 0;
      const modelsTop = scrollingPane(models)?.scrollTop ?? 0;
      if (page.scrollTop > 0 || lanesTop > 0 || modelsTop > 0) {
        positions.set(visit, {
          ...scope(),
          page: page.scrollTop,
          lanes: lanesTop,
          models: modelsTop,
        });
      }
    }
    stopNavigation();
    cancel();
  });
  const stopInput = pending
    ? [
        listen(page, "wheel", cancel, { capture: true, passive: true }),
        listen(page, "pointerdown", cancel, { capture: true, passive: true }),
        listen(window, "keydown", cancel, { capture: true }),
      ]
    : [];
  return {
    present() {
      if (!pending || frame !== undefined) {
        return;
      }
      frame = requestAnimationFrame(() => {
        const snapshot = pending;
        cancel();
        const current = scope();
        if (
          !snapshot ||
          navigation.currentEntry?.key !== entry.key ||
          !ready() ||
          window.location.hash ||
          snapshot.client !== current.client ||
          snapshot.agent !== current.agent
        ) {
          return;
        }
        const { lanes, models } = panes();
        page.scrollTop = snapshot.page;
        const lanesPane = scrollingPane(lanes);
        const modelsPane = scrollingPane(models);
        if (lanesPane) {
          lanesPane.scrollTop = snapshot.lanes;
        }
        if (modelsPane) {
          modelsPane.scrollTop = snapshot.models;
        }
      });
    },
    cancel,
    stop() {
      cancel();
      stopNavigation();
      stopInput.forEach((stop) => stop());
    },
  };
}
