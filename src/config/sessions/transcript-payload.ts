import type { DatabaseSync } from "node:sqlite";
import { sql, type Expression, type RawBuilder } from "kysely";
import {
  jsonNativeFieldsValid,
  jsonPathValue,
  jsonRemovePaths,
  jsonType,
  jsonValid,
} from "../../infra/database-engine/json-values.js";
import { getPostgresPhysicalFacts } from "../../infra/database-engine/physical-facts.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
  prepareSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import { getAdmittedSqliteSchemaFacts } from "../../infra/sqlite-schema-facts.js";
import { resolveZstdCodec } from "../../infra/zstd-codec.js";
import { getActiveContinuationTurnContext } from "../../state/continuation-turn-context-store.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION } from "../../state/openclaw-schema-versions.js";
import { findSessionTranscriptHeader } from "./session-entry-codec.js";
import {
  projectModelContextEventSql,
  projectModelContextNavigationSql,
  projectResetBoundaryNavigationSql,
} from "./session-model-context-projection.js";
import { projectSessionTranscriptReportFacts } from "./session-transcript-report-facts.js";
import {
  readTranscriptPayloadNavigation,
  TRANSCRIPT_PAYLOAD_MIN_NAVIGATION_BYTES,
} from "./transcript-payload-navigation.js";
import {
  MAX_COMPRESSED_EVENT_BYTES,
  type TranscriptPayloadAlias,
} from "./transcript-payload-read.js";
import {
  deriveTranscriptPredicateFields,
  type TranscriptPredicateFields,
} from "./transcript-predicate-fields.js";

export {
  MAX_COMPRESSED_EVENT_BYTES,
  readTranscriptPayload,
  transcriptEventFieldSql,
  transcriptEventFieldsSql,
  transcriptEventJsonSql,
  type TranscriptPayloadAlias,
} from "./transcript-payload-read.js";

const MIN_COMPRESS_BYTES = 1024;

export type TranscriptPayloadRecord = TranscriptPredicateFields & {
  event_json: string | null;
  event_zstd: Uint8Array | null;
  event_utf8_bytes: number | null;
  navigation_json: string | null;
};

export type PreparedTranscriptPayload = {
  eventJson: string;
  storageEncoding: string;
  payload: TranscriptPayloadRecord;
};

export type TranscriptEventInsertRow = {
  seq: number;
  eventJson: string;
  createdAt: number;
  eventId?: string;
  parsedEvent?: unknown;
  preparedPayload?: PreparedTranscriptPayload;
};

type StoredTranscriptIdentity = DB["transcript_event_identities"];
export type TranscriptIdentityInsertRow = {
  seq: number;
  createdAt: number;
  eventId: StoredTranscriptIdentity["event_id"];
  eventType: StoredTranscriptIdentity["event_type"];
  parentId: StoredTranscriptIdentity["parent_id"];
  messageIdempotencyKey: StoredTranscriptIdentity["message_idempotency_key"];
};

export const TRANSCRIPT_INSERT_BATCH_SIZE = 512;

export const TRANSCRIPT_PAYLOAD_COLUMNS = [
  "session_id",
  "seq",
  "event_json",
  "event_zstd",
  "event_utf8_bytes",
  "navigation_json",
  "navigation_type",
  "navigation_custom_type",
  "navigation_display",
  "message_role",
  "navigation_last_type",
  "navigation_last_custom_type",
  "navigation_valid",
  "created_at",
] as const;

function eventBelongsToContinuationTurnRun(
  eventJson: string,
  parsedEvent: unknown,
  turnRunId: string,
): boolean {
  if (!eventJson.includes(turnRunId)) {
    return false;
  }
  try {
    // SAFETY: JSON payload is written by the canonical SQLite owner and validated before use.
    const parsed = (parsedEvent ?? JSON.parse(eventJson)) as {
      runId?: unknown;
      __openclaw?: { runId?: unknown; inputRunId?: unknown };
      message?: {
        runId?: unknown;
        __openclaw?: { runId?: unknown; inputRunId?: unknown };
      };
    };
    const topMeta = parsed["__openclaw"];
    const msgMeta = parsed.message?.["__openclaw"];
    return (
      parsed.runId === turnRunId ||
      topMeta?.runId === turnRunId ||
      topMeta?.inputRunId === turnRunId ||
      parsed.message?.runId === turnRunId ||
      msgMeta?.runId === turnRunId ||
      msgMeta?.inputRunId === turnRunId
    );
  } catch {
    return false;
  }
}

function readActiveContinuationTurnLineageContext(
  database: EngineConnection,
  sessionId: string,
): { turnRunId: string; ownerLineageId: string } | null {
  const activeCtx = getActiveContinuationTurnContext();
  if (!activeCtx) {
    return null;
  }
  try {
    const row = database // sqlite-allow-raw -- One-row lineage lookup on the caller's connection.
      .prepare(`SELECT owner_lineage_id FROM session_nodes WHERE current_session_id = ? LIMIT 1`)
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(sessionId) as { owner_lineage_id?: string | null } | undefined;
    if (typeof row?.owner_lineage_id === "string" && row.owner_lineage_id.length > 0) {
      return { turnRunId: activeCtx.turnRunId, ownerLineageId: row.owner_lineage_id };
    }
    return null;
  } catch {
    return null;
  }
}

export function createTranscriptEventInserter(database: EngineConnection, sessionId: string) {
  const kysely =
    getNodeSqliteKysely<
      Pick<
        DB,
        "transcript_events" | "transcript_event_identities" | "transcript_event_owner_lineage"
      >
    >(database);
  const continuationTurn = readActiveContinuationTurnLineageContext(database, sessionId);
  let insertLineage: ReturnType<typeof prepareLineageInsert> | undefined;
  const prepareLineageInsert = () =>
    prepareSqliteQuerySync<{ seq: number; ownerLineageId: string }>(database, (parameter) =>
      kysely.insertInto("transcript_event_owner_lineage").values({
        session_id: sessionId,
        seq: parameter((row) => row.seq),
        owner_lineage_id: parameter((row) => row.ownerLineageId),
      }),
    );
  const insertOwnerLineage = (rows: readonly TranscriptEventInsertRow[]): void => {
    if (!continuationTurn) {
      return;
    }
    const { ownerLineageId, turnRunId } = continuationTurn;
    for (const row of rows) {
      if (eventBelongsToContinuationTurnRun(row.eventJson, row.parsedEvent, turnRunId)) {
        insertLineage ??= prepareLineageInsert();
        insertLineage({ seq: row.seq, ownerLineageId });
      }
    }
  };
  const prepare = (row: TranscriptEventInsertRow): PreparedTranscriptPayload => {
    const prepared = row.preparedPayload;
    return prepared?.eventJson === row.eventJson &&
      prepared.storageEncoding === readTranscriptStorageEncoding(database) &&
      (!isPostgresSqlConnection(database) || prepared.payload.event_zstd === null)
      ? prepared
      : prepareTranscriptPayloadForReuse(database, row.eventJson, row.parsedEvent);
  };
  const prepareRow = (row: TranscriptEventInsertRow) => ({
    session_id: sessionId,
    seq: row.seq,
    ...prepare(row).payload,
    created_at: row.createdAt,
  });
  type StoredRow = ReturnType<typeof prepareRow>;
  type BatchRows = {
    events: readonly StoredRow[];
    identities: readonly TranscriptIdentityInsertRow[];
  };
  type IdentitySourceRow = {
    seq: number;
    event_id: string;
    event_type: string | null;
    parent_id: string | null;
    message_idempotency_key: string | null;
    created_at: number;
  };
  const createBatchInsert = (count: number, identityCount = 0) =>
    prepareSqliteQuerySync<BatchRows>(database, (parameter) => {
      const events = kysely.insertInto("transcript_events").values(
        Array.from({ length: count }, (_, index) => ({
          session_id: sessionId,
          seq: parameter((chunk) => chunk.events[index]!.seq),
          event_json: parameter((chunk) => chunk.events[index]!.event_json),
          event_zstd: parameter((chunk) => chunk.events[index]!.event_zstd),
          event_utf8_bytes: parameter((chunk) => chunk.events[index]!.event_utf8_bytes),
          navigation_json: parameter((chunk) => chunk.events[index]!.navigation_json),
          navigation_type: parameter((chunk) => chunk.events[index]!.navigation_type),
          navigation_custom_type: parameter((chunk) => chunk.events[index]!.navigation_custom_type),
          navigation_display: parameter((chunk) => chunk.events[index]!.navigation_display),
          message_role: parameter((chunk) => chunk.events[index]!.message_role),
          navigation_last_type: parameter((chunk) => chunk.events[index]!.navigation_last_type),
          navigation_last_custom_type: parameter(
            (chunk) => chunk.events[index]!.navigation_last_custom_type,
          ),
          navigation_valid: parameter((chunk) => chunk.events[index]!.navigation_valid),
          created_at: parameter((chunk) => chunk.events[index]!.created_at),
        })),
      );
      if (identityCount === 0) {
        return events;
      }
      const identities =
        /* kysely-allow-raw: Bound PG VALUES rows carry the existing identity insert columns. */
        sql<IdentitySourceRow>`(values ${sql.join(
          Array.from(
            { length: identityCount },
            (_, index) =>
              sql`(${parameter((chunk) => chunk.identities[index]!.seq)}::bigint, ${parameter((chunk) => chunk.identities[index]!.eventId)}::text, ${parameter((chunk) => chunk.identities[index]!.eventType)}::text, ${parameter((chunk) => chunk.identities[index]!.parentId)}::text, ${parameter((chunk) => chunk.identities[index]!.messageIdempotencyKey)}::text, ${parameter((chunk) => chunk.identities[index]!.createdAt)}::bigint)`,
          ),
        )})`;
      return kysely
        .with(
          "identity_rows(seq, event_id, event_type, parent_id, message_idempotency_key, created_at)",
          () => identities,
        )
        .with("inserted_events", () => events.returning("seq"))
        .insertInto("transcript_event_identities")
        .columns([
          "session_id",
          "event_id",
          "seq",
          "event_type",
          "parent_id",
          "message_idempotency_key",
          "created_at",
        ])
        .expression((db) =>
          db
            .selectFrom("identity_rows")
            .innerJoin("inserted_events", "inserted_events.seq", "identity_rows.seq")
            .select((eb) => [
              eb.val(sessionId).as("session_id"),
              "identity_rows.event_id",
              "inserted_events.seq",
              "identity_rows.event_type",
              "identity_rows.parent_id",
              "identity_rows.message_idempotency_key",
              "identity_rows.created_at",
            ]),
        )
        .onConflict((conflict) => conflict.columns(["session_id", "event_id"]).doNothing());
    });
  const batchInserts = new Map<number, ReturnType<typeof createBatchInsert>>();
  const batch = (rows: readonly TranscriptEventInsertRow[]) => {
    for (let offset = 0; offset < rows.length; offset += TRANSCRIPT_INSERT_BATCH_SIZE) {
      const events = rows.slice(offset, offset + TRANSCRIPT_INSERT_BATCH_SIZE);
      const prepared = events.map(prepareRow);
      let insert = batchInserts.get(prepared.length);
      if (!insert) {
        insert = createBatchInsert(prepared.length);
        batchInserts.set(prepared.length, insert);
      }
      insert({ events: prepared, identities: [] });
      insertOwnerLineage(events);
    }
  };
  const identityBatchInserts = new Map<string, ReturnType<typeof createBatchInsert>>();
  const batchWithIdentities = isPostgresSqlConnection(database)
    ? (
        rows: readonly TranscriptEventInsertRow[],
        identities: readonly TranscriptIdentityInsertRow[],
      ) => {
        const bySeq = new Map(identities.map((identity) => [identity.seq, identity]));
        for (let offset = 0; offset < rows.length; offset += TRANSCRIPT_INSERT_BATCH_SIZE) {
          const events = rows.slice(offset, offset + TRANSCRIPT_INSERT_BATCH_SIZE);
          const selected = events.flatMap((event) => {
            const identity = bySeq.get(event.seq);
            return identity ? [identity] : [];
          });
          const key = `${events.length}:${selected.length}`;
          let insert = identityBatchInserts.get(key);
          if (!insert) {
            insert = createBatchInsert(events.length, selected.length);
            identityBatchInserts.set(key, insert);
          }
          insert({ events: events.map(prepareRow), identities: selected });
          insertOwnerLineage(events);
        }
      }
    : undefined;
  type Identity = Omit<TranscriptIdentityInsertRow, "seq" | "createdAt">;
  type SingleRow = StoredRow & { eventId?: string; identity?: Identity };
  const createSingleInsert = (checkEventId: boolean, includeIdentity: boolean) =>
    prepareSqliteQueryTakeFirstSync<SingleRow, { seq: number }>(database, (parameter) => {
      const event = kysely
        .insertInto("transcript_events")
        .columns(TRANSCRIPT_PAYLOAD_COLUMNS)
        .expression(
          kysely
            .selectNoFrom(
              TRANSCRIPT_PAYLOAD_COLUMNS.map((column) =>
                parameter((row) => row[column]).as(column),
              ),
            )
            .$if(checkEventId, (query) =>
              query.where((eb) =>
                eb.not(
                  eb.exists(
                    eb
                      .selectFrom("transcript_event_identities")
                      .select("event_id")
                      .where("session_id", "=", sessionId)
                      .where(
                        "event_id",
                        "=",
                        parameter((row) => row.eventId!),
                      ),
                  ),
                ),
              ),
            ),
        );
      if (!includeIdentity) {
        return event.returning("seq");
      }
      return kysely
        .with("inserted_event", () => event.returning(["session_id", "seq"]))
        .with("inserted_identity", (db) =>
          db
            .insertInto("transcript_event_identities")
            .columns([
              "session_id",
              "event_id",
              "seq",
              "event_type",
              "parent_id",
              "message_idempotency_key",
              "created_at",
            ])
            .expression(
              db
                .selectFrom("inserted_event")
                .select([
                  "session_id",
                  parameter((row) => row.identity!.eventId).as("event_id"),
                  "seq",
                  parameter((row) => row.identity!.eventType).as("event_type"),
                  parameter((row) => row.identity!.parentId).as("parent_id"),
                  parameter((row) => row.identity!.messageIdempotencyKey).as(
                    "message_idempotency_key",
                  ),
                  parameter((row) => row.created_at).as("created_at"),
                ]),
            )
            .onConflict((conflict) => conflict.columns(["session_id", "event_id"]).doNothing())
            .returning("seq"),
        )
        .selectFrom("inserted_event")
        .select("seq");
    });
  let insertIdentity: ReturnType<typeof createSingleInsert> | undefined;
  const fusedInserts = new Map<boolean, ReturnType<typeof createSingleInsert>>();
  const withIdentity = isPostgresSqlConnection(database)
    ? (row: TranscriptEventInsertRow, identity: Identity): boolean => {
        const checkEventId = row.eventId !== undefined;
        let insert = fusedInserts.get(checkEventId);
        if (!insert) {
          insert = createSingleInsert(checkEventId, true);
          fusedInserts.set(checkEventId, insert);
        }
        const inserted =
          insert({ ...prepareRow(row), eventId: row.eventId, identity }) !== undefined;
        if (inserted) {
          insertOwnerLineage([row]);
        }
        return inserted;
      }
    : undefined;
  return Object.assign(
    (row: TranscriptEventInsertRow): boolean => {
      if (row.eventId === undefined) {
        batch([row]);
        return true;
      }
      insertIdentity ??= createSingleInsert(true, false);
      const inserted = insertIdentity({ ...prepareRow(row), eventId: row.eventId }) !== undefined;
      if (inserted) {
        insertOwnerLineage([row]);
      }
      return inserted;
    },
    { batch, withIdentity, batchWithIdentities, prepare },
  );
}

export function createTranscriptPayloadUpdater(database: EngineConnection, sessionId: string) {
  const update = prepareSqliteQuerySync<TranscriptPayloadRecord & { seq: number }>(
    database,
    (parameter) =>
      getNodeSqliteKysely<Pick<DB, "transcript_events">>(database)
        .updateTable("transcript_events")
        .set({
          event_json: parameter((row) => row.event_json),
          event_zstd: parameter((row) => row.event_zstd),
          event_utf8_bytes: parameter((row) => row.event_utf8_bytes),
          navigation_json: parameter((row) => row.navigation_json),
          navigation_type: parameter((row) => row.navigation_type),
          navigation_custom_type: parameter((row) => row.navigation_custom_type),
          navigation_display: parameter((row) => row.navigation_display),
          message_role: parameter((row) => row.message_role),
          navigation_last_type: parameter((row) => row.navigation_last_type),
          navigation_last_custom_type: parameter((row) => row.navigation_last_custom_type),
          navigation_valid: parameter((row) => row.navigation_valid),
        })
        .where("session_id", "=", sessionId)
        .where(
          "seq",
          "=",
          parameter((row) => row.seq),
        ),
  );
  return (row: TranscriptPayloadRecord & { seq: number }) => {
    const result = update(row);
    clearSessionTranscriptActiveFacts(database, sessionId, row.seq);
    return result;
  };
}

export function readTranscriptStorageEncoding(database: EngineConnection): string {
  if (isPostgresSqlConnection(database)) {
    return "UTF-8";
  }
  const facts = getAdmittedSqliteSchemaFacts(database);
  if (!facts) {
    throw new Error("Transcript payload preparation requires admitted SQLite schema facts");
  }
  return facts.textEncoding;
}

export function transcriptSerializedBytes(database: EngineConnection, eventJson: string): number {
  const encoding = readTranscriptStorageEncoding(database) === "UTF-8" ? "utf8" : "utf16le";
  return Buffer.byteLength(eventJson, encoding) + 1;
}

export function prepareTranscriptPayloadForReuse(
  database: EngineConnection,
  eventJson: string,
  parsedEvent?: unknown,
  navigationJson?: string,
): PreparedTranscriptPayload {
  const storageEncoding = readTranscriptStorageEncoding(database);
  return {
    eventJson,
    storageEncoding,
    payload: prepareTranscriptPayload(
      database,
      eventJson,
      parsedEvent,
      storageEncoding,
      navigationJson,
    ),
  };
}

const identityPayload = (eventJson: string, utf8Bytes: number | null) => ({
  ...deriveTranscriptPredicateFields(eventJson),
  event_json: eventJson,
  event_zstd: null,
  event_utf8_bytes: utf8Bytes,
  navigation_json: null,
});

export function prepareTranscriptPayload(
  database: EngineConnection,
  eventJson: string,
  parsedEvent?: unknown,
  storageEncoding = readTranscriptStorageEncoding(database),
  navigationJson?: string,
): TranscriptPayloadRecord {
  const rawBytes = Buffer.byteLength(eventJson, "utf8");
  const utf8 = storageEncoding === "UTF-8";
  const identity = identityPayload(eventJson, utf8 ? rawBytes : null);
  if (isPostgresSqlConnection(database)) {
    return identity;
  }
  if (
    !utf8 ||
    rawBytes > MAX_COMPRESSED_EVENT_BYTES ||
    eventJson.includes("\\u") ||
    eventJson.includes("\0")
  ) {
    return identity;
  }
  const codec = resolveZstdCodec();
  if (rawBytes < MIN_COMPRESS_BYTES || !eventJson.isWellFormed()) {
    return identity;
  }
  const bytes = Buffer.from(eventJson, "utf8");
  const compressed = codec.compress(bytes, 1, true);
  const maximumStoredBytes = rawBytes - Math.max(64, Math.ceil(rawBytes / 10));
  if (compressed.byteLength > maximumStoredBytes) {
    return identity;
  }
  if (navigationJson !== undefined) {
    return compressed.byteLength + Buffer.byteLength(navigationJson, "utf8") <= maximumStoredBytes
      ? { ...identity, event_json: null, event_zstd: compressed, navigation_json: navigationJson }
      : identity;
  }
  let reportJson: string;
  try {
    const raw: unknown = parsedEvent === undefined ? JSON.parse(eventJson) : parsedEvent;
    if (findSessionTranscriptHeader([raw])) {
      return identity;
    }
    const report = projectSessionTranscriptReportFacts(raw);
    reportJson = JSON.stringify(report);
    const minimum =
      TRANSCRIPT_PAYLOAD_MIN_NAVIGATION_BYTES[
        report.kind === "canonical" ? (report.entry.parentId !== undefined ? 2 : 1) : 0
      ];
    if (
      compressed.byteLength + Buffer.byteLength(reportJson, "utf8") + minimum >
      maximumStoredBytes
    ) {
      return identity;
    }
  } catch {
    return identity;
  }
  const navigation = readTranscriptPayloadNavigation(database, eventJson, reportJson);
  if (
    navigation === null ||
    compressed.byteLength + Buffer.byteLength(navigation, "utf8") > maximumStoredBytes
  ) {
    return identity;
  }
  return { ...identity, event_json: null, event_zstd: compressed, navigation_json: navigation };
}

export function prepareColdTranscriptPayload(
  database: EngineConnection,
  eventJson: string,
): TranscriptPayloadRecord {
  const rawBytes = Buffer.byteLength(eventJson, "utf8");
  const utf8 = readTranscriptStorageEncoding(database) === "UTF-8";
  const payload = identityPayload(eventJson, utf8 ? rawBytes : null);
  if (
    !utf8 ||
    rawBytes > MAX_COMPRESSED_EVENT_BYTES ||
    eventJson.includes("\\u") ||
    eventJson.includes("\0") ||
    !eventJson.isWellFormed()
  ) {
    return payload;
  }
  let reportJson: string;
  try {
    const event: unknown = JSON.parse(eventJson);
    if (findSessionTranscriptHeader([event])) {
      return payload;
    }
    reportJson = JSON.stringify(projectSessionTranscriptReportFacts(event));
  } catch {
    return payload;
  }
  const navigation = readTranscriptPayloadNavigation(database, eventJson, reportJson);
  return navigation ? { ...payload, event_json: null, navigation_json: navigation } : payload;
}

export function transcriptEventNavigationSql(
  database: EngineConnection,
  alias: TranscriptPayloadAlias = "transcript_events",
): RawBuilder<string> {
  const identity =
    /* kysely-allow-raw: closed transcript aliases select the native identity fallback. */ sql.ref<string>(
      `${alias}.event_json`,
    );
  return storedProjectionSql(database, "navigation", identity, alias);
}

export function transcriptPredicateSql<K extends keyof TranscriptPredicateFields>(
  database: EngineConnection,
  field: K,
  alias: TranscriptPayloadAlias = "transcript_events",
): RawBuilder<TranscriptPredicateFields[K]> {
  const stored =
    /* kysely-allow-raw: closed payload aliases and predicate keys name persisted owner facts. */
    sql.ref<TranscriptPredicateFields[K]>(`${alias}.${field}`);
  if (isPostgresSqlConnection(database)) {
    return stored;
  }
  const type =
    /* kysely-allow-raw: the closed payload alias selects the classification marker. */
    sql.ref(`${alias}.navigation_type`);
  const valid =
    /* kysely-allow-raw: the closed payload alias selects recorded validity. */
    sql.ref(`${alias}.navigation_valid`);
  const identity =
    /* kysely-allow-raw: the closed payload alias selects the canonical raw identity. */
    sql.ref(`${alias}.event_json`);
  const metadata =
    /* kysely-allow-raw: closed payload aliases select the duplicate-preserving navigation envelope. */
    sql.ref(`${alias}.navigation_json`);
  const source = sql`coalesce(${identity}, ${jsonPathValue(database, metadata, sql.lit("$.navigation"), "json")})`;
  const sourceValid = jsonValid(database, source);
  const event = sql`CASE WHEN ${sourceValid} THEN ${source} ELSE '{}' END`;
  let derived: RawBuilder<unknown>;
  if (field === "navigation_valid") {
    derived = sql`coalesce(${sourceValid}, 0)`;
  } else if (field === "navigation_display") {
    derived =
      /* kysely-allow-raw: SQLite-only legacy classification preserves JSON true versus numeric one. */
      sql`CASE WHEN json_type(${event}, '$.display') = 'true' THEN 1 ELSE 0 END`;
  } else {
    const isCustom = field === "navigation_custom_type" || field === "navigation_last_custom_type";
    const path = field === "message_role" ? "$.message.role" : isCustom ? "$.customType" : "$.type";
    const value =
      field === "navigation_last_type" || field === "navigation_last_custom_type"
        ? /* kysely-allow-raw: SQLite-only legacy navigation uses the final duplicate root member. */
          sql`(SELECT value FROM json_each(${event}) WHERE key = ${sql.lit(isCustom ? "customType" : "type")} ORDER BY id DESC LIMIT 1)`
        : jsonPathValue(database, event, sql.lit(path));
    const accepted =
      field === "message_role"
        ? ["user", "assistant", "toolResult", "system"]
        : isCustom
          ? ["openclaw.runtime-context", "openclaw.cache-ttl"]
          : ["session", "message", "reset", "compaction", "custom_message", "custom"];
    derived = sql`CASE WHEN ${value} IN (${sql.join(accepted.map((candidate) => sql.lit(candidate)))}) THEN ${value} END`;
  }
  return /* kysely-allow-raw: closed predicate keys select matching stored and derived owner facts. */ sql<
    TranscriptPredicateFields[K]
  >`CASE WHEN ${type} IS NOT NULL OR ${valid} = 0
    THEN ${stored} ELSE ${derived} END`;
}

export function transcriptEventRunIdSql(
  database: EngineConnection,
  alias: TranscriptPayloadAlias = "transcript_events",
): RawBuilder<string | null> {
  const navigation = transcriptEventNavigationSql(database, alias);
  return /* kysely-allow-raw: CASE fences native decoding of escapes JSONB rejects. */ sql<
    string | null
  >`CASE WHEN ${jsonNativeFieldsValid(database, navigation)}
    THEN ${jsonPathValue(database, navigation, sql.lit("$.message.__openclaw.runId"))} END`;
}

function storedProjectionSql(
  database: EngineConnection,
  field: "navigation" | "reset" | "model",
  fallback: Expression<string>,
  alias: TranscriptPayloadAlias,
): RawBuilder<string> {
  const metadata =
    /* kysely-allow-raw: closed transcript aliases select the native navigation envelope. */ sql.ref(
      `${alias}.navigation_json`,
    );
  return /* kysely-allow-raw: exceptional identity rows retain native projection; other rows use the recorded owner projection. */ sql<string>`CASE WHEN ${metadata} IS NULL THEN ${fallback}
    ELSE ${jsonPathValue(database, metadata, sql.val(`$.${field}`), "json")} END`;
}

export function transcriptEventResetNavigationSql(
  database: EngineConnection,
  alias: TranscriptPayloadAlias = "transcript_events",
): RawBuilder<string> {
  const identity =
    /* kysely-allow-raw: closed transcript aliases select the native identity fallback. */ sql.ref<string>(
      `${alias}.event_json`,
    );
  return storedProjectionSql(
    database,
    "reset",
    projectResetBoundaryNavigationSql(database, identity),
    alias,
  );
}

export function transcriptEventModelNavigationSql(
  database: EngineConnection,
  alias: TranscriptPayloadAlias = "transcript_events",
  entryType?: Expression<unknown>,
): RawBuilder<string> {
  const identity =
    /* kysely-allow-raw: closed transcript aliases select the native identity fallback. */ sql.ref<string>(
      `${alias}.event_json`,
    );
  return storedProjectionSql(
    database,
    "model",
    projectModelContextNavigationSql(database, identity, entryType),
    alias,
  );
}

export function transcriptEventDependencyNavigationSql(
  database: EngineConnection,
  contextEligible: Expression<number | null>,
  alias: TranscriptPayloadAlias = "event",
): RawBuilder<string> {
  const type = transcriptPredicateSql(database, "navigation_type", alias);
  const role = transcriptPredicateSql(database, "message_role", alias);
  return /* kysely-allow-raw: classifications fence the native model projection for both stored facts and legacy reads. */ sql<string>`CASE
    WHEN ${type} IN ('custom', 'reset') OR ${type} IS NULL
      OR (${type} = 'message' AND ${contextEligible} = 0 AND ${role} = 'assistant')
    THEN ${transcriptEventModelNavigationSql(database, alias)}
    ELSE '{}' END`;
}

export function transcriptEventModelBytesSql(database: EngineConnection): RawBuilder<number> {
  const metadata =
    /* kysely-allow-raw: closed transcript aliases select native projection accounting. */ sql.ref(
      "transcript_events.navigation_json",
    );
  const identity =
    /* kysely-allow-raw: closed transcript aliases select the native identity fallback. */ sql.ref<string>(
      "transcript_events.event_json",
    );
  return /* kysely-allow-raw: native fallback preserves UTF-16 byte units; metadata excludes the JSONL separator. */ sql<number>`CASE WHEN ${metadata} IS NULL
    THEN octet_length(${projectModelContextEventSql(database, identity, sql.lit(0))})
    ELSE ${jsonPathValue(database, metadata, sql.lit("$.modelBytes"), "number")} END`;
}

export function transcriptEventRetainedModelBytesSql(
  database: DatabaseSync,
): RawBuilder<number | null> {
  const event =
    /* kysely-allow-raw: fixed raw transcript column for the SQLite projection. */ sql.ref<string>(
      "transcript_events.event_json",
    );
  const metadata = /* kysely-allow-raw: fixed materialized transcript envelope. */ sql.ref(
    "transcript_events.navigation_json",
  );
  const replayType = jsonType(database, event, sql.lit("$.message.providerReplay"));
  return /* kysely-allow-raw: stored counts and raw replay checks stay inside their SQLite CASE branches. */ sql<
    number | null
  >`CASE
    WHEN ${metadata} IS NOT NULL
      THEN ${jsonPathValue(database, metadata, sql.lit("$.modelWithoutCheckpointBytes"), "number")}
    WHEN CASE WHEN ${jsonValid(database, event)} THEN ${replayType} IS NOT NULL ELSE 1 END
      THEN octet_length(${projectModelContextEventSql(database, event, sql.lit(1))}) END`;
}

export function transcriptEventWithoutCustomDataBytesSql(
  database: EngineConnection,
  alias: TranscriptPayloadAlias = "transcript_events",
): RawBuilder<number> {
  const metadata =
    /* kysely-allow-raw: closed transcript aliases select native projection accounting. */ sql.ref(
      `${alias}.navigation_json`,
    );
  const identity =
    /* kysely-allow-raw: closed transcript aliases select the native identity fallback. */ sql.ref(
      `${alias}.event_json`,
    );
  return /* kysely-allow-raw: preserve the native json_remove cost used by retained-custom suffix projection. */ sql<number>`CASE WHEN ${metadata} IS NULL
    THEN octet_length(${jsonRemovePaths(database, identity, [sql.lit("$.data")])})
    ELSE ${jsonPathValue(database, metadata, sql.lit("$.withoutCustomDataBytes"), "number")} END`;
}

export function transcriptEventUtf8BytesSql(
  alias: TranscriptPayloadAlias = "transcript_events",
): RawBuilder<number | null> {
  return /* kysely-allow-raw: closed transcript aliases select known UTF-8 bytes without loading payloads. */ sql.ref<
    number | null
  >(`${alias}.event_utf8_bytes`);
}

export function isHistoricalTranscriptActiveFactsSchema(database: EngineConnection): boolean {
  if (isPostgresSqlConnection(database)) {
    const schema = getPostgresPhysicalFacts(database);
    return (
      schema !== undefined &&
      schema.version < AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION &&
      !schema.catalog.some((fact) => fact.table === "session_transcript_active_event_facts")
    );
  }
  const schema = getAdmittedSqliteSchemaFacts(database);
  return (
    schema !== undefined &&
    schema.userVersion < AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION &&
    !schema.tables.has("session_transcript_active_event_facts")
  );
}

export function clearSessionTranscriptActiveFacts(
  database: EngineConnection,
  sessionId: string,
  seq?: number,
): void {
  if (isHistoricalTranscriptActiveFactsSchema(database)) {
    return;
  }
  executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<DB>(database)
      .deleteFrom("session_transcript_active_event_facts")
      .where("session_id", "=", sessionId)
      .$if(seq !== undefined, (query) => query.where("seq", "=", seq!)),
  );
}
