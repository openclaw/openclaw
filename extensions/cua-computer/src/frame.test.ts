import { describe, expect, it } from "vitest";
import { adoptGeneration, issueFrame, verifyFrame, type CuaFrameState } from "./frame.js";

const geometry = {
  platform: "linux",
  display: "primary",
  screenWidth: 1000,
  screenHeight: 500,
  scaleFactor: 1,
  screenshotWidth: 1000,
  screenshotHeight: 500,
};
const current = { width: 1000, height: 500, scaleFactor: 1 };
const capture = (width: number) => ({ width, height: width / 2, referenceWidth: width });

describe("issued desktop coordinate frames", () => {
  it("bounds retained capture mappings and requires a fresh capture after eviction", () => {
    const state: CuaFrameState = { generation: "one" };
    const first = issueFrame(state, geometry, capture(100));
    for (let width = 102; width <= 132; width += 2) {
      issueFrame(state, geometry, capture(width));
    }
    expect(state.frames?.size).toBe(16);
    const latest = issueFrame(state, geometry, capture(132));
    expect(verifyFrame(state, latest, current, 132).deliveredWidth).toBe(132);
    expect(() => verifyFrame(state, first, current, 100)).toThrow("COMPUTER_STALE_FRAME");
  });

  it("keeps valid mappings when a request uses an unknown ID or wrong width", () => {
    const state: CuaFrameState = { generation: "one" };
    const small = issueFrame(state, geometry, capture(100));
    const large = issueFrame(state, geometry, capture(200));
    expect(() => verifyFrame(state, "unissued", current, 200)).toThrow("COMPUTER_STALE_FRAME");
    expect(() => verifyFrame(state, large, current, 201)).toThrow("COMPUTER_STALE_FRAME");
    expect(verifyFrame(state, small, current, 100).id).toBe(small);
    expect(verifyFrame(state, large, current, 200).id).toBe(large);
  });

  it.each(["generation", "geometry", "live resize", "resize with unknown ID"])(
    "invalidates previous mappings on %s",
    (cause) => {
      const state: CuaFrameState = { generation: "one" };
      const small = issueFrame(state, geometry, capture(100));
      const large = issueFrame(state, geometry, capture(200));
      if (cause === "generation") {
        adoptGeneration(state, "two");
      } else if (cause === "geometry") {
        issueFrame(state, { ...geometry, screenWidth: 1001 }, capture(200));
      } else {
        const id = cause === "live resize" ? large : "unissued";
        expect(() => verifyFrame(state, id, { ...current, width: 1001 }, 200)).toThrow(
          "COMPUTER_STALE_FRAME",
        );
      }
      expect(() => verifyFrame(state, small, current, 100)).toThrow("COMPUTER_STALE_FRAME");
      expect(() => verifyFrame(state, large, current, 200)).toThrow("COMPUTER_STALE_FRAME");
    },
  );
});
