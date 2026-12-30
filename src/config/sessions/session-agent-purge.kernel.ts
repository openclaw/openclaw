import { resolveStoredSessionOwnerAgentId } from "../../gateway/session-store-key.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { deleteTemplateScriptsInDatabase } from "../../templates/script-review.kernel.js";
import { readSessionEntryStore } from "./session-accessor.sqlite-entry-store.js";
import {
  assertPlannedLifecycleArtifactEntriesUnchanged,
  deleteMaterializedSessionStatePlans,
  deletePlannedLifecycleArtifactEntries,
  planSessionStateAfterEntryRemoval,
} from "./session-accessor.sqlite-lifecycle-state.js";
import type { SessionEntryMaintenancePlan } from "./session-accessor.sqlite-lifecycle-types.js";
import {
  collectProjectedReferencedSessionIds,
  collectSessionStateIdsForEntry,
} from "./session-accessor.sqlite-references.js";
import type {
  SessionAgentPurgeCommit,
  SessionAgentPurgePlan,
  SessionAgentPurgeResult,
  SessionAgentPurgeSelection,
} from "./session-agent-purge.types.js";
import { deleteAgentToolUsageInDatabase } from "./tool-usage.kernel.js";

function isDeletedAgentEntry(input: SessionAgentPurgeSelection, sessionKey: string): boolean {
  return (
    resolveStoredSessionOwnerAgentId({
      cfg: input.cfg,
      agentId: input.storeAgentId,
      sessionKey,
    }) === input.agentId
  );
}

export function prepareSessionAgentPurgeInDatabase(
  database: OpenClawAgentDatabase,
  input: SessionAgentPurgeSelection,
): SessionAgentPurgePlan {
  const remainingStore = readSessionEntryStore(database);
  const entryRemovals = Object.entries(remainingStore).flatMap(([sessionKey, entry]) => {
    if (!isDeletedAgentEntry(input, sessionKey)) {
      return [];
    }
    delete remainingStore[sessionKey];
    return [{ expectedEntry: structuredClone(entry), sessionKey }];
  });
  const referencedSessionIds = collectProjectedReferencedSessionIds({
    database,
    excludedSessionKeys: entryRemovals.map(({ sessionKey }) => sessionKey),
    projectedStore: remainingStore,
    candidateSessionIds: entryRemovals.flatMap(({ expectedEntry }) =>
      collectSessionStateIdsForEntry(expectedEntry),
    ),
  });
  const deletePlans = entryRemovals.flatMap(({ expectedEntry: entry }) =>
    planSessionStateAfterEntryRemoval({
      archiveDirectory: input.archiveDirectory,
      database,
      entry,
      referencedSessionIds,
    }),
  );
  return { deletePlans, entryRemovals };
}

export function commitSessionAgentPurgeInDatabase(
  database: OpenClawAgentDatabase,
  input: Pick<
    SessionAgentPurgeCommit,
    keyof SessionAgentPurgeSelection | "entryRemovals" | "materializedPlans"
  >,
  applyMaintenance: (database: OpenClawAgentDatabase) => SessionEntryMaintenancePlan,
): SessionAgentPurgeResult {
  const currentOwnedSessionKeys = Object.keys(readSessionEntryStore(database))
    .filter((sessionKey) => isDeletedAgentEntry(input, sessionKey))
    .toSorted();
  const plannedSessionKeys = input.entryRemovals.map(({ sessionKey }) => sessionKey).toSorted();
  if (JSON.stringify(currentOwnedSessionKeys) !== JSON.stringify(plannedSessionKeys)) {
    throw new Error("SQLite deleted-agent session entries changed before purge");
  }
  assertPlannedLifecycleArtifactEntriesUnchanged(database, input.entryRemovals);
  const archivedTranscripts = deleteMaterializedSessionStatePlans(
    database,
    input.materializedPlans,
    undefined,
    new Set(plannedSessionKeys),
  );
  deletePlannedLifecycleArtifactEntries(database, input.entryRemovals);
  if (database.agentId === input.agentId) {
    deleteAgentToolUsageInDatabase(database.db);
    deleteTemplateScriptsInDatabase(database.db);
  }
  return { archivedTranscripts, maintenancePlans: [applyMaintenance(database)] };
}
