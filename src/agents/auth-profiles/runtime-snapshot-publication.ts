import { deferSqlitePostCommitPublication } from "../../infra/sqlite-post-commit.js";
import { authProfilesLog } from "./constants.js";
import { mergeRuntimeExternalProfileReferences } from "./runtime-external-profile-references.js";
import {
  preserveResolvedSecretBackedCredentials,
  runtimeAuthProfileSnapshotSharesOwner,
  type OwnedRuntimeAuthProfileStoreSnapshotEntry,
} from "./runtime-snapshot-owner.js";
import {
  clearRuntimeAuthProfileStoreSnapshotAtDatabasePath,
  setRuntimeAuthProfileStoreSnapshotAtDatabasePath,
  type RuntimeSnapshotRenewal,
} from "./runtime-snapshots.js";
import type { AuthProfileDatabase } from "./sqlite.js";
import type { AuthProfileStore, AuthProfileStoreOwner } from "./types.js";

export function publishPreparedRuntimeAuthProfileStoreSnapshot(
  agentDir: string | undefined,
  existing: OwnedRuntimeAuthProfileStoreSnapshotEntry,
  owner: AuthProfileStoreOwner,
  refreshed: AuthProfileStore,
  options: {
    predecessor?: AuthProfileStore;
    candidates?: OwnedRuntimeAuthProfileStoreSnapshotEntry["legacyCandidates"];
    renewal?: RuntimeSnapshotRenewal;
  } = {},
): void {
  const { predecessor, candidates, renewal } = options;
  let rebuilt = refreshed;
  if (runtimeAuthProfileSnapshotSharesOwner(existing.owner, owner)) {
    const currentMaterialized = preserveResolvedSecretBackedCredentials({
      next: refreshed,
      existing: existing.store,
    });
    const materialized = predecessor
      ? preserveResolvedSecretBackedCredentials({
          next: currentMaterialized,
          existing: predecessor,
        })
      : currentMaterialized;
    rebuilt = mergeRuntimeExternalProfileReferences({
      next: materialized,
      existing: existing.store,
    });
  }
  setRuntimeAuthProfileStoreSnapshotAtDatabasePath(
    rebuilt,
    owner.databasePath,
    agentDir,
    owner,
    candidates,
    renewal,
  );
}

export type RuntimeSnapshotPublication = {
  agentDir?: string;
  databasePath: string;
  publish: () => boolean;
};

export function publishRuntimeSnapshotsAfterCommit(
  publication: RuntimeSnapshotPublication,
): boolean {
  try {
    return publication.publish();
  } catch (err) {
    clearRuntimeAuthProfileStoreSnapshotAtDatabasePath(
      publication.databasePath,
      publication.agentDir,
    );
    authProfilesLog.warn("auth profile store committed but runtime snapshot publication failed", {
      err,
    });
    return false;
  }
}

export function deferRuntimeSnapshotsAfterCommit(
  database: AuthProfileDatabase,
  publication: RuntimeSnapshotPublication,
  publishWithoutTransaction = false,
): void {
  const publish = () => publishRuntimeSnapshotsAfterCommit(publication);
  if (!deferSqlitePostCommitPublication(database.db, publish) && publishWithoutTransaction) {
    publish();
  }
}
