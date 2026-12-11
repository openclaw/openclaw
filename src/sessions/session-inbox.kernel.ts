import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { coerceRequiredSqliteNumber } from "../infra/sqlite-number.js";
import { createSqliteSchemaEnsurer } from "../infra/sqlite-schema-ensure.js";
import { ensureStatePostgresFragment } from "../state/openclaw-state-db-engine.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import { getOpenClawStateFeatureSchemaSql } from "../state/openclaw-state-feature-schema.js";

const KINDS = ["subagent_completion", "final_reply", "cron_notice", "session_message"] as const;
const STATES = ["pending", "appended", "delivered"] as const;
export type SessionInboxKind = (typeof KINDS)[number];
export type SessionInboxState = (typeof STATES)[number];

export type SessionInboxInsert = {
  targetAgentId: string;
  targetSessionKey: string;
  kind: SessionInboxKind;
  idempotencyKey: string;
  payload: unknown;
  /** A legacy import may move an item whose input already reached history. */
  state?: "pending" | "appended";
};

export type SessionInboxRow = Omit<SessionInboxInsert, "state"> & {
  id: number;
  state: SessionInboxState;
  createdAt: number;
  attempts: number;
  nextAttemptAt: number | null;
};

export type SessionInboxMark = {
  ids: readonly number[];
  state?: SessionInboxState;
  failure?: { error: string; nextAttemptAt: number };
};

type InboxDatabase = Pick<DB, "session_inbox">;

const ensureSqliteSessionInbox = createSqliteSchemaEnsurer(
  () =>
    getOpenClawStateFeatureSchemaSql("session_inbox", {
      endMarker: "WHERE state <> 'delivered';",
    }),
  { tables: ["session_inbox"], indexes: ["idx_session_inbox_open"] },
);

function isMember<T extends string>(values: readonly T[], value: string): value is T {
  return values.some((member) => member === value);
}

/** Producers call this inside their own terminal write transaction; a repeated key is a no-op. */
export function insertSessionInboxRowsInDatabase(
  db: EngineConnection,
  rows: readonly SessionInboxInsert[],
  now = Date.now(),
): void {
  if (rows.length === 0) {
    return;
  }
  if (isPostgresSqlConnection(db)) {
    ensureStatePostgresFragment(db, "session_inbox");
  } else {
    ensureSqliteSessionInbox(db);
  }
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<InboxDatabase>(db)
      .insertInto("session_inbox")
      .values(
        rows.map((row) => ({
          target_agent_id: row.targetAgentId,
          target_session_key: row.targetSessionKey,
          kind: row.kind,
          idempotency_key: row.idempotencyKey,
          payload_json: JSON.stringify(row.payload),
          state: row.state ?? "pending",
          created_at: now,
          updated_at: now,
        })),
      )
      .onConflict((conflict) => conflict.column("idempotency_key").doNothing()),
  );
}

/** Open rows in FIFO order for one target; absent storage has none. */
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
      .select(["payload_json", "state", "created_at", "attempts", "next_attempt_at"])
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
      attempts: coerceRequiredSqliteNumber(row.attempts),
      nextAttemptAt:
        row.next_attempt_at === null ? null : coerceRequiredSqliteNumber(row.next_attempt_at),
    };
  });
}

/** Every target that still has owed rows: the Gateway-start recovery set. */
export function listOpenSessionInboxTargetsInDatabase(db: EngineConnection): string[] {
  if (!tableExists(db, "session_inbox")) {
    return [];
  }
  return executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<InboxDatabase>(db)
      .selectFrom("session_inbox")
      .select("target_session_key")
      .distinct()
      .where("state", "<>", "delivered"),
  ).rows.map((row) => row.target_session_key);
}

export function markSessionInboxRowsInDatabase(
  db: EngineConnection,
  mark: SessionInboxMark,
  now = Date.now(),
): void {
  if (mark.ids.length === 0 || !tableExists(db, "session_inbox")) {
    return;
  }
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<InboxDatabase>(db)
      .updateTable("session_inbox")
      .set((eb) => ({
        updated_at: now,
        ...(mark.state ? { state: mark.state } : {}),
        ...(mark.failure
          ? {
              attempts: eb("attempts", "+", 1),
              last_error: mark.failure.error,
              next_attempt_at: mark.failure.nextAttemptAt,
            }
          : {}),
      }))
      .where("id", "in", [...mark.ids]),
  );
}

/** Delivered rows stay as idempotency tombstones until this retention passes. */
const DELIVERED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function pruneDeliveredSessionInboxRowsInDatabase(db: EngineConnection, now = Date.now()) {
  if (!tableExists(db, "session_inbox")) {
    return;
  }
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<InboxDatabase>(db)
      .deleteFrom("session_inbox")
      .where("state", "=", "delivered")
      .where("updated_at", "<", now - DELIVERED_RETENTION_MS),
  );
}
