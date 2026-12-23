import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { DEFAULT_AGENT_ID, parseAgentSessionKey } from "../../routing/session-key.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";

const RECOVERY_KEY_REST = /^legacy-main-conflict-(\d+)$/;

function recoveryKeyIndex(storedKey: string, ownerAgentId: string): number | undefined {
  const key = storedKey.trim().toLowerCase();
  const parsed = parseAgentSessionKey(key);
  if (parsed && parsed.agentId !== ownerAgentId && parsed.agentId !== DEFAULT_AGENT_ID) {
    return undefined;
  }
  const match = RECOVERY_KEY_REST.exec(parsed?.rest ?? key);
  return match ? Number(match[1]) : undefined;
}

function readStoredRecoveryKeys(database: Pick<OpenClawAgentDatabase, "db">) {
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

function readRecoverySessions(params: { agentId: string; env: NodeJS.ProcessEnv; path: string }) {
  const result = withOpenClawAgentDatabaseReadOnly(readStoredRecoveryKeys, params);
  if (!result.found) {
    return [];
  }
  return [
    ...result.value.nodes.map((row) => ({ row, live: row.entry_json !== "{}" })),
    ...result.value.archives.map((row) => ({ row, live: false })),
  ].flatMap(({ row, live }) => {
    const index = recoveryKeyIndex(row.session_key, params.agentId);
    return index === undefined ? [] : [{ index, live, sessionId: row.session_id }];
  });
}

export function sharesRecoveryKey(params: {
  agentId: string;
  env: NodeJS.ProcessEnv;
  otherPaths: readonly string[];
  path: string;
}): boolean {
  const { agentId, env } = params;
  const own = readRecoverySessions({ agentId, env, path: params.path }).filter((row) => row.live);
  if (own.length === 0) {
    return false;
  }
  const others = params.otherPaths.flatMap((path) => readRecoverySessions({ agentId, env, path }));
  return own.some((row) =>
    [...own, ...others].some(
      (other) => other.index === row.index && other.sessionId !== row.sessionId,
    ),
  );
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
