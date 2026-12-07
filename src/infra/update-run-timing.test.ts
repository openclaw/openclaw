import { describe, expect, it } from "vitest";
import { createUpdateRunRecordFixture } from "./update-run-record.test-support.js";
import { projectUpdateRunTiming } from "./update-run-timing.js";

const run = (overrides: Parameters<typeof createUpdateRunRecordFixture>[1]) =>
  createUpdateRunRecordFixture("6631ecee-adbf-41e8-a0e3-1b88b28b0a59", {
    status: "succeeded",
    createdAtMs: 0,
    finishedAtMs: 130_000,
    ...overrides,
  });

describe("projectUpdateRunTiming", () => {
  it("nests sub-steps in their phase and keeps the breakdown inside the total", () => {
    const timing = projectUpdateRunTiming(
      run({
        steps: [
          { step: "requested", status: "completed", startedAtMs: 0, endedAtMs: 1_000 },
          { step: "staging", status: "completed", startedAtMs: 1_000, endedAtMs: 92_000 },
          { step: "prepare:pack", status: "completed", startedAtMs: 1_000, endedAtMs: 49_000 },
          { step: "prepare:install", status: "completed", startedAtMs: 49_000, endedAtMs: 92_000 },
          { step: "notice:ack", status: "completed", startedAtMs: 5_000, endedAtMs: 6_000 },
          { step: "restarting", status: "completed", startedAtMs: 95_000, endedAtMs: 123_000 },
          { step: "plugins", status: "completed", startedAtMs: 140_000, endedAtMs: 150_000 },
        ],
      }),
    );
    expect(timing.updater).toBe("release");
    expect(timing.total).toEqual({ state: "measured", ms: 130_000 });
    expect(timing.phases.map(({ step, span }) => [step, span])).toEqual([
      ["requested", { state: "measured", ms: 1_000 }],
      ["staging", { state: "measured", ms: 91_000 }],
      ["restarting", { state: "measured", ms: 28_000 }],
    ]);
    expect(timing.phases[1]?.children.map(({ step }) => step)).toEqual([
      "prepare:pack",
      "prepare:install",
    ]);
    // Sub-steps sit inside their phase, so they never add to the phase sum.
    expect(timing.other).toEqual({ state: "measured", ms: 10_000 });
    expect(timing.pluginsTail).toEqual({ state: "measured", ms: 20_000 });
    expect(timing.unplaced.map(({ step }) => step)).toEqual(["plugins"]);
    expect(timing.downtime).toBeNull();
  });

  it("keeps a missing end open and reports skewed clocks instead of clamping", () => {
    const timing = projectUpdateRunTiming(
      run({
        finishedAtMs: 10_000,
        steps: [
          { step: "staging", status: "completed", startedAtMs: 0, endedAtMs: 9_000 },
          { step: "prepare:pack", status: "in_progress", startedAtMs: 1_000 },
          { step: "validating", status: "completed", startedAtMs: 9_000, endedAtMs: 5_000 },
          { step: "verifying", status: "completed", startedAtMs: 0, endedAtMs: 7_200_000 },
          { step: "restart:spawn", status: "completed" },
        ],
      }),
    );
    expect(timing.phases[0]?.children).toEqual([
      { step: "prepare:pack", status: "in_progress", span: { state: "open", startedAtMs: 1_000 } },
    ]);
    expect(timing.phases.map(({ span }) => span.state)).toEqual(["measured", "skew", "skew"]);
    // An unknown step from a newer release renders as a plain row.
    expect(timing.unplaced).toEqual([
      { step: "restart:spawn", status: "completed", span: { state: "unrecorded" } },
    ]);
    expect(timing.updater).toBe("release");
  });

  it("marks the remainder as skew when phases exceed the total", () => {
    const timing = projectUpdateRunTiming(
      run({
        finishedAtMs: 5_000,
        downtimeMs: 26_000,
        steps: [{ step: "staging", status: "completed", startedAtMs: 0, endedAtMs: 9_000 }],
      }),
    );
    expect(timing.other).toEqual({ state: "skew" });
    expect(timing.downtime).toEqual({ state: "measured", ms: 26_000 });
    expect(timing.updater).toBe("legacy");
  });

  it("leaves a running update's total open", () => {
    expect(projectUpdateRunTiming(run({ status: "running", finishedAtMs: null })).total).toEqual({
      state: "open",
      startedAtMs: 0,
    });
  });
});
