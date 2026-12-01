import { describe, expect, it } from "vitest";
import { createUpdateRunRecordFixture } from "./update-run-record.test-support.js";
import { upsertStep } from "./update-run-step-upsert.js";
import { updateRunStepsFromResultStep } from "./update-run-step.js";

describe("update run step retention", () => {
  it("records a post-update plugin advisory per plugin without exceeding the step limit", () => {
    const record = createUpdateRunRecordFixture("advisories", { status: "running" });
    // Plugin advisories are evictable warnings, unlike required finalization receipts.
    for (let index = 0; index < 140; index += 1) {
      for (const row of updateRunStepsFromResultStep({
        name: `warning:finalize:plugins:${index}`,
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
