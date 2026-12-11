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
  /** Populated from the admitted source, never from the configured feature set. */
  activeFragments?: readonly string[];
  /** Resolve an owner-supported physical version before catalog or row admission. */
  selectSourceDescriptor?: (source: PortEndpoint) => Promise<PortDescriptor>;
  /** Select the exact historical layout before admitting a backup source. */
  selectSourceLayout?: (hasColumn: (table: string, column: string) => boolean) => PortDescriptor;
  /** Retired source tables may be omitted only when empty. */
  retainedSqliteTables?: readonly string[];
  /** Inspection notes bound to this admitted source. */
  notes?: readonly string[];
  /** Engine-owned derived DDL is rendered for the namespace under verification. */
  postgresPostData?: (namespace: string) => string;
  /** Source-only projections are validated against their owner before omission. */
  postgresSourcePostData?: (
    source: Extract<PortEndpoint, { engine: "postgres" }>,
  ) => Promise<((namespace: string) => string) | undefined>;
  postgresDerivedTables?: readonly string[];
  /** Only these views may appear in the base catalog; reference DDL verifies their definitions. */
  postgresDerivedViews?: readonly string[];
  /** Canonical logical values may have a different physical SQLite encoding. */
  decodeSqlite?: Readonly<Record<string, (row: PortRow) => PortRow>>;
  /** Optional triggers owned by omitted SQLite projections are not installed on the target. */
  omittedSqliteTriggers?: readonly { name: string; table: string; sql: string }[];
  inspectSqliteSource?: (db: DatabaseSync) => {
    version: number;
    migrationRequired: boolean;
    pendingColumns: Readonly<Record<string, readonly string[]>>;
    pendingTables?: readonly string[];
  };
  /** Caller supplies an exclusively owned private copy, never the live source. */
  migrateSqliteSource?: (
    path: string,
    sourceVersion: number,
    assertCurrent: () => void,
  ) => void | Promise<void>;
  admit?: (path: string, input?: DatabaseEngineInput) => void | Promise<void>;
  derive?: Readonly<Record<string, (row: PortRow) => PortRow>>;
  /** SQLite source columns the port reads through its owner and never copies. */
  sqliteSourceOnlyColumns?: Readonly<Record<string, readonly string[]>>;
  /** Reader floor the destination records; absent is the descriptor version. */
  readMinReader?: (source: PortEndpoint) => Promise<number>;
  /** Records a lower reader floor on a SQLite destination after its rows are copied. */
  writeSqliteMinReader?: (db: DatabaseSync, minReader: number) => void;
};
export type PortEndpoint =
  | { engine: "sqlite"; db: DatabaseSync }
  | { engine: "postgres"; db: Client; namespace: string };
