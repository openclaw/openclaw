import { inspectSelfAndAncestorPidsSync } from "./restart-stale-pids.js";
import {
  formatUpdateRunOwnership,
  inspectUpdateRunDriverAbandonment,
  isPendingUpdateRunActivation,
  isUpdateRunContinuationCandidate,
  recordedUpdateRunDrivers,
} from "./update-run-activity.js";
import { inspectUpdateRunDriver, type UpdateRunDriver } from "./update-run-driver.js";
import type { UpdateRunRecord } from "./update-run-record.js";

const verifiedAncestorDrivers = new Set<string>();

function updateRunDriverKey(driver: UpdateRunDriver): string {
  return `${driver.host}\n${driver.pid}\n${driver.startIdentity}`;
}

type UpdateRunContinuationCheck = "continuation" | "not-continuation" | "ancestry-unverified";

function inspectCurrentUpdateRunContinuation(
  record: UpdateRunRecord,
  inheritedRunId: string | undefined,
  legacyCreatedAtMs?: number,
): UpdateRunContinuationCheck {
  if (!isUpdateRunContinuationCandidate(record, inheritedRunId)) {
    return "not-continuation";
  }
  const drivers = recordedUpdateRunDrivers(record);
  if (legacyCreatedAtMs !== undefined) {
    return record.status === "running" &&
      record.createdAtMs === legacyCreatedAtMs &&
      !drivers.length
      ? "continuation"
      : "not-continuation";
  }
  let ownsDriver = false;
  for (const driver of drivers) {
    const liveness = inspectUpdateRunDriver(driver);
    if (liveness === "dead") {
      continue;
    }
    if (liveness !== "alive") {
      return "not-continuation";
    }
    const key = updateRunDriverKey(driver);
    if (!verifiedAncestorDrivers.has(key)) {
      const ancestry = inspectSelfAndAncestorPidsSync(undefined, {
        requireVerifiedParent: true,
        throughPid: driver.pid,
      });
      if (!ancestry.complete) {
        return "ancestry-unverified";
      }
      if (!ancestry.pids.has(driver.pid)) {
        return "not-continuation";
      }
      verifiedAncestorDrivers.add(key);
    }
    ownsDriver = true;
  }
  return ownsDriver ? "continuation" : "not-continuation";
}

function formatUnverifiedUpdateRunAncestry(record: UpdateRunRecord): string {
  const pids = recordedUpdateRunDrivers(record)
    .map((driver) => driver.pid)
    .join(", ");
  return `Update ${record.runId} was inherited by this process, but this host could not read this process's ancestry to verify that its live driver (PID ${pids}) started it, so it was not treated as a continuation. This is a process-inspection failure, not evidence of another update. Restore process inspection (on Linux, readable /proc/<pid>/stat or a compatible proc-safe native helper), wait for the recorded driver to exit, then run \`openclaw update repair\`.`;
}

export type UpdateRepairDriverAdmission =
  | { kind: "continuation"; run: UpdateRunRecord }
  | { kind: "recovery"; runs: UpdateRunRecord[] }
  | { kind: "conflict"; reason: "ancestry-unverified" | "driver-conflict"; message: string };

export function inspectUpdateRepairDriverAdmission(
  runs: UpdateRunRecord[],
  inheritedRunId: string | undefined,
  legacyCreatedAtMs?: number,
  options: { preservePendingActivation?: boolean } = {},
): UpdateRepairDriverAdmission {
  let continuation: UpdateRunRecord | undefined;
  for (const run of runs) {
    const check = inspectCurrentUpdateRunContinuation(run, inheritedRunId, legacyCreatedAtMs);
    if (check === "continuation") {
      continuation = run;
    } else if (
      // A prepared --no-restart update waits for the next Gateway start, however long that takes.
      (options.preservePendingActivation && isPendingUpdateRunActivation(run)) ||
      !inspectUpdateRunDriverAbandonment(run, { explicit: true })
    ) {
      return {
        kind: "conflict",
        reason: check === "ancestry-unverified" ? "ancestry-unverified" : "driver-conflict",
        message:
          check === "ancestry-unverified"
            ? formatUnverifiedUpdateRunAncestry(run)
            : formatUpdateRunOwnership(run),
      };
    }
  }
  return continuation ? { kind: "continuation", run: continuation } : { kind: "recovery", runs };
}
