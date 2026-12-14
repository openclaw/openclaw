import type { UpdateRunRecord } from "./update-run-record.js";

const VERIFIED_STEP_PREFIX = "finalize:data-at-risk-verified:";

export function readRecordedDataAtRisk(run: UpdateRunRecord | undefined): string | undefined {
  const recovery = run?.verification.recovery;
  return recovery?.serviceRestartSafe === false ? recovery.dataAtRisk : undefined;
}

export function dataAtRiskVerifiedStep(markedRunId: string): string {
  return `${VERIFIED_STEP_PREFIX}${markedRunId}`;
}

function hasVerifiedDataAtRisk(
  runs: readonly (UpdateRunRecord | undefined)[],
  markedRunId: string,
): boolean {
  const step = dataAtRiskVerifiedStep(markedRunId);
  return runs.some((run) =>
    run?.steps.some((entry) => entry.step === step && entry.status === "completed"),
  );
}

export function findUnverifiedDataAtRisk(
  marked: UpdateRunRecord | undefined,
  history: readonly (UpdateRunRecord | undefined)[],
): string | undefined {
  const mark = readRecordedDataAtRisk(marked);
  return mark && marked && !hasVerifiedDataAtRisk(history, marked.runId) ? mark : undefined;
}

export type RecordedDataAtRisk = {
  runId: string;
  mark: string;
  databaseRestored?: true;
};

export function describeRecordedDataAtRisk(run: UpdateRunRecord, mark: string): RecordedDataAtRisk {
  const restored = run.steps.some(
    (entry) =>
      (entry.step === "database rollback" && entry.status === "completed") ||
      (entry.step === "diagnostic:database rollback" &&
        entry.detail?.startsWith("Restored pre-migration databases") === true),
  );
  return { runId: run.runId, mark, ...(restored ? { databaseRestored: true as const } : {}) };
}

export function listUnverifiedDataAtRisk(
  history: readonly UpdateRunRecord[],
): RecordedDataAtRisk[] {
  return history.flatMap((run) => {
    const mark = findUnverifiedDataAtRisk(run, history);
    return mark ? [describeRecordedDataAtRisk(run, mark)] : [];
  });
}
