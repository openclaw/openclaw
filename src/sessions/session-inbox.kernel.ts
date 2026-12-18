import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { coerceRequiredSqliteNumber } from "../infra/sqlite-number.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../state/openclaw-state-db.generated.js";

const KINDS = ["subagent_completion", "final_reply", "cron_notice", "session_message"] as const;
const STATES = ["pending", "appended", "delivered"] as const;
type SessionInboxKind = (typeof KINDS)[number];
type SessionInboxState = (typeof STATES)[number];

export type SessionInboxRow = {
  id: number;
  targetAgentId: string;
  targetSessionKey: string;
  kind: SessionInboxKind;
  idempotencyKey: string;
  payload: unknown;
  state: SessionInboxState;
  createdAt: number;
};

type InboxDatabase = Pick<DB, "session_inbox">;

function isMember<T extends string>(values: readonly T[], value: string): value is T {
  return values.some((member) => member === value);
}

export function listOpenSessionInboxRowsInDatabase(
  db: EngineConnection,
  targetSessionKey: string,
): SessionInboxRow[] {
  if (!tableExists(db, "session_inbox")) {
    return [];
  }
  const { rows } = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<InboxDatabase>(db)
      .selectFrom("session_inbox")
      .select(["id", "target_agent_id", "target_session_key", "kind", "idempotency_key"])
      .select(["payload_json", "state", "created_at"])
      .where("target_session_key", "=", targetSessionKey)
      .where("state", "<>", "delivered")
      .orderBy("id"),
  );
  return rows.map((row) => {
    const { kind, state } = row;
    if (!isMember(KINDS, kind) || !isMember(STATES, state)) {
      throw new Error(`Session inbox row ${row.id} has an unknown kind or state`);
    }
    const payload: unknown = JSON.parse(row.payload_json);
    return {
      id: coerceRequiredSqliteNumber(row.id),
      targetAgentId: row.target_agent_id,
      targetSessionKey: row.target_session_key,
      kind,
      idempotencyKey: row.idempotency_key,
      payload,
      state,
      createdAt: coerceRequiredSqliteNumber(row.created_at),
    };
  });
}
