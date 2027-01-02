import { describe, expect, it } from "vitest";
import { latestRunUsage } from "./prompt-cache-hit-rate.js";

const user = { role: "user" };
const first = {
  role: "assistant",
  usage: { input: 10, cacheRead: 90 },
  cost: { input: 0.008, output: 0.001, cacheRead: 0.001, cacheWrite: 0 },
};
const last = {
  role: "assistant",
  usage: {
    input: 50,
    cacheRead: 50,
    cost: { input: 0.022, output: 0.006, cacheRead: 0.001, cacheWrite: 0.001 },
  },
};

describe("latestRunUsage", () => {
  it("reconciles all calls after the latest user message with the whole-turn cost", () => {
    const { costs, cacheHitRate } = latestRunUsage([last, user, first, last], 0.04);
    expect(costs?.input).toBeCloseTo(0.03, 14);
    expect(costs?.output).toBeCloseTo(0.007, 14);
    expect(costs?.cacheRead).toBeCloseTo(0.002, 14);
    expect(costs?.cacheWrite).toBeCloseTo(0.001, 14);
    expect(cacheHitRate).toBe(0.7);
  });

  it.each([
    {
      name: "unavailable price",
      first: { ...first, usage: { ...first.usage, costStatus: "unavailable" } },
      total: 0.04,
    },
    {
      name: "missing component",
      first: { ...first, cost: { input: 0.009, output: 0.001 } },
      total: 0.04,
    },
    { name: "canonical total mismatch", first, total: 0.05 },
    { name: "unknown canonical total", first, total: undefined },
  ])("omits a $name breakdown without changing the cache rate", ({ first: earlier, total }) => {
    expect(latestRunUsage([user, earlier, last], total)).toEqual({
      costs: undefined,
      cacheHitRate: 0.7,
    });
  });
});
