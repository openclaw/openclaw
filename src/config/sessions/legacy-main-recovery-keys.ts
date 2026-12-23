import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { DEFAULT_AGENT_ID, parseAgentSessionKey } from "../../routing/session-key.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";

const RECOVERY_KEY_REST = /^legacy-main-conflict-(\d+)$/;

export function recoveryKeyIndex(key: string, ownerAgentId: string): number | undefined {
  const parsed = parseAgentSessionKey(key);
  if (parsed && parsed.agentId !== ownerAgentId && parsed.agentId !== DEFAULT_AGENT_ID) {
    return undefined;
  }
  const match = RECOVERY_KEY_REST.exec(parsed?.rest ?? key.toLowerCase());
  return match ? Number(match[1]) : undefined;
}

export function readStoredRecoveryKeys(database: Pick<OpenClawAgentDatabase, "db">) {
  const db = getSessionKysely(database.db);
  const pattern = "%legacy-main-conflict-%";
  return {
    nodes: executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("session_nodes")
        .select(["session_key", "current_session_id as session_id", "entry_json"])
        .where("session_key", "like", pattern),
    ).rows,
    archives: executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("session_transcript_archives")
        .select(["session_key", "session_id"])
        .where("session_key", "like", pattern),
    ).rows,
  };
}

export function createRecoveryKeyAllocator(params: {
  env: NodeJS.ProcessEnv;
  ownerAgentId: string;
  stores: ReadonlyArray<{ databaseAgentId: string; path: string }>;
}): () => string {
  let reserved: Set<number> | undefined;
  return () => {
    if (!reserved) {
      reserved = new Set();
      for (const store of params.stores) {
        const result = withOpenClawAgentDatabaseReadOnly(readStoredRecoveryKeys, {
          agentId: store.databaseAgentId,
          env: params.env,
          path: store.path,
        });
        if (!result.found) {
          continue;
        }
        for (const row of [...result.value.nodes, ...result.value.archives]) {
          const index = recoveryKeyIndex(row.session_key, params.ownerAgentId);
          if (index !== undefined) {
            reserved.add(index);
          }
        }
      }
    }
    let index = 1;
    while (reserved.has(index)) {
      index += 1;
    }
    reserved.add(index);
    return `agent:${params.ownerAgentId}:legacy-main-conflict-${index}`;
  };
}
