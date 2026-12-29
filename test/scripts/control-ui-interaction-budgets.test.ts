import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectInteractionPassSamples,
  evaluateControlUiInteractionBudgets,
  parseControlUiInteractionBudgetConfig,
  type InteractionSampleMap,
} from "../../scripts/check-control-ui-interaction-budgets.mts";
import { hasControlUiPerformanceAffectingChange } from "../../scripts/lib/ci-changed-node-test-plan.mts";

const CONFIG_PATH = path.resolve(process.cwd(), "config/control-ui-interaction-budgets.json");

function makeSamples(overrides: Partial<InteractionSampleMap> = {}): InteractionSampleMap {
  return {
    "CORE-SESSION-SWITCH": [40, 42, 44, 46, 48],
    "CORE-SEND": [12, 13, 14, 15, 16],
    "CORE-PALETTE-OPEN": [18, 19, 20, 21, 22],
    "CORE-SETTINGS-OPEN": [25, 26, 27, 28, 29],
    ...overrides,
  };
}

describe("control-ui interaction budgets", () => {
  it("enforces Rule (a) (>15% and >+10ms median with 1 rerun) and Rule (b) (independent 100ms p95 ceiling)", async () => {
    const config = parseControlUiInteractionBudgetConfig(
      JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as unknown,
    );
    expect(config.regression).toEqual({ relativeRatio: 0.15, minDeltaMs: 10 });
    expect(config.maxAutomaticReruns).toBe(1);
    expect(config.absoluteCeilingP95Ms).toBe(100);
    expect(config.absoluteCeilingBlocking).toBe(false);

    const belowThresholds = await evaluateControlUiInteractionBudgets(config, async () => ({
      base: makeSamples({ "CORE-SESSION-SWITCH": [78, 79, 80, 81, 82] }),
      candidate: makeSamples({
        "CORE-SEND": [20, 21, 22, 23, 24],
        "CORE-SESSION-SWITCH": [88, 89, 91, 92, 93],
      }),
    }));
    expect(belowThresholds.passed).toBe(true);

    const transient = await evaluateControlUiInteractionBudgets(config, async (pass) => ({
      base: makeSamples(),
      candidate:
        pass === 1
          ? makeSamples({ "CORE-PALETTE-OPEN": [40, 41, 42, 43, 44] })
          : makeSamples({
              "CORE-PALETTE-OPEN": [19, 20, 21, 22, 23],
              "CORE-SETTINGS-OPEN": [50, 52, 54, 56, 58],
            }),
    }));
    expect(transient.passed).toBe(true);
    expect(transient.confirmedRegressions).toEqual([]);
    expect(transient.transientRegressions).toEqual(["CORE-PALETTE-OPEN"]);

    const confirmed = await evaluateControlUiInteractionBudgets(config, async () => ({
      base: makeSamples(),
      candidate: makeSamples({ "CORE-SETTINGS-OPEN": [50, 52, 54, 56, 58] }),
    }));
    expect(confirmed.passed).toBe(false);
    expect(confirmed.confirmedRegressions).toEqual(["CORE-SETTINGS-OPEN"]);

    let ceilingCalls = 0;
    const advisoryCeiling = await evaluateControlUiInteractionBudgets(config, async () => {
      ceilingCalls += 1;
      const slow = makeSamples({ "CORE-SESSION-SWITCH": [98, 99, 100, 101, 112] });
      return { base: slow, candidate: slow };
    });
    expect(ceilingCalls).toBe(1);
    expect(advisoryCeiling.passed).toBe(true);
    expect(advisoryCeiling.ceilingViolations).toEqual(["CORE-SESSION-SWITCH"]);

    const blockingConfig = { ...config, absoluteCeilingBlocking: true };
    const blockingCeiling = await evaluateControlUiInteractionBudgets(blockingConfig, async () => {
      const slow = makeSamples({ "CORE-SESSION-SWITCH": [98, 99, 100, 101, 112] });
      return { base: slow, candidate: slow };
    });
    expect(blockingCeiling.passed).toBe(false);
    expect(blockingCeiling.ceilingViolations).toEqual(["CORE-SESSION-SWITCH"]);

    const rerunCeiling = await evaluateControlUiInteractionBudgets(
      blockingConfig,
      async (pass) => ({
        base: makeSamples(),
        candidate:
          pass === 1
            ? makeSamples({ "CORE-PALETTE-OPEN": [40, 41, 42, 43, 44] })
            : makeSamples({ "CORE-SETTINGS-OPEN": [25, 26, 27, 28, 120] }),
      }),
    );
    expect(rerunCeiling.passed).toBe(false);
    expect(rerunCeiling.ceilingViolations).toEqual(["CORE-SETTINGS-OPEN"]);
  });

  it("rejects invalid budget config and routes checker dependencies to control-ui-performance", () => {
    expect(() => parseControlUiInteractionBudgetConfig({ version: 2 })).toThrow(/version 1/u);
    expect(
      hasControlUiPerformanceAffectingChange(["scripts/lib/perf-duration-distribution.ts"]),
    ).toBe(true);
    expect(hasControlUiPerformanceAffectingChange(["ui/src/test-helpers/control-ui-e2e.ts"])).toBe(
      true,
    );
    expect(
      hasControlUiPerformanceAffectingChange(["ui/src/pages/activity/activity-page.test.ts"]),
    ).toBe(false);
  });

  it("isolates baseline measurement failures while still failing on candidate errors", async () => {
    let baseCalls = 0;
    let candCalls = 0;
    const recovered = await collectInteractionPassSamples(
      3,
      async (samples) => {
        candCalls += 1;
        samples["CORE-PALETTE-OPEN"].push(20 + candCalls);
      },
      async () => {
        baseCalls += 1;
        throw new Error("Interaction timeout: palette");
      },
    );
    expect(baseCalls).toBe(1);
    expect(candCalls).toBe(3);
    expect(recovered.base).toBeNull();
    expect(recovered.baseFailureReason).toBe("Interaction timeout: palette");
    expect(recovered.candidate["CORE-PALETTE-OPEN"]).toEqual([21, 22, 23]);

    await expect(
      collectInteractionPassSamples(2, async () => {
        throw new Error("Candidate timeout: palette");
      }),
    ).rejects.toThrow("Candidate timeout: palette");

    let baseAborted = false;
    let candAfterHang = 0;
    const hungBase = await collectInteractionPassSamples(
      2,
      async (samples) => {
        candAfterHang += 1;
        samples["CORE-PALETTE-OPEN"].push(15 + candAfterHang);
      },
      async (_samples, signal) => {
        await new Promise<void>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              baseAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
      25,
    );
    expect(baseAborted).toBe(true);
    expect(candAfterHang).toBe(2);
    expect(hungBase.base).toBeNull();
    expect(hungBase.baseFailureReason).toContain("Baseline arm timed out");

    await expect(
      collectInteractionPassSamples(
        1,
        async (_samples, signal) => {
          await new Promise<void>((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
        undefined,
        25,
      ),
    ).rejects.toThrow("Candidate arm timed out");

    const config = parseControlUiInteractionBudgetConfig(
      JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as unknown,
    );
    const unconfirmed = await evaluateControlUiInteractionBudgets(config, async (pass) => ({
      base: pass === 1 ? makeSamples() : null,
      candidate: makeSamples({ "CORE-SETTINGS-OPEN": [50, 52, 54, 56, 58] }),
    }));
    expect(unconfirmed.passed).toBe(true);
    expect(unconfirmed.confirmedRegressions).toEqual([]);
    expect(unconfirmed.transientRegressions).toEqual([]);
    expect(unconfirmed.unconfirmedRegressions).toEqual(["CORE-SETTINGS-OPEN"]);
  });
});
