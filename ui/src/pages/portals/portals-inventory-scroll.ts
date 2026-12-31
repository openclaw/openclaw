import { listen } from "../../lib/reactive/listener.ts";
import type { PortalsModel } from "./portals-state.ts";

type Inventory = Pick<ReturnType<PortalsModel["state"]>, "portals" | "closedPermanent">;
type InventoryPosition = {
  top: number;
  width: number;
  range: number;
  scope: number;
  rows: string;
};

const positions = new WeakMap<NavigationHistoryEntry, InventoryPosition>();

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
  rail: HTMLElement,
  readInventory: () => Inventory,
  readScope: () => number,
) {
  const navigation = globalThis.navigation;
  let entry = navigation?.currentEntry;
  if (!entry) {
    return undefined;
  }
  const range = () => rail.scrollHeight - rail.clientHeight;
  function restore(visit: NavigationHistoryEntry) {
    const saved = positions.get(visit);
    positions.delete(visit);
    rail.scrollTop =
      saved &&
      saved.scope === readScope() &&
      saved.width === rail.clientWidth &&
      saved.range === range() &&
      saved.rows === inventoryRows(readInventory())
        ? saved.top
        : 0;
  }
  restore(entry);
  return listen(navigation, "currententrychange", () => {
    const next = navigation.currentEntry;
    const previous = entry;
    entry = next;
    if (!previous || !next || previous.key === next.key) {
      return;
    }
    if (rail.scrollTop > 0) {
      positions.set(previous, {
        top: rail.scrollTop,
        width: rail.clientWidth,
        range: range(),
        scope: readScope(),
        rows: inventoryRows(readInventory()),
      });
    }
    restore(next);
  });
}
