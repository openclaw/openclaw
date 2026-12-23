import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { DEFAULT_AGENT_ID, parseAgentSessionKey } from "../../routing/session-key.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";

const RECOVERY_KEY_REST = /^legacy-main-conflict-(\d+)$/;

export type StoredRecoveryKey = { index: number; sessionId: string; stored: "node" | "archive" };

export function recoveryKeyIndex(key: string, ownerAgentId: string): number | undefined {
  const parsed = parseAgentSessionKey(key);
  if (parsed && parsed.agentId !== ownerAgentId && parsed.agentId !== DEFAULT_AGENT_ID) {
    return undefined;
  }
  const match = RECOVERY_KEY_REST.exec(parsed?.rest ?? key.toLowerCase());
  return match ? Number(match[1]) : undefined;
}

export function readStoredRecoveryKeys(
  database: Pick<OpenClawAgentDatabase, "db">,
  ownerAgentId: string,
): Array<StoredRecoveryKey & { key: string }> {
  const db = getSessionKysely(database.db);
  const read = (
    stored: StoredRecoveryKey["stored"],
    rows: ReadonlyArray<{ session_key: string; session_id: string }>,
  ) =>
    rows.flatMap(({ session_key: key, session_id: sessionId }) => {
      const index = recoveryKeyIndex(key, ownerAgentId);
      return index === undefined ? [] : [{ index, key, sessionId, stored }];
    });
  return [
    ...read(
      "node",
      executeSqliteQuerySync(
        database.db,
        db.selectFrom("session_nodes").select(["session_key", "current_session_id as session_id"]),
      ).rows,
    ),
    ...read(
      "archive",
      executeSqliteQuerySync(
        database.db,
        db.selectFrom("session_transcript_archives").select(["session_key", "session_id"]),
      ).rows,
    ),
  ];
}
