import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { HistoryEntryLifecycle } from "../../app/browser.ts";
import { listen } from "../../lib/reactive/listener.ts";

type Scope = { client: GatewayBrowserClient | null; agent: string | null };
type Pane = "lanes" | "models";
type Panes = Record<Pane, Element | null>;
type Snapshot = Scope & { lanes: number; models: number };

const MAX_SNAPSHOTS = 32;
const historyPanes = new WeakMap<HistoryEntryLifecycle, Map<string, Snapshot>>();

function scrollingPane(element: Element | null): HTMLElement | undefined {
  return element instanceof HTMLElement &&
    element.isConnected &&
    element.scrollHeight > element.clientHeight &&
    getComputedStyle(element).overflowY === "auto"
    ? element
    : undefined;
}

export function bindDebugPaneHistory(options: {
  entries?: HistoryEntryLifecycle;
  host: HTMLElement;
  panes: () => Panes;
  scope: () => Scope;
  ready: () => boolean;
}) {
  const { entries, host, panes, scope, ready } = options;
  const entry = entries?.currentKey();
  if (!entries || !entry) {
    return undefined;
  }
  let snapshots = historyPanes.get(entries);
  if (!snapshots) {
    snapshots = new Map();
    historyPanes.set(entries, snapshots);
  }
  const positions = snapshots;
  let pending = positions.get(entry);
  let frame: number | undefined;

  function cancel() {
    pending = undefined;
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
      frame = undefined;
    }
  }

  const stopNavigation = entries.subscribeBeforeNavigation(({ departingKey }) => {
    if (departingKey !== entry) {
      return;
    }
    if (!pending && ready()) {
      const { lanes, models } = panes();
      const lanesTop = scrollingPane(lanes)?.scrollTop ?? 0;
      const modelsTop = scrollingPane(models)?.scrollTop ?? 0;
      positions.delete(entry);
      if (lanesTop > 0 || modelsTop > 0) {
        positions.set(entry, { ...scope(), lanes: lanesTop, models: modelsTop });
        if (positions.size > MAX_SNAPSHOTS) {
          const oldest = positions.keys().next().value;
          if (oldest !== undefined) {
            positions.delete(oldest);
          }
        }
      }
    }
    cancel();
  });
  const stopInput = [
    listen(host, "wheel", cancel, { capture: true, passive: true }),
    listen(host, "pointerdown", cancel, { capture: true, passive: true }),
    listen(window, "keydown", cancel, { capture: true }),
  ];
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
          entries.currentKey() !== entry ||
          !ready() ||
          window.location.hash ||
          snapshot.client !== current.client ||
          snapshot.agent !== current.agent
        ) {
          return;
        }
        const { lanes, models } = panes();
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
