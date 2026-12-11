import type { DatabaseSync } from "node:sqlite";
import {
  requireNativeDatabaseFile,
  getPostgresPhysicalFacts,
} from "../infra/database-engine/physical-facts.js";
import { isValidSchemaMinReader } from "../infra/database-engine/schema-floor.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import {
  getSqliteDatabaseAdmission,
  hasPendingSqliteDatabaseSchemaMutation,
  peekSqliteDatabaseAdmissionForPath,
  publishSqliteDatabaseAdmission,
  type SqliteDatabaseAdmissionKey,
} from "../infra/sqlite-database-admission.js";
import { stageSqliteTransactionState } from "../infra/sqlite-post-commit.js";
import { schemaAdmission } from "../infra/sqlite-schema-admission.js";
import {
  admitSqliteSchema,
  getAdmittedSqliteSchemaFacts,
  isSqliteSchemaAdmissionCold,
} from "../infra/sqlite-schema-facts.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import {
  OPENCLAW_STATE_SCHEMA_VERSION,
  STATE_SQLITE_LAYOUT_VERSION,
} from "./openclaw-schema-versions.js";
import {
  parseStateSchemaContentVersion,
  readStateSchemaContentVersionRow,
} from "./openclaw-state-db-schema-version.js";

function getStateSchemaFacts(database: EngineConnection) {
  return isPostgresSqlConnection(database)
    ? getPostgresPhysicalFacts(database)
    : getAdmittedSqliteSchemaFacts(database);
}

/** PostgreSQL admits the current schema; SQLite may still expose a pre-feature version. */
export function isStateSchemaVersionAtLeast(database: EngineConnection, version: number): boolean {
  return (
    isPostgresSqlConnection(database) ||
    (getAdmittedSqliteSchemaFacts(database)?.userVersion ?? 0) >= version
  );
}

export type StateSchemaVersionFacts = {
  userVersion: number;
  contentVersion: number;
  minReader?: number;
};

const versionKey: SqliteDatabaseAdmissionKey<StateSchemaVersionFacts> = {
  name: "state.schema-version",
  lifetime: "process",
  schemaDependent: true,
  read(value) {
    if (
      typeof value === "object" &&
      value !== null &&
      "userVersion" in value &&
      typeof value.userVersion === "number" &&
      "contentVersion" in value &&
      typeof value.contentVersion === "number" &&
      (!("minReader" in value) || typeof value.minReader === "number")
    ) {
      return {
        userVersion: value.userVersion,
        contentVersion: value.contentVersion,
        ...("minReader" in value && typeof value.minReader === "number"
          ? { minReader: value.minReader }
          : {}),
      };
    }
    return undefined;
  },
};

type StateSchemaAdmission<Value> = {
  value: Value;
  admissionId: string;
};

/** Row-backed metadata is valid only for its admitted schema, even if replacement DDL has the same shape. */
export function createStateSchemaAdmission<Value>(
  name: string,
  read: SqliteDatabaseAdmissionKey<Value>["read"],
  lifetime?: "process",
) {
  const key: SqliteDatabaseAdmissionKey<StateSchemaAdmission<Value>> = {
    name,
    lifetime,
    schemaDependent: true,
    read(input) {
      if (
        typeof input !== "object" ||
        input === null ||
        !("value" in input) ||
        !("admissionId" in input) ||
        typeof input.admissionId !== "string"
      ) {
        return undefined;
      }
      const value = read(input.value);
      return value === undefined ? undefined : { value, admissionId: input.admissionId };
    },
  };
  return {
    peek(pathname: string): Value | undefined {
      const admitted = peekSqliteDatabaseAdmissionForPath(pathname, key);
      const schema = peekSqliteDatabaseAdmissionForPath(pathname, schemaAdmission);
      return admitted?.admissionId === schema?.admissionId ? admitted?.value : undefined;
    },
    get(database: EngineConnection): Value | undefined {
      if (hasPendingSqliteDatabaseSchemaMutation(database)) {
        return undefined;
      }
      const admitted = getSqliteDatabaseAdmission(database, key);
      if (!admitted) {
        return undefined;
      }
      const schema = getStateSchemaFacts(database);
      return admitted.admissionId === schema?.admissionId ? admitted.value : undefined;
    },
    publish(database: EngineConnection, value: Value): void {
      if (!isPostgresSqlConnection(database) && isSqliteSchemaAdmissionCold(database)) {
        admitSqliteSchema(database);
      }
      const schema = getStateSchemaFacts(database);
      if (
        !schema ||
        (!isPostgresSqlConnection(database) &&
          getSqliteDatabaseAdmission(database, schemaAdmission)?.admissionId !== schema.admissionId)
      ) {
        return;
      }
      getStateSchemaVersionAdmission(database);
      const admitted = {
        value,
        admissionId: schema.admissionId,
      };
      publishSqliteDatabaseAdmission(database, key, admitted);
    },
  };
}

const runtimeAdmission = createStateSchemaAdmission(
  "state.runtime-schema",
  (value) =>
    typeof value === "object" &&
    value !== null &&
    "startupReady" in value &&
    typeof value.startupReady === "boolean"
      ? { startupReady: value.startupReady }
      : undefined,
  "process",
);

type ConnectionVersion = { schema: { admissionId: string }; facts: StateSchemaVersionFacts };
const connectionVersions = new WeakMap<EngineConnection, ConnectionVersion>();

function rememberConnectionVersion(database: EngineConnection, value?: ConnectionVersion): void {
  const previous = connectionVersions.get(database);
  const install = (entry: ConnectionVersion | undefined) => {
    if (entry) {
      connectionVersions.set(database, entry);
    } else {
      connectionVersions.delete(database);
    }
  };
  if (
    !stageSqliteTransactionState(database, {
      stage: () => install(value),
      commit: () => {},
      rollback: () => install(previous),
    })
  ) {
    install(value);
  }
}

function schemaVersionKey(
  admissionId: string,
): SqliteDatabaseAdmissionKey<StateSchemaVersionFacts> {
  return { name: `state.schema-version:${admissionId}`, read: versionKey.read };
}

export function getStateSchemaVersionAdmission(database: EngineConnection) {
  const schema = getStateSchemaFacts(database);
  if (!schema) {
    return undefined;
  }
  const retained = connectionVersions.get(database);
  if (retained?.schema === schema) {
    return retained.facts;
  }
  const history = getSqliteDatabaseAdmission(database, schemaVersionKey(schema.admissionId));
  const currentSchema = history ? undefined : getSqliteDatabaseAdmission(database, schemaAdmission);
  if (
    !history &&
    !isPostgresSqlConnection(database) &&
    currentSchema?.admissionId !== schema.admissionId
  ) {
    // An unknown or historical snapshot cannot borrow the current catalog's marker.
    return undefined;
  }
  const facts = history ?? getSqliteDatabaseAdmission(database, versionKey);
  if (facts) {
    rememberConnectionVersion(database, { schema, facts });
    if (!history) {
      publishSqliteDatabaseAdmission(database, schemaVersionKey(schema.admissionId), facts);
    }
  }
  return facts;
}

/** A cold snapshot may discover historical facts without replacing a newer publication. */
export function rememberStateSchemaVersionAdmission(
  database: EngineConnection,
  facts: StateSchemaVersionFacts,
): void {
  const schema = getStateSchemaFacts(database);
  if (!schema) {
    return;
  }
  rememberConnectionVersion(database, { schema, facts });
  const current = getSqliteDatabaseAdmission(database, schemaAdmission);
  if (!isPostgresSqlConnection(database) && current?.admissionId !== schema.admissionId) {
    return;
  }
  publishSqliteDatabaseAdmission(database, schemaVersionKey(schema.admissionId), facts);
  publishSqliteDatabaseAdmission(database, versionKey, facts);
}

export function publishStateSchemaVersionAdmission(
  database: EngineConnection,
  facts: StateSchemaVersionFacts,
): void {
  publishSqliteDatabaseAdmission(database, versionKey, facts);
  const schema = getStateSchemaFacts(database);
  if (schema) {
    rememberConnectionVersion(database, { schema, facts });
    publishSqliteDatabaseAdmission(database, schemaVersionKey(schema.admissionId), facts);
  } else {
    rememberConnectionVersion(database);
  }
}

/**
 * A peer process (the Gateway's update-run watcher) may publish the deferred
 * 2026.9.2 schema version after this connection admitted its floor. Adopt it
 * only when the header and metadata both read current inside this connection.
 */
export function adoptPeerPublishedStateSchemaVersion(
  database: DatabaseSync,
  metadata: { schema_version?: unknown } | undefined,
): number | undefined {
  const version = readSqliteUserVersion(database);
  if (
    version < STATE_SQLITE_LAYOUT_VERSION ||
    version > OPENCLAW_STATE_SCHEMA_VERSION ||
    metadata?.schema_version !== version
  ) {
    return undefined;
  }
  const row = readStateSchemaContentVersionRow(database);
  const contentVersion = parseStateSchemaContentVersion(row?.value_json);
  const storedFloor = row?.min_reader ?? contentVersion;
  const minReader = typeof storedFloor === "bigint" ? Number(storedFloor) : storedFloor;
  if (
    contentVersion !== version ||
    typeof minReader !== "number" ||
    !isValidSchemaMinReader(version, minReader)
  ) {
    return undefined;
  }
  publishStateSchemaVersionAdmission(database, {
    userVersion: version,
    contentVersion,
    ...(row?.min_reader == null ? {} : { minReader }),
  });
  return version;
}

/** Runtime shape and integrity are physical-file facts, independent of live write authority. */
export function getStateRuntimeSchemaAdmission(database: EngineConnection) {
  return runtimeAdmission.get(database);
}

/** Read the owner's published readiness without opening or checking the pathname again. */
export function isStateRuntimeSchemaReadyAtPath(pathname: string): boolean {
  return runtimeAdmission.peek(pathname)?.startupReady === true;
}

export function publishStateRuntimeSchemaAdmission(
  database: EngineConnection,
  startupReady: boolean,
): void {
  runtimeAdmission.publish(database, { startupReady });
}

export function readPublishedStateSchemaVersion(database: EngineConnection): number {
  const admitted = getStateSchemaVersionAdmission(database);
  if (admitted) {
    return admitted.userVersion;
  }
  if (isPostgresSqlConnection(database)) {
    requireNativeDatabaseFile("postgres", "repair");
  }
  return readSqliteUserVersion(database);
}
