import { describe, expect, it } from "vitest";
import { splitDropIndicatorRect } from "./chat-drop-preview.tsx";
import { resolveSplitDropZone } from "./split-drop-zone.ts";

const rect = { left: 100, top: 200, width: 400, height: 200 };

describe("split drop zones", () => {
  it.each([
    [110, 300, "left"],
    [490, 300, "right"],
    [300, 210, "up"],
    [300, 390, "down"],
    [300, 300, "center"],
  ] as const)("resolves the zone at %d, %d", (x, y, expected) => {
    expect(resolveSplitDropZone(rect, x, y)).toEqual(expected);
  });

  it("chooses the nearer edge when both axes qualify", () => {
    expect(resolveSplitDropZone(rect, 120, 240)).toEqual("left");
    expect(resolveSplitDropZone(rect, 140, 210)).toEqual("up");
    expect(resolveSplitDropZone(rect, 460, 390)).toEqual("down");
    expect(resolveSplitDropZone(rect, 490, 370)).toEqual("right");
  });

  it("copies non-enumerable DOMRect fields into full and half-pane indicators", () => {
    const domRect = Object.create(rect) as typeof rect;
    expect(splitDropIndicatorRect(domRect, "left")).toEqual({
      left: 100,
      top: 200,
      width: 200,
      height: 200,
    });
    expect(splitDropIndicatorRect(domRect, "right")).toEqual({
      left: 300,
      top: 200,
      width: 200,
      height: 200,
    });
    expect(splitDropIndicatorRect(domRect, "up")).toEqual({
      left: 100,
      top: 200,
      width: 400,
      height: 100,
    });
    expect(splitDropIndicatorRect(domRect, "down")).toEqual({
      left: 100,
      top: 300,
      width: 400,
      height: 100,
    });
    expect(splitDropIndicatorRect(domRect, "center")).toEqual(rect);
  });
});
