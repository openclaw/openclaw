import { expect, it } from "vitest";
import { formatUpdateStepTimings } from "../../scripts/e2e/lib/upgrade-survivor/update-step-timings.mjs";

it("prints only numeric timings with allowlisted labels", () => {
  expect(
    formatUpdateStepTimings({
      steps: [
        {
          name: "post-plugin doctor",
          durationMs: 580_000,
          stderrTail: "token=secret",
          diagnostics: [
            "Doctor sections: startup 0.0 s, pending.config-flow 3.0 s, config-flow 231.7 s, /home/u/x 9.0 s; slowest contributions: database-engine 97.3 s, Bad Name 5.0 s",
          ],
        },
        { name: "token\nsecret", durationMs: 1 },
        { step: "staging", startedAtMs: 1_000, endedAtMs: 31_000 },
      ],
      phaseTimings: [{ phase: "targetConfigConvergence", durationMs: 799_021 }],
    }),
  ).toEqual([
    "update steps: post-plugin doctor=580s, staging=30s",
    "update phases: targetConfigConvergence=799s",
    "update post-plugin doctor sections: config-flow=231.7s, database-engine=97.3s",
  ]);
});
