import type { UpdateRunRecord } from "./update-run-record.js";

const CHANGING_PHASES = new Set(["repairing", "activating", "restarting", "verifying"]);

export function isNeverActivatedFailedUpdate(run: UpdateRunRecord): boolean {
  const capture = run.origin.updateRecoveryCapture;
  const recovery = run.verification.recovery;
  return (
    run.status === "failed" &&
    run.finishedAtMs !== null &&
    run.steps.some((step) => step.step === "requested") &&
    run.steps.some((step) => step.step === "original-state-capture") &&
    !run.steps.some((step) => CHANGING_PHASES.has(step.step)) &&
    run.repair.length === 0 &&
    !(recovery?.serviceRestartSafe === false && recovery.dataAtRisk) &&
    !run.verification.rollbackOutcome &&
    !capture?.doctorCompleted &&
    !capture?.configWrites.length
  );
}
