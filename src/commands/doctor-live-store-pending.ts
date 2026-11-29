import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import path from "node:path";
import { readOnlyOpenWouldCreateSqliteSidecars } from "../infra/sqlite-files.js";
import { hasUpdateDoctorMigrationCapture } from "../infra/update-doctor-migration-context.js";
import {
  isArtifactPreservingStateRead,
  withLiveStateReads,
} from "../state/artifact-preserving-state-reads.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";

// The stores the guard let the checks under `collectDoctorLiveStoreReads` read, one set per
// enclosing collection.
const liveStoreReads = new AsyncLocalStorage<readonly Set<string>[]>();

/**
 * Runs pending checks and adds to `into` every store the guard below let them read, so a
 * caller can close the readers those reads left open, including stores it did not list.
 * Enclosing collections receive the same stores.
 */
export function collectDoctorLiveStoreReads<T>(
  into: Set<string>,
  run: () => Promise<T>,
): Promise<T> {
  return liveStoreReads.run([...(liveStoreReads.getStore() ?? []), into], run);
}

/** Store reads here are served from copies: an updater's migration capture or an artifact-preserving read. */
export function storeReadsNeedCopies(): boolean {
  return hasUpdateDoctorMigrationCapture() || isArtifactPreservingStateRead();
}

/**
 * Runs a Doctor pending check's SQLite reads against the live stores, never a copy.
 *
 * It is undecidable under an updater's migration capture or an artifact-preserving read
 * (both require a copy), and when a listed store exists but no connection holds its WAL
 * sidecars open, because a read-only open would then create them. Beside a serving
 * Gateway, which holds its stores open, the reads decide.
 */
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
  for (const stores of liveStoreReads.getStore() ?? []) {
    for (const pathname of sqlitePaths) {
      stores.add(path.resolve(pathname));
    }
  }
  return withLiveStateReads(decide);
}
