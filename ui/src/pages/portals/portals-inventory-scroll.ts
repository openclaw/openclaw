import type { HistoryEntryLifecycle } from "../../app/browser.ts";
import type { PortalsModel } from "./portals-state.ts";

type Inventory = Pick<ReturnType<PortalsModel["state"]>, "portals" | "closedPermanent">;
type InventoryPosition = {
  top: number;
  width: number;
  range: number;
  scope: number;
  rows: string;
};

const historyLimit = 64;
const positionsByHistory = new WeakMap<HistoryEntryLifecycle, Map<string, InventoryPosition>>();

function inventoryRows({ portals, closedPermanent }: Inventory) {
  return JSON.stringify([
    portals.map(({ id, title, port, description, permanent }) => [
      id,
      title,
      port,
      description,
      Boolean(permanent),
    ]),
    closedPermanent.map(({ name, title, port }) => [name, title, port]),
  ]);
}

export function trackPortalInventoryScroll(
  history: HistoryEntryLifecycle,
  rail: HTMLElement,
  readInventory: () => Inventory,
  readScope: () => number,
): () => void {
  const offsets = positionsByHistory.get(history) ?? new Map<string, InventoryPosition>();
  positionsByHistory.set(history, offsets);
  const range = () => rail.scrollHeight - rail.clientHeight;
  let frame: number | undefined;

  function restore(key: string | null) {
    const saved = key === null ? undefined : offsets.get(key);
    if (
      saved &&
      saved.scope === readScope() &&
      saved.width === rail.clientWidth &&
      saved.range === range() &&
      saved.rows === inventoryRows(readInventory())
    ) {
      rail.scrollTop = saved.top;
    } else {
      if (key !== null) {
        offsets.delete(key);
      }
      if (rail.scrollTop !== 0) {
        rail.scrollTop = 0;
      }
    }
  }

  const stop = history.subscribeBeforeNavigation(({ departingKey, arrivingKey }) => {
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
    } else if (departingKey !== null) {
      const top = rail.scrollTop;
      offsets.delete(departingKey);
      if (top > 0) {
        offsets.set(departingKey, {
          top,
          width: rail.clientWidth,
          range: range(),
          scope: readScope(),
          rows: inventoryRows(readInventory()),
        });
        if (offsets.size > historyLimit) {
          const oldest = offsets.keys().next();
          if (!oldest.done) {
            offsets.delete(oldest.value);
          }
        }
      }
    }
    frame = requestAnimationFrame(() => {
      frame = undefined;
      restore(arrivingKey);
    });
  });
  restore(history.currentKey());
  return () => {
    stop();
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
    }
  };
}
