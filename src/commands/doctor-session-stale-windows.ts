import { note } from "../../packages/terminal-core/src/note.js";
import { getSessionKysely } from "../config/sessions/session-accessor.sqlite-scope.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import type { ExistingAgentDatabaseTarget } from "../infra/session-sqlite-migration-readers.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import { withOpenClawAgentDatabaseWrite } from "../state/openclaw-agent-db-write.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  isOpenClawAgentDatabaseOpen,
} from "../state/openclaw-agent-db.js";
import { runDoctorAgentDatabaseOperationAsync } from "./doctor-agent-database-operation.js";

const STALE_WINDOW_AGE_MS = 24 * 60 * 60 * 1_000;

function staleInvalidEntryWindowQuery(
  database: { db: Parameters<typeof getSessionKysely>[0] },
  cutoff: number,
) {
  return getSessionKysely(database.db)
    .selectFrom("session_windows")
    .select("session_id")
    .where("status", "=", "running")
    .where("updated_at", "<", cutoff)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("session_nodes")
          .select("session_key")
          .whereRef("session_nodes.session_key", "=", "session_windows.session_key")
          .where("session_nodes.entry_valid", "=", -1),
      ),
    );
}

type StaleWindowOptions = { agentId: string; env: NodeJS.ProcessEnv; path: string };

async function countStaleWindows(options: StaleWindowOptions, cutoff: number): Promise<number> {
  const read = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      executeSqliteQuerySync(database.db, staleInvalidEntryWindowQuery(database, cutoff)).rows
        .length,
    options,
  );
  return read.found ? read.value : 0;
}

function endStaleWindows(options: StaleWindowOptions, cutoff: number, now: number) {
  return withOpenClawAgentDatabaseWrite(options, (database) => {
    const ids = executeSqliteQuerySync(
      database.db,
      staleInvalidEntryWindowQuery(database, cutoff),
    ).rows.map((row) => row.session_id);
    if (ids.length > 0) {
      executeSqliteQuerySync(
        database.db,
        getSessionKysely(database.db)
          .updateTable("session_windows")
          .set({ status: "killed", ended_at: now })
          .where("session_id", "in", ids),
      );
    }
    return ids.length;
  });
}

/** End running windows whose session entry was cleared and can no longer complete them. */
export async function repairStaleInvalidEntryWindows(params: {
  apply: boolean;
  env: NodeJS.ProcessEnv;
  targets: readonly ExistingAgentDatabaseTarget[];
  now?: number;
}): Promise<{ found: number; repaired: number }> {
  const now = params.now ?? Date.now();
  const cutoff = now - STALE_WINDOW_AGE_MS;
  let found = 0;
  let repaired = 0;
  for (const target of params.targets) {
    const options = { agentId: target.agentId, env: params.env, path: target.sqlitePath };
    const wasOpen = isOpenClawAgentDatabaseOpen(target.sqlitePath);
    try {
      const operation = await runDoctorAgentDatabaseOperationAsync({
        agentId: target.agentId,
        path: target.sqlitePath,
        run: () =>
          params.apply ? endStaleWindows(options, cutoff, now) : countStaleWindows(options, cutoff),
      });
      if (operation.ok) {
        found += operation.value;
        repaired += params.apply ? operation.value : 0;
      }
    } finally {
      if (!wasOpen) {
        await closeOpenClawAgentDatabaseByPathAsync(target.sqlitePath);
      }
    }
  }
  if (found > 0) {
    note(
      [
        `- ${params.apply ? "Ended" : "Would end"} ${found} running session window(s) whose session entry was already deleted.`,
        ...(params.apply ? [] : ['- Run "openclaw doctor --fix" to end them.']),
      ].join("\n"),
      "Session windows",
    );
  }
  return { found, repaired };
}
