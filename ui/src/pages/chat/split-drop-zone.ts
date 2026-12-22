import type { ChatSplitEdge } from "./split-layout-types.ts";

export type SplitDropZone = ChatSplitEdge | "center";
export type SplitDropRect = { left: number; top: number; width: number; height: number };

const EDGE_BAND = 0.3;

export function resolveSplitDropZone(rect: SplitDropRect, x: number, y: number): SplitDropZone {
  const nx = (x - rect.left) / rect.width;
  const ny = (y - rect.top) / rect.height;
  const horizontal = Math.min(nx, 1 - nx);
  const vertical = Math.min(ny, 1 - ny);
  if (horizontal <= EDGE_BAND && (!(vertical <= EDGE_BAND) || horizontal <= vertical)) {
    return nx <= EDGE_BAND ? "left" : "right";
  }
  if (vertical <= EDGE_BAND) {
    return ny <= EDGE_BAND ? "up" : "down";
  }
  return "center";
}
