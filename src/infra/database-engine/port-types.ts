import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Client } from "pg";
import type { PostgresCatalogFact } from "./postgres-catalog.js";
import type { DatabaseEngineInput } from "./types.js";

export type PortRow = Record<string, SQLInputValue>;
export type PortTable = {
  name: string;
  columns: readonly { name: string; type: string }[];
  pk: readonly string[];
  identities: readonly { column: string; autoIncrement: boolean }[];
};
type PortSchema = {
  tables: readonly PortTable[];
  sqlite: string;
  preData: string;
  postData: string;
  expectedCatalog: readonly PostgresCatalogFact[];
  triggers?: readonly { name: string; table: string; sql: string }[];
  projections?: readonly {
    tables: readonly string[];
    rebuild(target: PortEndpoint): void | Promise<void>;
  }[];
};
export type PortDescriptor = PortSchema & {
  id: string;
  version: number;
  minimumPostgresVersion: number;
  fragments?: readonly (PortSchema & { id: string; dependencies: readonly string[] })[];
  activeFragments?: readonly string[];
  selectSourceLayout?: (hasColumn: (table: string, column: string) => boolean) => PortDescriptor;
  retainedSqliteTables?: readonly string[];
  notes?: readonly string[];
  postgresPostData?: (namespace: string) => string;
  postgresSourcePostData?: (
    source: Extract<PortEndpoint, { engine: "postgres" }>,
  ) => Promise<((namespace: string) => string) | undefined>;
  postgresDerivedTables?: readonly string[];
  postgresRebuildableRelations?: (
    source: Extract<PortEndpoint, { engine: "postgres" }>,
  ) => Promise<readonly string[]>;
  postgresDerivedViews?: readonly string[];
  postgresOnlyTriggers?: readonly { name: string; table: string }[];
  decodeSqlite?: Readonly<Record<string, (row: PortRow) => PortRow>>;
  omittedSqliteTriggers?: readonly { name: string; table: string; sql: string }[];
  inspectSqliteSource?: (db: DatabaseSync) => {
    version: number;
    migrationRequired: boolean;
    pendingColumns: Readonly<Record<string, readonly string[]>>;
    pendingTables?: readonly string[];
  };
  migrateSqliteSource?: (
    path: string,
    sourceVersion: number,
    assertCurrent: () => void,
  ) => void | Promise<void>;
  admit?: (path: string, input?: DatabaseEngineInput) => void | Promise<void>;
  derive?: Readonly<Record<string, (row: PortRow) => PortRow>>;
  sqliteSourceOnlyColumns?: Readonly<Record<string, readonly string[]>>;
  readMinReader?: (source: PortEndpoint) => Promise<number>;
  writeSqliteMinReader?: (db: DatabaseSync, minReader: number) => void;
};
export type PortEndpoint =
  | { engine: "sqlite"; db: DatabaseSync }
  | { engine: "postgres"; db: Client; namespace: string };
