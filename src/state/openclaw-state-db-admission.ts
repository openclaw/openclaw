import type { DatabaseSync } from "node:sqlite";
import {
  requireNativeDatabaseFile,
  getPostgresPhysicalFacts,
} from "../infra/database-engine/physical-facts.js";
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
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-schema-versions.js";

function getStateSchemaFacts(database: EngineConnection) {
  return isPostgresSqlConnection(database)
    ? getPostgresPhysicalFacts(database)
    : getAdmittedSqliteSchemaFacts(database);
}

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

const MAX_RETAINED_SCHEMA_VERSIONS = 128;
const schemaVersionHistoryKey: SqliteDatabaseAdmissionKey<
  ReadonlyMap<string, StateSchemaVersionFacts>
> = {
  name: "state.schema-version-history",
  mapCapacity: MAX_RETAINED_SCHEMA_VERSIONS,
  read(value) {
    if (!(value instanceof Map)) {
      return undefined;
    }
    // SAFETY: Only publishStateSchemaVersionHistory writes this private fact key.
    return value as ReadonlyMap<string, StateSchemaVersionFacts>;
  },
};

function publishStateSchemaVersionHistory(
  database: EngineConnection,
  admissionId: string,
  facts: StateSchemaVersionFacts,
): void {
  publishSqliteDatabaseAdmission(
    database,
    schemaVersionHistoryKey,
    new Map([[admissionId, facts]]),
  );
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
  const history = getSqliteDatabaseAdmission(database, schemaVersionHistoryKey)?.get(
    schema.admissionId,
  );
  const currentSchema = history ? undefined : getSqliteDatabaseAdmission(database, schemaAdmission);
  if (
    !history &&
    !isPostgresSqlConnection(database) &&
    currentSchema?.admissionId !== schema.admissionId
  ) {
    return undefined;
  }
  const facts = history ?? getSqliteDatabaseAdmission(database, versionKey);
  if (facts) {
    rememberConnectionVersion(database, { schema, facts });
    if (!history) {
      publishStateSchemaVersionHistory(database, schema.admissionId, facts);
    }
  }
  return facts;
}

export function rememberStateSchemaVersionAdmission(
  database: EngineConnection,
  facts: StateSchemaVersionFacts,
): void {
  const schema = getStateSchemaFacts(database);
  if (!schema || ("userVersion" in schema && schema.userVersion !== facts.userVersion)) {
    return;
  }
  rememberConnectionVersion(database, { schema, facts });
  const current = getSqliteDatabaseAdmission(database, schemaAdmission);
  if (!isPostgresSqlConnection(database) && current?.admissionId !== schema.admissionId) {
    return;
  }
  publishStateSchemaVersionHistory(database, schema.admissionId, facts);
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
    publishStateSchemaVersionHistory(database, schema.admissionId, facts);
  } else {
    rememberConnectionVersion(database);
  }
}

export function adoptPeerPublishedStateSchemaVersion(
  database: DatabaseSync,
  metadata: { schema_version?: unknown } | undefined,
): boolean {
  if (
    metadata?.schema_version !== OPENCLAW_STATE_SCHEMA_VERSION ||
    readSqliteUserVersion(database) !== OPENCLAW_STATE_SCHEMA_VERSION
  ) {
    return false;
  }
  publishStateSchemaVersionAdmission(database, {
    userVersion: OPENCLAW_STATE_SCHEMA_VERSION,
    contentVersion: OPENCLAW_STATE_SCHEMA_VERSION,
  });
  return true;
}

export function getStateRuntimeSchemaAdmission(database: EngineConnection) {
  return runtimeAdmission.get(database);
}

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
