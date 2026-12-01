import { describe, expect, it } from "vitest";
import type { UpdateRunRecord } from "./update-run-record.js";
import { upsertStep } from "./update-run-step-upsert.js";
import { updateRunStepsFromResultStep } from "./update-run-step.js";

describe("update run step retention", () => {
  it("records a post-update plugin advisory per plugin without exceeding the step limit", () => {
    const record = { steps: [] } as unknown as UpdateRunRecord;
    // The convergence owner names one advisory row per plugin message `finalize:plugins:<n>`
    // (src/cli/update-cli/update-command-convergence.ts). A host with many plugins can emit
    // more advisories than the ledger keeps.
    for (let index = 0; index < 140; index += 1) {
      for (const row of updateRunStepsFromResultStep({
        name: `finalize:plugins:${index}`,
        command: "openclaw plugins update",
        cwd: "/install",
        durationMs: 0,
        exitCode: 0,
        advisory: { kind: "recoverable-maintenance", message: `plugin ${index} needs attention` },
      })) {
        expect(() => upsertStep(record, row)).not.toThrow();
      }
    }
  });
});
