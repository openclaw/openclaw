import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { finished } from "node:stream/promises";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { applyPrivateModeSync } from "../infra/private-mode.js";
import { repairCanonicalSqliteIndexes } from "../infra/sqlite-index-schema.js";
import { assertSqliteIntegrity } from "../infra/sqlite-integrity.js";
import { createPrivateSqliteTempDirectory } from "../infra/sqlite-private-directory.js";
import { getCanonicalSqliteTableNames } from "../infra/sqlite-schema-contract.js";
import {
  extractSqliteTableSchema,
  findSqlCharacter,
  normalizeSqlWhitespace,
  quoteSqliteIdentifier as quoteIdentifier,
} from "../infra/sqlite-schema-sql.js";
import { publishVerifiedSqliteFile } from "../infra/sqlite-snapshot.js";
import { decodeUtf8Chunks } from "../infra/utf8-input.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { defaultRuntime } from "../runtime.js";
import { assertOpenClawAgentDatabaseOwner } from "../state/openclaw-agent-db-maintenance.js";
import {
  assertAgentSchemaVersion,
  assertSupportedAgentSchemaVersion,
  getOpenClawAgentMigrationSchema,
} from "../state/openclaw-agent-db-schema-helpers.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { openClawStateMigrationAssertions } from "../state/openclaw-state-db-maintenance.js";
import {
  assertSupportedStateSchemaVersion,
  readStateSchemaContentVersion,
} from "../state/openclaw-state-db-schema-version.js";
import { getOpenClawStateRuntimeSchema } from "../state/openclaw-state-schema-compatibility.js";
import { gitBackupRedaction, redactGitBackupRow } from "./git-backup-sanitizer.js";
import { hashSnapshotArtifact } from "./manifest.js";
import { buildSnapshotValidator } from "./openclaw-snapshot-copy.js";
import { assertFreshRestoreTarget, assertNoSqliteSidecarsSync } from "./restore-paths.js";
import { SNAPSHOT_SQLITE_FILENAME } from "./snapshot-provider.js";
import { encodeSqliteValue, escapedSqliteText } from "./sqlite-cell-codec.js";

export const GIT_BACKUP_MANIFEST = "manifest.json";
export const GIT_BACKUP_SCHEMA = "schema.sql";
export const GIT_BACKUP_TABLES = "tables";

const SAFE_TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Transcript FTS identities and watermarks rebuild together on Gateway startup;
// retaining identities without the omitted FTS content would leave dangling rows.
// backup_runs: the backup outcome log is written by every backup run, so dumping
// it would make each cycle dirty the next one and defeat no-change detection.
const GIT_BACKUP_PROJECTION_TABLES = [
  "backup_runs",
  "session_transcript_fts_rows",
  "session_transcript_index_state",
] as const;

// Older writers can dump this additive projection after a binary rollback. Its
// rows are already omitted alongside FTS shadows; neither its contentless FTS
// nor its ownership trigger can be rebuilt before the transcript row map.
const CJK_PROJECTION_OBJECTS = new Set([
  "session_transcript_cjk",
  "session_transcript_cjk_config",
  "session_transcript_cjk_data",
  "session_transcript_cjk_docsize",
  "session_transcript_cjk_idx",
  "session_transcript_cjk_rows",
  "session_transcript_cjk_checkpoints",
  "session_transcript_cjk_rows_delete",
]);

export type GitBackupIdentity = import("./snapshot-provider.js").SnapshotDatabaseIdentity;

export type GitBackupManifest = {
  schemaVersion: 1 | 2;
  identity: GitBackupIdentity;
  postgresSource?: { storeId: string; namespace: string };
  userVersion: number;
  excludedTables: string[];
  excludedConfigStateKeyPrefixes: string[];
  tables: Record<string, { rows: number; sha256: string }>;
};

type GitBackupTableResult = {
  table: string;
  rows: number;
  sha256: string;
  ok: boolean;
};

export type GitBackupRestoreResult = {
  manifest: GitBackupManifest;
  targetPath: string;
  tables: GitBackupTableResult[];
  excludedTables: string[];
  excludedConfigStateKeyPrefixes: string[];
};

type SchemaEntry = {
  type: "index" | "table" | "trigger";
  name: string;
  tableName: string;
  sql: string;
};

function requireSafeTableName(value: string): string {
  if (!SAFE_TABLE_NAME.test(value)) {
    throw new Error(`Git backup table name is not filesystem-safe: ${value}`);
  }
  return value;
}

function normalizeIdentity(identity: GitBackupIdentity): GitBackupIdentity {
  if (identity.role === "global") {
    return identity;
  }
  if (identity.role === "generic") {
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(identity.id)) {
      throw new Error(`Git backup store id is not filesystem-safe: ${identity.id}`);
    }
    return identity;
  }
  const agentId = normalizeAgentId(identity.agentId);
  if (agentId !== identity.agentId) {
    throw new Error(`Git backup agent id must be canonical: ${identity.agentId}`);
  }
  return { role: "agent", agentId };
}

export function gitBackupScopePath(identity: GitBackupIdentity): string {
  const normalized = normalizeIdentity(identity);
  return normalized.role === "generic"
    ? path.join("stores", normalized.id)
    : normalized.role === "global"
      ? "global"
      : path.join("agents", normalized.agentId);
}

function readSchemaEntries(database: DatabaseSync): SchemaEntry[] {
  return database
    .prepare(
      `SELECT type, name, tbl_name AS tableName, sql
         FROM sqlite_master
        WHERE type IN ('table', 'index', 'trigger')
          AND name NOT LIKE 'sqlite_%'
          AND sql IS NOT NULL
        ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name`,
    )
    .all()
    .map((row) => row as SchemaEntry);
}

function isVirtualShadow(name: string, virtualTables: readonly string[]): boolean {
  return virtualTables.some(
    (virtualTable) => name === virtualTable || name.startsWith(`${virtualTable}_`),
  );
}

// Bound table I/O by a batch plus the largest row, never by the complete table.
const TABLE_BATCH_BYTES = 1024 * 1024;
type TableColumn = { name: string; pk: number };
type GitBackupTableDigest = { rows: number; sha256: string };

function readTableColumns(database: DatabaseSync, table: string): TableColumn[] {
  return database
    .prepare(`PRAGMA table_info(${quoteIdentifier(table)})`)
    .all()
    .map((row) => {
      const value = row as { name?: unknown; pk?: unknown };
      if (typeof value.name !== "string" || typeof value.pk !== "number") {
        throw new Error(`Unable to read columns for Git backup table ${table}.`);
      }
      return { name: value.name, pk: value.pk };
    });
}

async function serializeGitBackupTable(
  database: DatabaseSync,
  table: string,
  outputPath?: string,
  rowFilter?: (row: Record<string, unknown>) => boolean,
): Promise<GitBackupTableDigest> {
  const columns = readTableColumns(database, table);
  if (columns.length === 0) {
    throw new Error(`Git backup table has no readable columns: ${table}`);
  }
  const primaryKey = columns
    .filter((column) => column.pk > 0)
    .toSorted((left, right) => left.pk - right.pk)
    .map((column) => `source.${quoteIdentifier(column.name)}`);
  const orderBy = primaryKey.length > 0 ? primaryKey.join(", ") : "source.rowid";
  // Escape TEXT before node:sqlite can truncate embedded NULs. Keep filtering
  // on decoded values and sorting on source columns, not escaped result aliases.
  const projection = columns.map(({ name }) => {
    const column = quoteIdentifier(name);
    return `${escapedSqliteText(column)} AS ${column}`;
  });
  const statement = database.prepare(
    `SELECT ${projection.join(", ")}
       FROM ${quoteIdentifier(table)} AS source ORDER BY ${orderBy}`,
  );
  statement.setReadBigInts(true);
  const output = outputPath ? await fs.open(outputPath, "wx", 0o600) : undefined;
  const hash = createHash("sha256");
  const pending: string[] = [];
  let pendingBytes = 0;
  let rows = 0;
  const flush = async () => {
    if (output && pending.length > 0) {
      await output.writeFile(pending.join(""));
      pending.length = 0;
      pendingBytes = 0;
    }
  };
  try {
    for (const rawRow of statement.iterate()) {
      const source: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(rawRow)) {
        source[name] = typeof value === "string" ? JSON.parse(value) : value;
      }
      if (rowFilter && !rowFilter(source)) {
        continue;
      }
      const encoded: Record<string, unknown> = {};
      for (const column of columns) {
        encoded[column.name] = encodeSqliteValue(source[column.name]);
      }
      const line = `${JSON.stringify(encoded)}\n`;
      hash.update(line);
      rows += 1;
      if (output) {
        pending.push(line);
        pendingBytes += Buffer.byteLength(line);
        if (pendingBytes >= TABLE_BATCH_BYTES) {
          await flush();
        }
      }
    }
    await flush();
    return { rows, sha256: hash.digest("hex") };
  } finally {
    await output?.close();
  }
}

function schemaText(entries: SchemaEntry[], userVersion: number): string {
  const statements = entries.map((entry) =>
    entry.sql.trimEnd().endsWith(";") ? entry.sql : `${entry.sql};`,
  );
  return `${statements.join("\n\n")}\n-- PRAGMA user_version = ${userVersion}\n`;
}

/** Dump one verified SQLite copy into the deterministic Git repository layout. */
export async function dumpGitBackupDatabase(params: {
  snapshotPath: string;
  outputPath: string;
  identity: GitBackupIdentity;
  excludeSecrets?: boolean;
  physicalEngine?: "sqlite" | "postgres";
}): Promise<GitBackupManifest> {
  const identity = normalizeIdentity(params.identity);
  const { captureGitPostgresBackup } = await import("./database-backup.js");
  const postgres = await captureGitPostgresBackup({ ...params, identity });
  if (postgres) {
    return postgres;
  }
  const database = openNodeSqliteDatabase(params.snapshotPath, { readOnly: true });
  try {
    const entries = readSchemaEntries(database);
    const virtualTables = entries
      .filter((entry) => /^\s*CREATE\s+VIRTUAL\s+TABLE\b/iu.test(entry.sql))
      .map((entry) => entry.name);
    const existingTables = new Set(
      entries.filter((entry) => entry.type === "table").map((entry) => entry.name),
    );
    // manifest.excludedTables documents redaction only; operational projection
    // tables are always omitted and converge on next gateway startup.
    const { excludedTables, excludedConfigStateKeyPrefixes } = gitBackupRedaction(
      identity,
      existingTables,
      params.excludeSecrets === true,
    );
    const excluded = new Set<string>([...excludedTables, ...GIT_BACKUP_PROJECTION_TABLES]);
    if (identity.role === "agent") {
      for (const name of CJK_PROJECTION_OBJECTS) {
        excluded.add(name);
      }
    }
    const includedSchema = entries.filter(
      (entry) => !excluded.has(entry.name) && !excluded.has(entry.tableName),
    );
    const dataTables = entries
      .filter(
        (entry) =>
          entry.type === "table" &&
          !isVirtualShadow(entry.name, virtualTables) &&
          !excluded.has(entry.name),
      )
      .map((entry) => requireSafeTableName(entry.name))
      .toSorted();
    const userVersionRow = database.prepare("PRAGMA user_version").get() as {
      user_version?: unknown;
    };
    if (typeof userVersionRow.user_version !== "number") {
      throw new Error("Unable to read SQLite user_version for Git backup.");
    }
    await fs.rm(params.outputPath, { recursive: true, force: true });
    const tablesPath = path.join(params.outputPath, GIT_BACKUP_TABLES);
    await fs.mkdir(tablesPath, { recursive: true, mode: 0o700 });
    const tables: Record<string, { rows: number; sha256: string }> = {};
    for (const table of dataTables) {
      const rowFilter =
        params.excludeSecrets === true
          ? (row: Record<string, unknown>) =>
              redactGitBackupRow(table, row, identity, excludedConfigStateKeyPrefixes)
          : undefined;
      tables[table] = await serializeGitBackupTable(
        database,
        table,
        path.join(tablesPath, `${table}.jsonl`),
        rowFilter,
      );
    }
    const manifest: GitBackupManifest = {
      schemaVersion: 1,
      identity,
      userVersion: userVersionRow.user_version,
      excludedTables,
      excludedConfigStateKeyPrefixes,
      tables,
    };
    await fs.writeFile(
      path.join(params.outputPath, GIT_BACKUP_SCHEMA),
      schemaText(includedSchema, manifest.userVersion),
      { encoding: "utf8", mode: 0o600 },
    );
    await fs.writeFile(
      path.join(params.outputPath, GIT_BACKUP_MANIFEST),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    return manifest;
  } finally {
    database.close();
  }
}

export function parseGitBackupManifest(value: string, source: string): GitBackupManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new Error(`Git backup manifest is invalid JSON: ${source}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Git backup manifest is invalid: ${source}`);
  }
  const manifest = parsed as Partial<GitBackupManifest>;
  if (
    (manifest.schemaVersion !== 1 && manifest.schemaVersion !== 2) ||
    !manifest.identity ||
    (manifest.identity.role !== "global" &&
      manifest.identity.role !== "agent" &&
      manifest.identity.role !== "generic") ||
    !Number.isSafeInteger(manifest.userVersion) ||
    !Array.isArray(manifest.excludedTables) ||
    (manifest.excludedConfigStateKeyPrefixes !== undefined &&
      (!Array.isArray(manifest.excludedConfigStateKeyPrefixes) ||
        manifest.excludedConfigStateKeyPrefixes.some((prefix) => typeof prefix !== "string"))) ||
    !manifest.tables ||
    typeof manifest.tables !== "object" ||
    (manifest.postgresSource !== undefined &&
      (!manifest.postgresSource ||
        typeof manifest.postgresSource !== "object" ||
        Array.isArray(manifest.postgresSource) ||
        typeof manifest.postgresSource.storeId !== "string" ||
        !manifest.postgresSource.storeId ||
        typeof manifest.postgresSource.namespace !== "string" ||
        !manifest.postgresSource.namespace))
  ) {
    throw new Error(`Git backup manifest has unsupported fields: ${source}`);
  }
  const validated = {
    ...manifest,
    excludedConfigStateKeyPrefixes: manifest.excludedConfigStateKeyPrefixes ?? [],
  } as GitBackupManifest;
  normalizeIdentity(validated.identity);
  for (const [table, entry] of Object.entries(validated.tables)) {
    requireSafeTableName(table);
    if (
      !Number.isSafeInteger(entry.rows) ||
      entry.rows < 0 ||
      !/^[a-f0-9]{64}$/u.test(entry.sha256)
    ) {
      throw new Error(`Git backup manifest has an invalid table entry: ${table}`);
    }
  }
  return validated;
}

function splitSchemaStatements(schema: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let cursor = 0;
  while (cursor < schema.length) {
    const end = findSqlCharacter(schema.slice(cursor), ";");
    if (end === -1) {
      break;
    }
    const segment = schema.slice(cursor, cursor + end + 1);
    cursor += end + 1;
    const candidate = schema.slice(start, cursor).trim();
    // CASE expressions also end in END; a trigger needs a standalone END statement.
    if (
      /^CREATE\s+TRIGGER\b/iu.test(candidate) &&
      !/^END\s*;$/iu.test(normalizeSqlWhitespace(segment))
    ) {
      continue;
    }
    if (candidate && !candidate.startsWith("-- PRAGMA user_version")) {
      statements.push(candidate);
    }
    start = cursor;
  }
  const trailing = schema.slice(start).trim();
  if (/^CREATE\s+TRIGGER\b/iu.test(trailing)) {
    // Let SQLite reject an incomplete trigger instead of silently dropping it.
    statements.push(trailing);
  }
  return statements;
}

function unquoteSqlIdentifier(value: string): string {
  const quote = value[0];
  if (quote === "'" || quote === '"' || quote === "`") {
    return value.slice(1, -1).replaceAll(quote + quote, quote);
  }
  if (quote === "[") {
    return value.slice(1, -1);
  }
  return value;
}

function schemaObjectName(
  statement: string,
  kind: "table" | "virtual" | "any",
): string | undefined {
  const prefix =
    kind === "any"
      ? "CREATE\\s+(?:(?:VIRTUAL\\s+)?TABLE|(?:UNIQUE\\s+)?INDEX|TRIGGER)"
      : kind === "virtual"
        ? "CREATE\\s+VIRTUAL\\s+TABLE"
        : "CREATE\\s+TABLE";
  const match = new RegExp(
    `^${prefix}\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?('(?:[^']|'')*'|"(?:[^"]|"")*"|\\[[^\\]]+\\]|\`(?:[^\`]|\`\`)*\`|[^\\s(]+)`,
    "iu",
  ).exec(statement);
  return match?.[1] ? unquoteSqlIdentifier(match[1]) : undefined;
}

function decodeSqliteValue(value: unknown): null | string | number | bigint | Buffer {
  if (value === null || typeof value === "string" || typeof value === "number") {
    return value;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Git backup row contains an invalid encoded value.");
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length === 1 && typeof record.$int === "string") {
    return BigInt(record.$int);
  }
  if (
    Object.keys(record).length === 1 &&
    typeof record.$hex === "string" &&
    /^(?:[a-f0-9]{2})*$/u.test(record.$hex)
  ) {
    return Buffer.from(record.$hex, "hex");
  }
  throw new Error("Git backup row contains an invalid encoded object.");
}

function validateRestoredOwner(
  database: DatabaseSync,
  databasePath: string,
  identity: GitBackupIdentity,
  userVersion: number,
): void {
  assertSqliteIntegrity(database, databasePath);
  if (identity.role === "generic") {
    return;
  }
  if (identity.role === "agent") {
    assertOpenClawAgentDatabaseOwner(database, {
      agentId: identity.agentId,
      pathname: databasePath,
    });
    assertSupportedAgentSchemaVersion(database, databasePath);
    // Restore the recorded representation; current-runtime admission and migration
    // belong to Doctor, not lossless verification of a historical Git snapshot.
    assertAgentSchemaVersion(
      database,
      { agentId: identity.agentId, pathname: databasePath, version: userVersion },
      getOpenClawAgentMigrationSchema(userVersion),
    );
  } else {
    assertSupportedStateSchemaVersion(database, databasePath);
    const historicalAssertion = openClawStateMigrationAssertions.get(
      readStateSchemaContentVersion(database),
    );
    if (historicalAssertion) {
      historicalAssertion(database, { pathname: databasePath });
    } else {
      buildSnapshotValidator(identity)(database, databasePath);
    }
  }
}

/** Load and hash one JSONL table without retaining the whole artifact. */
async function loadGitBackupTable(
  database: DatabaseSync,
  table: string,
  inputPath: string,
): Promise<GitBackupTableDigest> {
  const columns = readTableColumns(database, table);
  const statement = database.prepare(
    `INSERT INTO ${quoteIdentifier(table)} (${columns.map((column) => quoteIdentifier(column.name)).join(", ")})
     VALUES (${columns.map(() => "?").join(", ")})`,
  );
  const input = fsSync.createReadStream(inputPath);
  const hash = createHash("sha256");
  input.on("data", (chunk: Buffer) => hash.update(chunk));
  const pending: Array<ReturnType<typeof decodeSqliteValue>[]> = [];
  let pendingBytes = 0;
  let rows = 0;
  const flush = () => {
    if (pending.length === 0) {
      return;
    }
    // This database is private staging. Only verified publication exposes it;
    // disk reads stay outside these bounded synchronous insert transactions.
    database.exec("BEGIN IMMEDIATE;");
    try {
      for (const values of pending) {
        statement.run(...values);
      }
      database.exec("COMMIT;");
    } catch (error) {
      database.exec("ROLLBACK;");
      throw error;
    }
    pending.length = 0;
    pendingBytes = 0;
  };
  const loadLine = (record: string) => {
    const line = record.endsWith("\r") ? record.slice(0, -1) : record;
    if (!line) {
      return;
    }
    const parsed = JSON.parse(line) as Record<string, unknown>;
    pending.push(columns.map((column) => decodeSqliteValue(parsed[column.name])));
    pendingBytes += Buffer.byteLength(line);
    rows += 1;
    if (pendingBytes >= TABLE_BATCH_BYTES) {
      flush();
    }
  };
  try {
    let remainder = "";
    // JSONL records end at LF. U+2028/U+2029 are valid JSON string contents.
    for await (const decoded of decodeUtf8Chunks(input, inputPath)) {
      remainder += decoded;
      let start = 0;
      for (
        let newline = remainder.indexOf("\n");
        newline !== -1;
        newline = remainder.indexOf("\n", start)
      ) {
        loadLine(remainder.slice(start, newline));
        start = newline + 1;
      }
      remainder = remainder.slice(start);
    }
    loadLine(remainder);
    flush();
    return { rows, sha256: hash.digest("hex") };
  } finally {
    input.destroy();
    await finished(input).catch(() => undefined);
  }
}

/** Restore one materialized Git snapshot scope into a fresh SQLite file. */
export async function restoreGitBackupDirectory(params: {
  sourcePath: string;
  targetPath: string;
  expectedIdentity?: GitBackupIdentity;
}): Promise<GitBackupRestoreResult> {
  const targetPath = path.resolve(params.targetPath);
  await assertFreshRestoreTarget(targetPath);
  const manifest = parseGitBackupManifest(
    await fs.readFile(path.join(params.sourcePath, GIT_BACKUP_MANIFEST), "utf8"),
    params.sourcePath,
  );
  const restoreIdentity = normalizeIdentity(params.expectedIdentity ?? manifest.identity);
  if (
    params.expectedIdentity &&
    JSON.stringify(normalizeIdentity(manifest.identity)) !== JSON.stringify(restoreIdentity)
  ) {
    throw new Error("Git backup manifest database identity does not match the requested scope.");
  }
  if (manifest.schemaVersion === 2) {
    const { createLocalSnapshotProvider } = await import("./local-repository.js");
    await createLocalSnapshotProvider({
      repositoryPath: params.sourcePath,
      expectedPostgresSource: manifest.postgresSource,
    }).restoreFresh({ path: path.join(params.sourcePath, "postgres") }, targetPath);
    return {
      manifest,
      targetPath,
      tables: [],
      excludedTables: manifest.excludedTables,
      excludedConfigStateKeyPrefixes: manifest.excludedConfigStateKeyPrefixes,
    };
  }
  const schema = await fs.readFile(path.join(params.sourcePath, GIT_BACKUP_SCHEMA), "utf8");
  const statements = splitSchemaStatements(schema).filter(
    (statement) =>
      restoreIdentity.role !== "agent" ||
      !CJK_PROJECTION_OBJECTS.has(schemaObjectName(statement, "any") ?? ""),
  );
  const virtual = statements.filter((statement) => /^CREATE\s+VIRTUAL\s+TABLE\b/iu.test(statement));
  const triggers = statements.filter((statement) => /^CREATE\s+TRIGGER\b/iu.test(statement));
  const virtualNames = virtual
    .map((statement) => schemaObjectName(statement, "virtual"))
    .filter((value): value is string => Boolean(value));
  const plainTables = statements.filter((statement) => {
    if (!/^CREATE\s+TABLE\b/iu.test(statement)) {
      return false;
    }
    const name = schemaObjectName(statement, "table");
    return !name || !isVirtualShadow(name, virtualNames);
  });
  const indexes = statements.filter((statement) =>
    /^CREATE\s+(?:UNIQUE\s+)?INDEX\b/iu.test(statement),
  );
  const targetDirectory = path.dirname(targetPath);
  await fs.mkdir(targetDirectory, { recursive: true, mode: 0o700 });
  const stagingDirectory = await createPrivateSqliteTempDirectory(
    targetDirectory,
    ".git-backup-restore-",
  );
  let database: DatabaseSync | undefined;
  try {
    applyPrivateModeSync(stagingDirectory, 0o700);
    const stagedPath = path.join(stagingDirectory, SNAPSHOT_SQLITE_FILENAME);
    const stagedHandle = await fs.open(stagedPath, "wx", 0o600);
    await stagedHandle.close();
    database = openNodeSqliteDatabase(stagedPath);
    database.exec("PRAGMA foreign_keys = OFF; PRAGMA journal_mode = DELETE;");
    for (const statement of [...plainTables, ...indexes]) {
      database.exec(statement);
    }
    for (const [table, expected] of Object.entries(manifest.tables)) {
      requireSafeTableName(table);
      const actual = await loadGitBackupTable(
        database,
        table,
        path.join(params.sourcePath, GIT_BACKUP_TABLES, `${table}.jsonl`),
      );
      if (actual.sha256 !== expected.sha256) {
        throw new Error(`Git backup table hash mismatch: ${table}`);
      }
      if (actual.rows !== expected.rows) {
        throw new Error(`Git backup table row count mismatch: ${table}`);
      }
    }
    for (const statement of virtual) {
      if (/\bUSING\s+vec0\b/iu.test(statement)) {
        continue;
      }
      database.exec(statement);
    }
    for (const statement of triggers) {
      database.exec(statement);
    }
    for (const statement of virtual) {
      const name = schemaObjectName(statement, "virtual");
      if (name && /\bUSING\s+fts5\b/iu.test(statement) && /\bcontent\s*=/iu.test(statement)) {
        database
          .prepare(
            `INSERT INTO ${quoteIdentifier(name)} (${quoteIdentifier(name)}) VALUES ('rebuild')`,
          )
          .run();
      }
    }
    // Transcript FTS and its identities stay empty. Omission of the watermark makes
    // Gateway startup reconciliation rebuild both from canonical transcripts.
    database.exec(`PRAGMA user_version = ${manifest.userVersion};`);
    // Redacted and operational projection tables are absent from Git. Recreate
    // their canonical empty schemas before enforcing database ownership.
    const ownerSchema =
      restoreIdentity.role === "global"
        ? getOpenClawStateRuntimeSchema({ includeVersionLazyAdditiveTables: false })
        : getOpenClawAgentMigrationSchema(manifest.userVersion);
    if (
      restoreIdentity.role === "global" &&
      readStateSchemaContentVersion(database) < OPENCLAW_STATE_SCHEMA_VERSION
    ) {
      // Historical tables already have their recorded DDL. Only recreate omitted
      // tables here; current indexes can depend on columns owned by a later migration.
      const omitted = new Set([...manifest.excludedTables, ...GIT_BACKUP_PROJECTION_TABLES]);
      for (const table of getCanonicalSqliteTableNames(ownerSchema)) {
        if (omitted.has(table)) {
          database.exec(extractSqliteTableSchema(ownerSchema, table));
        }
      }
    } else {
      database.exec(ownerSchema);
    }
    if (restoreIdentity.role === "agent") {
      // Index definitions can improve without a schema-version bump. Normalize
      // derived indexes only in private staging; rows and version markers stay intact.
      repairCanonicalSqliteIndexes(database, stagedPath, ownerSchema);
    }
    validateRestoredOwner(database, stagedPath, restoreIdentity, manifest.userVersion);
    const tables: GitBackupTableResult[] = [];
    for (const [table, expected] of Object.entries(manifest.tables)) {
      const actual = await serializeGitBackupTable(database, table);
      tables.push({
        table,
        ...actual,
        ok: actual.rows === expected.rows && actual.sha256 === expected.sha256,
      });
    }
    if (tables.some((table) => !table.ok)) {
      throw new Error(`Restored Git backup does not match its table manifest: ${stagedPath}`);
    }
    database.close();
    applyPrivateModeSync(stagedPath, 0o600);
    const artifact = await hashSnapshotArtifact(stagingDirectory);
    await publishVerifiedSqliteFile({
      sourceIdentity: artifact.identity,
      sourcePath: stagedPath,
      targetPath,
      expectedContent: artifact,
      requireAtomicPublication: true,
      beforePublish: async () => await assertFreshRestoreTarget(targetPath),
      validatePublished: async (publishedPath) => {
        const published = openNodeSqliteDatabase(publishedPath, { readOnly: true });
        try {
          validateRestoredOwner(published, publishedPath, restoreIdentity, manifest.userVersion);
        } finally {
          published.close();
        }
      },
      afterPublish: (guard) => {
        guard.assertTargetMatchesExpectedContent(() =>
          assertNoSqliteSidecarsSync(targetPath, "Fresh SQLite restore path already exists"),
        );
      },
    });
    return {
      manifest,
      targetPath,
      tables,
      excludedTables: manifest.excludedTables,
      excludedConfigStateKeyPrefixes: manifest.excludedConfigStateKeyPrefixes,
    };
  } catch (error) {
    if (database?.isOpen) {
      database.close();
    }
    throw error;
  } finally {
    await fs.rm(stagingDirectory, { recursive: true, force: true }).catch(() => {
      defaultRuntime.error(
        `Warning: Git backup temporary files may remain under ${stagingDirectory}; cleanup failed: inspect and remove the directory when safe.`,
      );
    });
  }
}
