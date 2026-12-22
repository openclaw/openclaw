import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { publishSessionStateArchives } from "./session-accessor.sqlite-archive-store.js";
import type { SessionStateDeletePlan } from "./session-accessor.sqlite-archive-types.js";
import { materializeSessionStateDeletePlans } from "./session-accessor.sqlite-archive.js";
import { planSessionStateDeleteIfUnreferenced } from "./session-accessor.sqlite-delete-snapshot.js";
import type { SessionEntryRemovalPlan } from "./session-accessor.sqlite-lifecycle-types.js";
import { runSqliteSessionReclamation } from "./session-accessor.sqlite-reclamation-run.js";
import { createLifecycleArtifactReclamationPlan } from "./session-accessor.sqlite-reclamation.js";
import { readReferencedSessionIds } from "./session-accessor.sqlite-references.js";
import {
  getSessionKysely,
  resolveSqliteTranscriptArchiveDirectory,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { isSyntheticSessionMaintenanceKey } from "./store-maintenance-activity.js";

type ColdPlaceholderScope = { agentId: string; env: NodeJS.ProcessEnv; path: string };

function planColdPlaceholderReclamation(
  database: OpenClawAgentReadOnlyDatabase,
  archiveDirectory: string,
): { entries: SessionEntryRemovalPlan[]; deletePlans: SessionStateDeletePlan[] } {
  const placeholders = executeSqliteQuerySync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("session_nodes as node")
      .innerJoin("session_windows as window", "window.session_key", "node.session_key")
      .leftJoin("session_transcript_cold_archives as cold", "cold.session_id", "window.session_id")
      .select(["node.session_key", "window.session_id", "cold.session_id as cold_session_id"])
      .where("node.entry_valid", "=", -1)
      .where("node.entry_json", "=", "{}"),
  ).rows.filter((row) => isSyntheticSessionMaintenanceKey(row.session_key));
  const hotKeys = new Set(
    placeholders.filter((row) => row.cold_session_id === null).map((row) => row.session_key),
  );
  const rows = placeholders.filter((row) => !hotKeys.has(row.session_key));
  const referenced = readReferencedSessionIds(
    database,
    new Set(rows.map((row) => row.session_key)),
    rows.map((row) => row.session_id),
  );
  const plansByKey = new Map<string, SessionStateDeletePlan[] | null>();
  for (const row of rows) {
    const plans = plansByKey.get(row.session_key);
    if (plans === null) {
      continue;
    }
    const plan = planSessionStateDeleteIfUnreferenced({
      archiveTranscript: true,
      reclaimCold: true,
      archiveDirectory,
      database,
      referencedSessionIds: referenced,
      sessionId: row.session_id,
    });
    plansByKey.set(row.session_key, plan ? [...(plans ?? []), plan] : null);
  }
  const entries: SessionEntryRemovalPlan[] = [];
  const deletePlans: SessionStateDeletePlan[] = [];
  for (const [sessionKey, plans] of plansByKey) {
    if (plans) {
      entries.push({ sessionKey, expectedEntry: undefined });
      deletePlans.push(...plans);
    }
  }
  return { entries, deletePlans };
}

export async function reclaimColdSessionPlaceholders(
  scope: ColdPlaceholderScope,
  apply: boolean,
): Promise<number> {
  const databaseOptions = toDatabaseOptions(scope);
  const read = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      planColdPlaceholderReclamation(database, resolveSqliteTranscriptArchiveDirectory(scope)),
    databaseOptions,
  );
  if (!read.found) {
    return 0;
  }
  if (!apply || read.value.entries.length === 0) {
    return read.value.entries.length;
  }
  const { value } = await runSqliteSessionReclamation({
    plan: createLifecycleArtifactReclamationPlan({
      agentId: scope.agentId,
      databaseOptions,
      entries: read.value.entries,
      materializedPlans: await materializeSessionStateDeletePlans(read.value.deletePlans),
    }),
  });
  await publishSessionStateArchives(scope, value.archivedTranscripts);
  return value.removedEntries;
}
