import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parse as parseSemver } from "semver";
import { isValidSchemaMinReader } from "../infra/database-engine/schema-floor.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { invalidateSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { readSqliteUserVersion, writeSqliteUserVersion } from "../infra/sqlite-user-version.js";
import { ABANDONED_UPDATE_RUN_MS } from "../infra/update-run-timeouts.js";
import {
  STATE_DEFAULT_READER_FLOOR,
  STATE_SQLITE_LAYOUT_VERSION,
} from "./openclaw-schema-versions.js";
import { publishStateSchemaVersionAdmission } from "./openclaw-state-db-admission.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";
import { ensureColumn, tableExists, tableHasColumn } from "./openclaw-state-db-schema-helpers.js";
import {
  CONTENT_VERSION_KEY,
  readStateSchemaContentVersion,
  readStateSchemaContentVersionRow,
  parseStateSchemaContentVersion,
} from "./openclaw-state-db-schema-version.js";
import type { DB } from "./openclaw-state-db.generated.js";

const TERMINAL_GRACE_MS = 5 * 60_000;

/** Read the physical marker in this transaction; a cached admission can predate a fence. */
function physicalStateSchemaVersion(db: DatabaseSync): { version: number; minReader: number } {
  const row = tableExists(db, "config_machine_state")
    ? readStateSchemaContentVersionRow(db)
    : undefined;
  const version = Math.max(
    readSqliteUserVersion(db),
    parseStateSchemaContentVersion(row?.value_json),
  );
  const storedFloor = row?.min_reader ?? version;
  const floor = typeof storedFloor === "bigint" ? Number(storedFloor) : storedFloor;
  if (typeof floor !== "number" || !isValidSchemaMinReader(version, floor)) {
    throw new Error("invalid shared state reader floor");
  }
  return { version, minReader: floor };
}
type PublicationDatabase = Pick<DB, "update_runs"> & {
  config_machine_state: DB["config_machine_state"] & { min_reader?: number | null };
};

export type StateSchemaPublicationBlocker = {
  runId: string;
  updaterVersion: string;
  publishAfterMs: number | null;
};

/** Only the 2026.9.2 release line reopens the ledger without the transaction fence. */
export function isUnfencedUpdateDriver(version: unknown): boolean {
  const parsed = typeof version === "string" ? parseSemver(version) : null;
  return parsed !== null && `${parsed.major}.${parsed.minor}.${parsed.patch}` === "2026.9.2";
}

/** Every unfenced driver must clear its own deadline; a newer run cannot hide an older one. */
export function readStateSchemaPublicationBlocker(
  db: DatabaseSync,
  nowMs = Date.now(),
): StateSchemaPublicationBlocker | undefined {
  if (!tableExists(db, "update_runs")) {
    return undefined;
  }
  const rows = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<PublicationDatabase>(db)
      .selectFrom("update_runs")
      .select(["run_id", "before_json", "status", "updated_at_ms", "finished_at_ms"])
      .where((eb) =>
        eb.or([
          eb.and([
            eb("status", "=", "running"),
            eb("updated_at_ms", ">=", nowMs - ABANDONED_UPDATE_RUN_MS),
          ]),
          eb.and([
            eb("status", "!=", "running"),
            eb.or([
              eb("finished_at_ms", ">", nowMs - TERMINAL_GRACE_MS),
              eb("finished_at_ms", "is", null),
            ]),
          ]),
        ]),
      )
      .orderBy("run_id"),
  ).rows;
  let blocker: StateSchemaPublicationBlocker | undefined;
  for (const row of rows) {
    const before: unknown = JSON.parse(row.before_json);
    if (
      !isRecord(before) ||
      typeof before.version !== "string" ||
      !isUnfencedUpdateDriver(before.version)
    ) {
      continue;
    }
    const deadline =
      row.status === "running"
        ? row.updated_at_ms + ABANDONED_UPDATE_RUN_MS + 1
        : row.finished_at_ms === null
          ? null
          : row.finished_at_ms + TERMINAL_GRACE_MS;
    if (
      !blocker ||
      deadline === null ||
      (blocker.publishAfterMs !== null && deadline > blocker.publishAfterMs)
    ) {
      blocker = { runId: row.run_id, updaterVersion: before.version, publishAfterMs: deadline };
    }
  }
  return blocker;
}

/** Publish header, content and reader floor in the schema owner's transaction. */
export function resolveStateSchemaVersionToPublish(
  db: DatabaseSync,
  minReader = STATE_DEFAULT_READER_FLOOR,
): number {
  const physical = physicalStateSchemaVersion(db);
  const effectiveMinReader = Math.max(minReader, physical.minReader);
  const targetVersion = Math.max(STATE_SQLITE_LAYOUT_VERSION, physical.version, effectiveMinReader);
  const published = readSqliteUserVersion(db);
  const physicalContent = tableExists(db, "config_machine_state")
    ? parseStateSchemaContentVersion(readStateSchemaContentVersionRow(db)?.value_json)
    : 0;
  if (Math.max(published, physicalContent) > OPENCLAW_STATE_SCHEMA_VERSION) {
    return published;
  }
  const deferred = published < targetVersion && readStateSchemaPublicationBlocker(db) !== undefined;
  if (deferred && !tableExists(db, "config_machine_state")) {
    throw new Error(
      "Shared state schema publication cannot be deferred without config_machine_state.",
    );
  }
  if (deferred || effectiveMinReader < targetVersion || physicalContent === 0) {
    writeStateSchemaContentVersion(db, effectiveMinReader);
  } else {
    advanceStateSchemaContentVersion(db, {
      toVersion: targetVersion,
      minReader: effectiveMinReader,
    });
  }
  const version = deferred ? published : targetVersion;
  if (version !== published) {
    writeSqliteUserVersion(db, version);
  } else if (deferred) {
    invalidateSqliteSchemaFacts(db);
  }
  publishStateSchemaVersionAdmission(db, {
    userVersion: version,
    contentVersion: targetVersion,
    ...(effectiveMinReader < targetVersion ? { minReader: effectiveMinReader } : {}),
  });
  return version;
}

function stateReaderFloor(
  db: EngineConnection,
  version: number,
  minReader: number,
): { min_reader?: number | null } {
  if (isPostgresSqlConnection(db)) {
    return {};
  }
  const explicit = minReader < version;
  if (explicit) {
    ensureColumn(db, "config_machine_state", "min_reader INTEGER");
  }
  return explicit || tableHasColumn(db, "config_machine_state", "min_reader")
    ? { min_reader: explicit ? minReader : null }
    : {};
}

export function raiseStateSchemaMinReader(db: DatabaseSync, minReader: number): void {
  const physical = physicalStateSchemaVersion(db);
  const targetVersion = Math.max(physical.version, OPENCLAW_STATE_SCHEMA_VERSION);
  if (!isValidSchemaMinReader(targetVersion, minReader)) {
    throw new Error("invalid shared state reader floor");
  }
  if (physical.minReader >= minReader) {
    return;
  }
  if (physical.version < minReader) {
    const priorPublished = readSqliteUserVersion(db);
    const version = resolveStateSchemaVersionToPublish(db, minReader);
    if (version < minReader) {
      throw new Error("Shared state reader floor publication is deferred.");
    }
    const metadata = executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<Pick<DB, "schema_meta">>(db)
        .updateTable("schema_meta")
        .set({ schema_version: version })
        .where("meta_key", "=", "primary")
        .where("role", "=", "global")
        .where("schema_version", "=", priorPublished),
    );
    if (
      metadata.numAffectedRows !== 1n ||
      parseStateSchemaContentVersion(readStateSchemaContentVersionRow(db)?.value_json) !==
        version ||
      physicalStateSchemaVersion(db).minReader < minReader
    ) {
      throw new Error("Failed to establish shared state owner reader floor.");
    }
    return;
  }
  const result = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<PublicationDatabase>(db)
      .updateTable("config_machine_state")
      .set(stateReaderFloor(db, physical.version, minReader))
      .where("state_key", "=", CONTENT_VERSION_KEY),
  );
  if (result.numAffectedRows !== 1n || physicalStateSchemaVersion(db).minReader < minReader) {
    throw new Error("Failed to establish shared state reader floor.");
  }
}

/** Persist the content marker inside the schema owner's transaction. */
export function writeStateSchemaContentVersion(
  db: EngineConnection,
  minReader = STATE_DEFAULT_READER_FLOOR,
): void {
  if (
    !isPostgresSqlConnection(db) &&
    Math.max(
      readSqliteUserVersion(db),
      tableExists(db, "config_machine_state")
        ? parseStateSchemaContentVersion(readStateSchemaContentVersionRow(db)?.value_json)
        : 0,
    ) > OPENCLAW_STATE_SCHEMA_VERSION
  ) {
    return;
  }
  const effectiveMinReader = isPostgresSqlConnection(db)
    ? minReader
    : Math.max(minReader, physicalStateSchemaVersion(db).minReader);
  const targetVersion = isPostgresSqlConnection(db)
    ? OPENCLAW_STATE_SCHEMA_VERSION
    : Math.max(
        STATE_SQLITE_LAYOUT_VERSION,
        physicalStateSchemaVersion(db).version,
        effectiveMinReader,
      );
  const floor = stateReaderFloor(db, targetVersion, effectiveMinReader);
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<PublicationDatabase>(db)
      .insertInto("config_machine_state")
      .values({
        state_key: CONTENT_VERSION_KEY,
        value_json: String(targetVersion),
        ...floor,
        updated_at_ms: Date.now(),
      })
      .onConflict((conflict) =>
        conflict
          .column("state_key")
          .doUpdateSet({
            value_json: String(targetVersion),
            ...floor,
            updated_at_ms: Date.now(),
          })
          .where((eb) =>
            eb.or([
              eb("config_machine_state.value_json", "!=", String(targetVersion)),
              ...(floor.min_reader === undefined
                ? []
                : floor.min_reader === null
                  ? [eb("config_machine_state.min_reader", "is not", null)]
                  : [
                      eb("config_machine_state.min_reader", "is", null),
                      eb("config_machine_state.min_reader", "!=", floor.min_reader),
                    ]),
            ]),
          ),
      ),
  );
}

/** Advance an existing migration marker without changing its original timestamp. */
export function advanceStateSchemaContentVersion(
  db: EngineConnection,
  versions: { fromVersion?: number; toVersion: number; minReader?: number },
): void {
  if (!tableExists(db, "config_machine_state")) {
    return;
  }
  if (
    !isPostgresSqlConnection(db) &&
    Math.max(
      readSqliteUserVersion(db),
      parseStateSchemaContentVersion(readStateSchemaContentVersionRow(db)?.value_json),
    ) > versions.toVersion
  ) {
    return;
  }
  const requested = versions.minReader ?? versions.toVersion;
  const minReader = isPostgresSqlConnection(db)
    ? requested
    : Math.max(requested, physicalStateSchemaVersion(db).minReader);
  const floor = stateReaderFloor(db, versions.toVersion, minReader);
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<PublicationDatabase>(db)
      .updateTable("config_machine_state")
      .set({ value_json: String(versions.toVersion), ...floor })
      .where("state_key", "=", CONTENT_VERSION_KEY)
      .$if(versions.fromVersion !== undefined, (query) =>
        query.where("value_json", "=", String(versions.fromVersion)),
      ),
  );
}

/**
 * Read-only: whether `markCurrentStateSchemaVersion` (without metadata creation) would
 * change the header, the content-version row or the owner's `schema_meta` version. Any
 * published version below the current one has work; a newer writer's store is left alone.
 */
export function hasCurrentStateSchemaVersionWork(db: DatabaseSync): boolean {
  if (
    readStateSchemaContentVersion(db) > OPENCLAW_STATE_SCHEMA_VERSION ||
    !tableExists(db, "audit_events")
  ) {
    return false;
  }
  const published = readSqliteUserVersion(db);
  const physical = physicalStateSchemaVersion(db);
  const targetVersion = Math.max(STATE_SQLITE_LAYOUT_VERSION, physical.version);
  if (published < targetVersion) {
    return true;
  }
  if (
    tableExists(db, "config_machine_state") &&
    parseStateSchemaContentVersion(readStateSchemaContentVersionRow(db)?.value_json) !==
      targetVersion
  ) {
    return true;
  }
  if (
    !tableExists(db, "schema_meta") ||
    !["meta_key", "schema_version", "updated_at"].every((column) =>
      tableHasColumn(db, "schema_meta", column),
    )
  ) {
    return false;
  }
  const metadata = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<Pick<DB, "schema_meta">>(db)
      .selectFrom("schema_meta")
      .select("schema_version")
      .where("meta_key", "=", "primary"),
  );
  return metadata !== undefined && metadata.schema_version !== published;
}
