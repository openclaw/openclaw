import { findEvictableStep, omitUpdateRunStep } from "./update-run-codec.js";
import { UPDATE_RUN_STEP_LIMIT } from "./update-run-limits.js";
import { UPDATE_RUN_TRUNCATED_STEP } from "./update-run-omission.js";
import type { UpdateRunStepInput } from "./update-run-mutation.types.js";
import type { UpdateRunRecord } from "./update-run-record.js";
import { appendUpdateRunConfigMigrations } from "./update-run-step.js";
import { updateRunStepKey } from "./update-run-step-key.js";

export function upsertStep(record: UpdateRunRecord, input: UpdateRunStepInput): void {
  const { configChanges, ...diagnostic } = input;
  const step = { ...diagnostic, step: updateRunStepKey(input.step) };
  if (step.step === UPDATE_RUN_TRUNCATED_STEP) {
    return;
  }
  appendUpdateRunConfigMigrations(record, configChanges);
  const index = record.steps.findIndex((existing) => existing.step === step.step);
  if (index >= 0) {
    record.steps[index] = { ...record.steps[index], ...step };
  } else {
    record.steps.push(step);
  }
  while (record.steps.length > UPDATE_RUN_STEP_LIMIT) {
    const disposable = findEvictableStep(record.steps, true);
    if (disposable < 0) {
      throw new Error("Update run retained steps exceed the step limit");
    }
    omitUpdateRunStep(record.steps, disposable);
  }
}
