import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { createSqliteSchemaEnsurer } from "../infra/sqlite-schema-ensure.js";
import { ensureStatePostgresFragment } from "../state/openclaw-state-db-engine.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import { getOpenClawStateFeatureSchemaSql } from "../state/openclaw-state-feature-schema.js";

const KINDS = ["subagent_completion", "final_reply", "cron_notice", "session_message"] as const;
const STATES = ["pending", "appended", "delivered"] as const;
export type SessionInboxKind = (typeof KINDS)[number];
export type SessionInboxState = (typeof STATES)[number];

function isMember<T extends string>(values: readonly T[], value: string): value is T {
  return values.some((member) => member === value);
}

export type SessionInboxInsert = {
  targetAgentId: string;
  targetSessionKey: string;
  kind: SessionInboxKind;
  idempotencyKey: string;
  payload: unknown;
};

export type SessionInboxRow = {
  id: number;
  targetAgentId: string;
  targetSessionKey: string;
  kind: SessionInboxKind;
  idempotencyKey: string;
  payload: unknown;
  state: SessionInboxState;
  sendStartedAt: number | null;
  attempts: number;
  nextAttemptAt: number | null;
  lastError: string | null;
  createdAt: number;
};

export type SessionInboxMark = {
  ids: readonly number[];
  state?: SessionInboxState;
  sendStartedAt?: number;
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

function ensureSessionInbox(db: EngineConnection): void {
  if (isPostgresSqlConnection(db)) {
    ensureStatePostgresFragment(db, "session_inbox");
  } else {
    ensureSqliteSessionInbox(db);
  }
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
  ensureSessionInbox(db);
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
          state: "pending",
          created_at: now,
          updated_at: now,
        })),
      )
      .onConflict((conflict) => conflict.column("idempotency_key").doNothing()),
  );
}

/** Open rows in FIFO order, for one target or every target when none is named. */
export function listOpenSessionInboxRowsInDatabase(
  db: EngineConnection,
  targetSessionKey?: string,
): SessionInboxRow[] {
  if (!tableExists(db, "session_inbox")) {
    return [];
  }
  let query = getNodeSqliteKysely<InboxDatabase>(db)
    .selectFrom("session_inbox")
    .selectAll()
    .where("state", "<>", "delivered");
  if (targetSessionKey !== undefined) {
    query = query.where("target_session_key", "=", targetSessionKey);
  }
  // The table CHECK constraints admit only these values; skip anything a future writer adds.
  return executeSqliteQuerySync(db, query.orderBy("id")).rows.flatMap((row) => {
    const { kind, state } = row;
    const payload: unknown = JSON.parse(row.payload_json);
    if (!isMember(KINDS, kind) || !isMember(STATES, state)) {
      return [];
    }
    return [
      {
        id: row.id,
        targetAgentId: row.target_agent_id,
        targetSessionKey: row.target_session_key,
        kind,
        idempotencyKey: row.idempotency_key,
        payload,
        state,
        sendStartedAt: row.send_started_at,
        attempts: row.attempts,
        nextAttemptAt: row.next_attempt_at,
        lastError: row.last_error,
        createdAt: row.created_at,
      },
    ];
  });
}

/** Delivered rows stay as idempotency tombstones until this retention passes. */
const DELIVERED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function markSessionInboxRowsInDatabase(
  db: EngineConnection,
  mark: SessionInboxMark,
  now = Date.now(),
): void {
  if (mark.ids.length === 0 || !tableExists(db, "session_inbox")) {
    return;
  }
  const kysely = getNodeSqliteKysely<InboxDatabase>(db);
  executeSqliteQuerySync(
    db,
    kysely
      .updateTable("session_inbox")
      .set((eb) => ({
        updated_at: now,
        ...(mark.state ? { state: mark.state } : {}),
        ...(mark.sendStartedAt !== undefined ? { send_started_at: mark.sendStartedAt } : {}),
        ...(mark.failure
          ? {
              attempts: eb("attempts", "+", 1),
              last_error: mark.failure.error,
              next_attempt_at: mark.failure.nextAttemptAt,
            }
          : {}),
      }))
      .where("id", "in", mark.ids),
  );
}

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
