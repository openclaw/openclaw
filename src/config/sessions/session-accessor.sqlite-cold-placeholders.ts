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
  const db = getSessionKysely(database.db);
  const rows = executeSqliteQuerySync(
    database.db,
    db
      .selectFrom("session_nodes as node")
      .innerJoin("session_windows as window", "window.session_key", "node.session_key")
      .select(["node.session_key", "window.session_id"])
      .where("node.entry_valid", "=", -1)
      .where("node.entry_json", "=", "{}")
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("session_windows as hot")
              .select("hot.session_id")
              .whereRef("hot.session_key", "=", "node.session_key")
              .where((hotEb) =>
                hotEb.not(
                  hotEb.exists(
                    hotEb
                      .selectFrom("session_transcript_cold_archives as cold")
                      .select("cold.session_id")
                      .whereRef("cold.session_id", "=", "hot.session_id"),
                  ),
                ),
              ),
          ),
        ),
      )
      .orderBy("node.session_key")
      .orderBy("window.session_id"),
  ).rows.filter((row) => isSyntheticSessionMaintenanceKey(row.session_key));
  const windowsByKey = new Map<string, string[]>();
  for (const row of rows) {
    windowsByKey.set(row.session_key, [
      ...(windowsByKey.get(row.session_key) ?? []),
      row.session_id,
    ]);
  }
  const referenced = readReferencedSessionIds(
    database,
    new Set(windowsByKey.keys()),
    rows.map((row) => row.session_id),
  );
  const entries: SessionEntryRemovalPlan[] = [];
  const deletePlans: SessionStateDeletePlan[] = [];
  for (const [sessionKey, windows] of windowsByKey) {
    const plans = windows.flatMap(
      (sessionId) =>
        planSessionStateDeleteIfUnreferenced({
          archiveTranscript: true,
          reclaimCold: true,
          archiveDirectory,
          database,
          referencedSessionIds: referenced,
          sessionId,
        }) ?? [],
    );
    if (plans.length === windows.length) {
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
