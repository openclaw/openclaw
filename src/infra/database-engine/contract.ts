import type { DatabaseSync } from "node:sqlite";
import type { Kysely } from "kysely";
import type { EngineConnection, SqlConnection } from "../sql-connection.js";
import type { PortDescriptor } from "./port-types.js";
import type { FullTextCapability, TextIndex, TextIndexDefinition } from "./text-contract.js";
import type { DatabaseEngineId, DatabaseEngineInput } from "./types.js";
import type { VectorCapability, VectorIndex } from "./vector-contract.js";

export type { EngineConnection } from "../sql-connection.js";

/** @experimental Existing admitted native handle or admitted worker-store descriptor. */
export type SearchStore = EngineConnection | { databasePath: string; input?: DatabaseEngineInput };
/** @experimental Feature-owned declarations of the existing derived indexes. */
export type SearchSchema = {
  text?: Record<string, TextIndexDefinition>;
  vector?: Record<string, Omit<VectorIndex, "store">>;
  mode?: "keyword-only";
  extensionSchema?: string;
};
/** @experimental Null means unavailable; diagnostics name the required next step. */
export type StoreSearchCapabilities = {
  fullText: FullTextCapability | null;
  vector: VectorCapability | null;
  text: Record<string, TextIndex>;
  vectors: Record<string, VectorIndex>;
  diagnostics: readonly string[];
  rebuild?: () => void;
};

type DatabaseErrorKind = "constraint" | "busy" | "connection-lost" | "outcome-unknown" | "other";
export type PostgresSchemaFragment = {
  id: string;
  tables: readonly string[];
  sql: string;
  dependencies: readonly string[];
  activation: "first-use" | "version-additive";
  /** Oldest store version that may open a database once it contains this fragment. */
  minReader?: number;
};
export type PostgresTextSearchVersion = 1 | 2 | 3;

type PostgresSchemaDefinition = {
  postgres: string;
  postgresFragments?: readonly PostgresSchemaFragment[];
  postgresWithoutOptionalColumn?: { table: string; column: string; sql: string };
  postgresVectorDecoderVersion?: 1 | 2;
  postgresVectorSearchVersion?: 1 | 2;
  postgresTextSearchVersion?: PostgresTextSearchVersion;
};
export type StoreSchema = {
  id: string;
  version: number;
  minReader?: number;
  sqlite: string;
  postgres?: string;
  postgresMigrations?: readonly {
    version: number;
    minReader?: number;
    sql: string;
    fromSchema: PostgresSchemaDefinition;
    schema: PostgresSchemaDefinition;
    backup?: PortDescriptor;
  }[];
  postgresWithdrawal?: {
    version: number;
    minReader: number;
    sql: string;
    fromSchema: PostgresSchemaDefinition;
  };
  postgresFragments?: readonly PostgresSchemaFragment[];
  postgresWithoutOptionalColumn?: PostgresSchemaDefinition["postgresWithoutOptionalColumn"];
  postgresVectorDecoderVersion?: 1 | 2;
  postgresVectorSearchVersion?: 1 | 2;
  postgresTextSearchVersion?: PostgresTextSearchVersion;
  search?: SearchSchema;
  searchExtensions?: Record<string, SearchSchema>;
};
export type AdmittedStore = {
  reusePostgresConnection?: boolean;
  anchor: DatabaseSync;
  schema: StoreSchema;
  input: DatabaseEngineInput;
  openSqlite: () => void;
  storeId?: string;
  namespace?: string;
  beforeMigrate?: (
    database: EngineConnection,
    fromVersion: number,
    sourceTables: ReadonlySet<string>,
  ) => void;
};
type TransactionRecipes<Connection extends SqlConnection> = {
  write<T>(connection: Connection, operation: () => T): T;
  read<T>(connection: Connection, operation: () => T): T;
};
export interface DatabaseEngineAdapter<Connection extends SqlConnection = SqlConnection> {
  id: DatabaseEngineId;
  openConnection(store: AdmittedStore): Connection;
  kysely(connection: Connection): Kysely<unknown>;
  transactions: TransactionRecipes<Connection>;
  capabilities: { fullText: "fts5" | "tsvector" | null; vector: "sqlite-vec" | "pgvector" | null };
  /** @experimental Bind engine search operations to an already admitted store. */
  search?: (store: SearchStore, schema: SearchSchema) => StoreSearchCapabilities;
  schema: {
    bootstrap(store: AdmittedStore, connection: Connection): void;
    migrate(store: AdmittedStore, from: number, connection: Connection): void;
  };
  classifyError(error: unknown): DatabaseErrorKind;
}
