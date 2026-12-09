import { expect, it } from "vitest";
import { parseDurationMs } from "./parse-duration.js";

it("rounds equivalent decimal durations the same way in every unit", () => {
  const seed = 0x06d0a710;
  let state = seed;
  // Exact representations of 27ms; all five units have terminating decimals.
  const units = [
    ["ms", 27, 0],
    ["s", 27, 3],
    ["m", 45, 5],
    ["h", 75, 7],
    ["d", 3125, 10],
  ] as const;

  for (let sample = 0; sample < 16; sample++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const whole = state % 100_000;
    // These offsets in 27ms steps give 13.473ms, 13.500ms, and 13.527ms.
    for (const offset of [499, 500, 501]) {
      const ticks = whole * 1000 + offset;
      const expectedMs = whole * 27 + (offset < 500 ? 13 : 14);
      for (const [unit, coefficient, decimalPlaces] of units) {
        const places = decimalPlaces + 3;
        const digits = String(ticks * coefficient).padStart(places + 1, "0");
        const input = `${digits.slice(0, -places)}.${digits.slice(-places)}${unit}`;
        expect(
          parseDurationMs(input),
          `seed 0x${seed.toString(16)}, sample ${sample}: ${input}`,
        ).toBe(expectedMs);
      }
    }
  }
});
