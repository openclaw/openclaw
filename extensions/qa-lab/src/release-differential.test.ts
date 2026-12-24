import { expect, it } from "vitest";
import { compareReleaseSteps, type DifferentialStep } from "./release-differential.js";

it("flags an empty result and new errors despite a successful exit", () => {
  const step: DifferentialStep = {
    step: "search",
    exitCode: 0,
    durationMs: 1000,
    observations: { hits: 3 },
    errorSignatures: ["already present"],
  };
  expect(
    compareReleaseSteps(
      [step],
      [
        {
          ...step,
          observations: { hits: 0 },
          durationMs: 2000,
          errorSignatures: ["already present", "fallback"],
        },
      ],
    ).findings,
  ).toEqual([
    "search: hits 3 → 0",
    "search: new error: fallback",
    "search: duration 1000 ms → 2000 ms",
  ]);
  const empty = {
    ...step,
    observations: { hits: 0 },
    failedExpectation: "The indexed note was absent",
  };
  expect(compareReleaseSteps([empty], [empty])).toEqual({
    findings: [],
    referenceErrors: ["baseline: search: The indexed note was absent"],
  });
});
