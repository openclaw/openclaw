import type { SqliteDatabaseFactKey } from "../sqlite-database-admission-record.js";
import type { PostgresCatalogFact } from "./postgres-catalog.js";

export const postgresAdmissionRecovery = Object.freeze({
  schema:
    "Use a compatible OpenClaw binary or restore the matching PostgreSQL schema and anchor; do not edit schema metadata.",
  capabilities:
    "PostgreSQL requires version 16 or newer and UTF8 server/client encoding; upgrade the server or port to a UTF8 database and set client_encoding=UTF8.",
  invalidAnchor: "Invalid engine anchor: expected exactly one identity. Restore a matching backup.",
  invalidIdentity: "Invalid PostgreSQL anchor identity. Restore a matching backup.",
  missingAnchor: "Missing PostgreSQL anchor; restore the matching PostgreSQL schema and anchor.",
  missingMetadata:
    "Missing PostgreSQL metadata; restore the matching PostgreSQL schema and anchor.",
  unreadableMetadata:
    "Missing PostgreSQL metadata; use the matching OpenClaw version or restore the matching PostgreSQL schema and anchor.",
  identityMismatch: "Restore the matching anchor and PostgreSQL backup.",
  metadata:
    "Use the matching OpenClaw version or restore the matching PostgreSQL schema and anchor.",
  newerSchema: "Use a compatible binary or reverse-port before downgrading.",
});

export type PostgresCapabilities = {
  serverMajor: number;
  serverEncoding: "UTF8";
  clientEncoding: "UTF8";
};

export type PostgresPhysicalFacts = {
  engine: "postgres";
  admissionId: string;
  store: string;
  namespace: string;
  storeId: string;
  version: number;
  minReader: number;
  schemaHash?: string;
  capabilities: PostgresCapabilities;
  catalog: readonly PostgresCatalogFact[];
};

export const postgresPhysicalFactsKey: SqliteDatabaseFactKey<PostgresPhysicalFacts> = {
  name: "database.engine.schema",
  schemaDependent: true,
};
