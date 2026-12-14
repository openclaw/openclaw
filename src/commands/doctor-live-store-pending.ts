import { existsSync } from "node:fs";
import { readOnlyOpenWouldCreateSqliteSidecars } from "../infra/sqlite-files.js";
import { hasUpdateDoctorMigrationCapture } from "../infra/update-doctor-migration-context.js";
import {
  isArtifactPreservingStateRead,
  withLiveStateReads,
} from "../state/artifact-preserving-state-reads.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";

export function storeReadsNeedCopies(): boolean {
  return hasUpdateDoctorMigrationCapture() || isArtifactPreservingStateRead();
}

export async function decideDoctorPendingFromLiveStores(
  sqlitePaths: readonly string[],
  decide: () => DoctorMaintenancePending | Promise<DoctorMaintenancePending>,
): Promise<DoctorMaintenancePending> {
  if (storeReadsNeedCopies()) {
    return "undecidable";
  }
  if (
    sqlitePaths.some(
      (pathname) => existsSync(pathname) && readOnlyOpenWouldCreateSqliteSidecars(pathname),
    )
  ) {
    return "undecidable";
  }
  return withLiveStateReads(decide);
}
