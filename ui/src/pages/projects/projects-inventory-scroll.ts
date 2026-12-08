import { onSettled } from "solid-js";
import type { HistoryEntryLifecycle } from "../../app/browser.ts";
import { listen } from "../../lib/reactive/listener.ts";

const inventoryOffsets = new WeakMap<HistoryEntryLifecycle, Map<string, number>>();

export function projectsInventoryScrollRef(
  entries: HistoryEntryLifecycle | undefined,
  unfiltered: () => boolean,
): (element: HTMLDivElement) => void {
  const entry = entries?.currentKey();
  if (!entries || !entry) {
    return () => {};
  }
  let inventory: HTMLDivElement;
  onSettled(() => {
    const positions = inventoryOffsets.get(entries) ?? new Map<string, number>();
    inventoryOffsets.set(entries, positions);
    const top = positions.get(entry);
    let frame: number | undefined;
    function cancelRestore() {
      if (frame !== undefined) {
        cancelAnimationFrame(frame);
        frame = undefined;
      }
    }
    if (top !== undefined) {
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (entries.currentKey() === entry && inventory.isConnected) {
          positions.delete(entry);
          if (unfiltered()) {
            inventory.scrollTop = top;
          }
        }
      });
    }
    const stopHistory = entries.subscribeBeforeNavigation(({ departingKey }) => {
      if (departingKey !== entry || !inventory.isConnected) {
        return;
      }
      if (frame !== undefined) {
        cancelRestore();
      } else if (unfiltered() && inventory.scrollTop > 0) {
        positions.set(entry, inventory.scrollTop);
      } else {
        positions.delete(entry);
      }
    });
    const cancelForInput = () => {
      if (frame !== undefined) {
        positions.delete(entry);
        cancelRestore();
      }
    };
    const stopInput =
      top === undefined
        ? []
        : [
            listen(inventory, "wheel", cancelForInput, { capture: true, passive: true }),
            listen(inventory, "pointerdown", cancelForInput, { capture: true, passive: true }),
            listen(inventory, "keydown", cancelForInput, { capture: true }),
          ];
    return () => {
      cancelRestore();
      stopHistory();
      stopInput.forEach((stop) => stop());
    };
  });
  return (element) => {
    inventory = element;
  };
}
