import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import { getPostgresPhysicalFacts } from "../infra/database-engine/physical-facts.js";
import { isValidSchemaMinReader } from "../infra/database-engine/schema-floor.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { coerceRequiredSqliteNumber } from "../infra/sqlite-number.js";
import {
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
  type SqliteDatabaseAdmissionKey,
} from "../infra/sqlite-database-admission.js";
import { schemaAdmission } from "../infra/sqlite-schema-admission.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { SqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import { classifySqliteTableReadError, tableExists } from "./openclaw-state-db-schema-helpers.js";

export type ExistingAgentSchemaMeta = {
  agentId: string | null;
  role: string | null;
  schemaVersion: number | null;
  minReader?: number;
};

export const agentSchemaMetadataKey: SqliteDatabaseAdmissionKey<ExistingAgentSchemaMeta> = {
  name: "agent.schema-metadata",
  lifetime: "process",
  schemaDependent: true,
  read(value) {
    if (
      typeof value !== "object" ||
      value === null ||
      !("agentId" in value) ||
      (value.agentId !== null && typeof value.agentId !== "string") ||
      !("role" in value) ||
      (value.role !== null && typeof value.role !== "string") ||
      !("schemaVersion" in value) ||
      (value.schemaVersion !== null && typeof value.schemaVersion !== "number") ||
      ("minReader" in value && value.minReader != null && typeof value.minReader !== "number")
    ) {
      return undefined;
    }
    return {
      agentId: value.agentId,
      role: value.role,
      schemaVersion: value.schemaVersion,
      ...("minReader" in value && typeof value.minReader === "number"
        ? { minReader: value.minReader }
        : {}),
    };
  },
};

function schemaMetadataKey(
  admissionId: string,
): SqliteDatabaseAdmissionKey<ExistingAgentSchemaMeta> {
  return { name: `agent.schema-metadata:${admissionId}`, read: agentSchemaMetadataKey.read };
}

export function publishAgentSchemaMetadata(
  db: EngineConnection,
  metadata: ExistingAgentSchemaMeta,
): void {
  publishSqliteDatabaseAdmission(db, agentSchemaMetadataKey, metadata);
  const schema = getAdmittedSqliteSchemaFacts(db);
  if (schema) {
    publishSqliteDatabaseAdmission(db, schemaMetadataKey(schema.admissionId), metadata);
  }
}

// Restore/port open the export image with readBigInts, so INTEGER columns arrive as bigint.
// Only bigint is coerced; other shapes are left intact so the existing validation still rejects
// malformed values. Out-of-safe-range bigints become imprecise numbers and fail isValidSchemaMinReader.
function normalizePersistedInteger(value: unknown): unknown {
  return typeof value === "bigint" ? coerceRequiredSqliteNumber(value) : value;
}

export function readExistingAgentSchemaMeta(db: EngineConnection): ExistingAgentSchemaMeta | null {
  const schema = getAdmittedSqliteSchemaFacts(db);
  const historical =
    schema && getSqliteDatabaseAdmission(db, schemaMetadataKey(schema.admissionId));
  if (historical) {
    return historical;
  }
  const admitted =
    !schema || getSqliteDatabaseAdmission(db, schemaAdmission)?.admissionId === schema.admissionId
      ? getSqliteDatabaseAdmission(db, agentSchemaMetadataKey)
      : undefined;
  if (admitted) {
    if (schema) {
      publishSqliteDatabaseAdmission(db, schemaMetadataKey(schema.admissionId), admitted);
    }
    return admitted;
  }
  if (!tableExists(db, "schema_meta")) {
    return null;
  }
  let row;
  try {
    row = db
      .prepare(
        "SELECT role, schema_version, agent_id, schema_meta.* FROM schema_meta WHERE meta_key = 'primary'",
      )
      .get();
  } catch (error) {
    throw classifySqliteTableReadError(
      db,
      "schema_meta",
      ["meta_key", "role", "schema_version", "agent_id"],
      error,
    );
  }
  if (!row) {
    return null;
  }
  const schemaVersionRaw = normalizePersistedInteger(row.schema_version);
  const schemaVersion = typeof schemaVersionRaw === "number" ? schemaVersionRaw : null;
  const physical = isPostgresSqlConnection(db) ? getPostgresPhysicalFacts(db) : undefined;
  const minReader = isPostgresSqlConnection(db)
    ? physical && physical.minReader !== physical.version
      ? physical.minReader
      : undefined
    : normalizePersistedInteger(row.min_reader);
  if (
    minReader != null &&
    (typeof minReader !== "number" ||
      schemaVersion === null ||
      !isValidSchemaMinReader(schemaVersion, minReader))
  ) {
    throw new SqliteSchemaMismatchError(
      "OpenClaw agent database min_reader must be a safe integer between 1 and schema_version (or 0 for schema version 0). Run openclaw doctor --fix before using it.",
    );
  }
  const metadata = {
    agentId: normalizeNullableString(row.agent_id),
    role: typeof row.role === "string" ? row.role : null,
    schemaVersion,
    ...(minReader != null ? { minReader } : {}),
  };
  const schemaStillCurrent = schema && getAdmittedSqliteSchemaFacts(db) === schema;
  if (
    isPostgresSqlConnection(db) ||
    (schemaStillCurrent &&
      getSqliteDatabaseAdmission(db, schemaAdmission)?.admissionId === schema.admissionId)
  ) {
    publishAgentSchemaMetadata(db, metadata);
  } else if (schemaStillCurrent) {
    publishSqliteDatabaseAdmission(db, schemaMetadataKey(schema.admissionId), metadata);
  }
  return metadata;
}
