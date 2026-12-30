import type { SqliteDatabaseFactKey } from "../sqlite-database-admission-record.js";
import type { PostgresCatalogFact } from "./postgres-catalog.js";

export const postgresSchemaRecovery =
  "Use a compatible OpenClaw binary or restore the matching PostgreSQL schema and anchor; do not edit schema metadata.";
export const postgresCapabilityRecovery =
  "PostgreSQL requires version 16 or newer and UTF8 server/client encoding; upgrade the server or port to a UTF8 database and set client_encoding=UTF8.";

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
