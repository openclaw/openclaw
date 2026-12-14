import type { UpdateRunRecord } from "./update-run-record.js";

const LOCATION = "Databases snapshotted at ";

export function formatUpdateDatabaseSnapshotReceipt(directory: string): string {
  return `${LOCATION}${directory}.`;
}

export function readUpdateDatabaseSnapshotReceipt(
  run: Pick<UpdateRunRecord, "steps">,
): string | undefined {
  const detail = run.steps.find((step) => step.step === "diagnostic:database snapshot")?.detail;
  return detail?.startsWith(LOCATION)
    ? /^(.+?\.databases)\.(?: |$)/u.exec(detail.slice(LOCATION.length))?.[1]
    : undefined;
}
