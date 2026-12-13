import { projectDistance } from "../../lib/motion/gesture.ts";

const FLICK_VELOCITY = 400;
const THROW_VELOCITY = 2000;
const DOCK_MAGNET = 24;

export type MobileSheetDrag = {
  height: number;
  start: number;
  minimum: number;
  maximum: number;
  dock: number;
  expanded: number;
  independent: boolean;
};

export type MobileSheetRelease =
  | { kind: "close" }
  | { kind: "rest"; height: number; mode: "dock" | "expanded" };

export function resolveMobileSheetRelease(
  drag: MobileSheetDrag,
  velocity: number,
): MobileSheetRelease {
  const rest = (height: number): MobileSheetRelease => ({
    kind: "rest",
    height,
    mode: height > drag.dock ? "expanded" : "dock",
  });
  if (Math.abs(velocity) >= FLICK_VELOCITY) {
    const detents = [0, drag.independent ? drag.start : drag.dock, drag.expanded, drag.maximum];
    const ahead = detents
      .filter((detent) => (velocity > 0 ? detent > drag.height + 1 : detent < drag.height - 1))
      .toSorted((left, right) => Math.abs(left - drag.height) - Math.abs(right - drag.height));
    const target = Math.abs(velocity) >= THROW_VELOCITY ? ahead.at(-1) : ahead[0];
    if (target !== undefined) {
      return target === 0 ? { kind: "close" } : rest(target);
    }
  }
  if (drag.height < drag.minimum) {
    const projected = drag.height + projectDistance(velocity);
    return projected < drag.minimum / 2 ? { kind: "close" } : rest(drag.minimum);
  }
  if (!drag.independent && Math.abs(drag.height - drag.dock) <= DOCK_MAGNET) {
    return rest(drag.dock);
  }
  return rest(Math.min(drag.maximum, drag.height));
}
