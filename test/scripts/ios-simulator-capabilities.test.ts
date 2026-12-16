import { describe, expect, it, vi } from "vitest";
import { OperationError, type TrialDependencies } from "../../scripts/ios-release-e2e.js";
import {
  IOS_SIMULATOR_CAPABILITY_TESTS,
  runSimulatorCapabilities,
  resolveCapabilityExecutionBudget,
} from "../../scripts/lib/ios-simulator-capabilities.js";

function passingResults() {
  return {
    testNodes: [
      {
        nodeType: "UI test bundle",
        name: "OpenClawUITests",
        children: IOS_SIMULATOR_CAPABILITY_TESTS.map((test) => ({
          nodeType: "Test Case",
          nodeIdentifier: `${test.split("/").slice(1).join("/")}()`,
          result: "Passed",
        })),
      },
    ],
  };
}

function fixture(failure?: "test" | "cleanup") {
  const events: string[] = [];
  const measure = vi.fn();
  const dependencies: TrialDependencies = {
    signal: new AbortController().signal,
    measure: true,
    now: () => 0,
    wait: async () => {},
    create: async (arm) => ({
      prepare: async () => {
        events.push(`${arm}:prepare`);
      },
      test: async () => {
        throw new Error("release UI tests must not run");
      },
      testCapabilities: async () => {
        events.push(`${arm}:test`);
        if (failure === "test") {
          throw new Error("native test failed");
        }
        return passingResults();
      },
      measure,
      cleanup: async () => {
        events.push(`${arm}:cleanup`);
        if (failure === "cleanup") {
          throw new Error("cleanup uncertain");
        }
      },
    }),
  };
  return { dependencies, events, measure };
}

describe("simulator capability execution deadline", () => {
  it("charges setup time to the original workflow budget", () => {
    const started = 1_800_000_000_000;
    const deadline = String(started + 75 * 60_000);
    expect(resolveCapabilityExecutionBudget(deadline, started + 20 * 60_000)).toBe(55 * 60_000);
    expect(resolveCapabilityExecutionBudget(deadline, started + 74 * 60_000)).toBe(60_000);
  });

  it("rejects exhausted or malformed budgets and never extends the standalone limit", () => {
    const now = 1_800_000_000_000;
    for (const value of [String(now), String(now - 1)]) {
      expect(() => resolveCapabilityExecutionBudget(value, now)).toThrow("native-test:timeout");
    }
    for (const value of ["", "not-a-date", "1e15", "9999999999999999"]) {
      expect(() => resolveCapabilityExecutionBudget(value, now)).toThrow("native-test:unsupported");
    }
    expect(resolveCapabilityExecutionBudget(String(now + 90 * 60_000), now)).toBe(75 * 60_000);
    expect(resolveCapabilityExecutionBudget(undefined, now)).toBe(75 * 60_000);
  });
});

describe("simulator capability pair", () => {
  it("preserves native operation identity and sanitized failure evidence", async () => {
    const { dependencies } = fixture();
    dependencies.create = async () => {
      throw new OperationError("native-build", "exit", 65, "** BUILD FAILED **");
    };
    const result = await runSimulatorCapabilities(dependencies);
    expect(result.trials[0]?.errors).toEqual(["native-build:exit"]);
    expect(result.trials[0]?.diagnostics).toEqual([
      { operation: "native-build", code: "exit", exitCode: 65, context: ["build-failed"] },
    ]);
  });

  it("finishes stock cleanup before creating the slim trial without collecting measurements", async () => {
    const { dependencies, events, measure } = fixture();
    const result = await runSimulatorCapabilities(dependencies);
    expect(result.complete).toBe(true);
    expect(result.trials.map((trial) => trial.tests)).toEqual([
      IOS_SIMULATOR_CAPABILITY_TESTS.map((testIdentifier) => ({
        testIdentifier,
        testResult: "Passed",
      })),
      IOS_SIMULATOR_CAPABILITY_TESTS.map((testIdentifier) => ({
        testIdentifier,
        testResult: "Passed",
      })),
    ]);
    expect(events).toEqual([
      "stock:prepare",
      "stock:test",
      "stock:cleanup",
      "simslim:prepare",
      "simslim:test",
      "simslim:cleanup",
    ]);
    expect(measure).not.toHaveBeenCalled();
  });

  it.each(["test", "cleanup"] as const)(
    "stops the pair after a stock %s failure",
    async (failure) => {
      const { dependencies, events } = fixture(failure);
      const result = await runSimulatorCapabilities(dependencies);
      expect(result.complete).toBe(false);
      expect(result.trials).toHaveLength(1);
      expect(result.trials[0]?.status).toBe("failed");
      expect(events).toEqual(["stock:prepare", "stock:test", "stock:cleanup"]);
    },
  );

  it("does not call a skipped capability case a passing pair", async () => {
    const { dependencies } = fixture();
    const create = dependencies.create;
    dependencies.create = async (...args) => ({
      ...(await create(...args)),
      testCapabilities: async () => {
        const result = passingResults();
        result.testNodes[0]!.children[0]!.result = "Skipped";
        return result;
      },
    });
    const result = await runSimulatorCapabilities(dependencies);
    expect(result.complete).toBe(false);
    expect(result.trials[0]?.resultValidation?.reason).toBe("test-skipped");
  });

  it("retains structural rejection evidence without copying arbitrary result strings", async () => {
    const { dependencies, events } = fixture();
    const create = dependencies.create;
    dependencies.create = async (...args) => ({
      ...(await create(...args)),
      testCapabilities: async () => {
        events.push(`${args[0]}:test`);
        const result = passingResults();
        result.testNodes[0]!.nodeType = "Unit test bundle";
        result.testNodes[0]!.children[0]!.nodeIdentifier = "private-result-identifier";
        return result;
      },
    });
    const result = await runSimulatorCapabilities(dependencies);
    expect(result.complete).toBe(false);
    expect(result.trials[0]?.resultValidation).toEqual({
      reason: "test-identity-or-result",
      summary: {
        visited: 3,
        truncated: false,
        nodeTypes: { "Unit test bundle": 1, "Test Case": 2 },
        bundleTypes: ["Unit test bundle"],
        results: ["Passed", "Passed"],
        identifierForms: ["other", "canonical"],
        unmatchedSelectors: [...IOS_SIMULATOR_CAPABILITY_TESTS],
      },
    });
    expect(JSON.stringify(result)).not.toContain("private-result-identifier");
    expect(events).toEqual(["stock:prepare", "stock:test", "stock:cleanup"]);
  });

  it("bounds rejection summaries for oversized result trees", async () => {
    const { dependencies } = fixture();
    const create = dependencies.create;
    dependencies.create = async (...args) => ({
      ...(await create(...args)),
      testCapabilities: async () => {
        const result = passingResults();
        result.testNodes[0]!.children = Array.from(
          { length: 300 },
          () => result.testNodes[0]!.children[0]!,
        );
        return result;
      },
    });
    const result = await runSimulatorCapabilities(dependencies);
    expect(result.complete).toBe(false);
    expect(result.trials[0]?.resultValidation?.summary).toMatchObject({
      visited: 256,
      truncated: true,
      nodeTypes: { "UI test bundle": 1, "Test Case": 255 },
    });
  });
});
