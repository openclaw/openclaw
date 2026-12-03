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

  it.each(["generation", "geometry", "unknown", "reference width"])(
    "invalidates every issued mapping after %s changes",
    (cause) => {
      const state: CuaFrameState = { generation: "one" };
      const small = issueFrame(state, geometry, capture(100));
      const large = issueFrame(state, geometry, capture(200));
      if (cause === "generation") {
        adoptGeneration(state, "two");
      }
      if (cause === "geometry") {
        issueFrame(state, { ...geometry, screenWidth: 1001 }, capture(200));
      }
      if (cause === "unknown" || cause === "reference width") {
        expect(() =>
          verifyFrame(
            state,
            cause === "unknown" ? "unissued" : large,
            current,
            cause === "unknown" ? 200 : 201,
          ),
        ).toThrow("COMPUTER_STALE_FRAME");
      }
      expect(() => verifyFrame(state, small, current, 100)).toThrow("COMPUTER_STALE_FRAME");
      expect(state.frames).toBeUndefined();
    },
  );
});
