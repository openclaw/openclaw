import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import {
  assertSqliteIntegrity,
  assertSqliteTableIntegrity,
  classifySqliteFtsIntegrityFindings,
  isTerminalSqliteIntegrityError,
  readSqliteIntegrityFindings,
  sqliteIntegrityCheckSteps,
  type SqliteIntegrityCheckOptions,
  type SqliteIntegrityDiagnostics,
  type SqliteIntegrityOperation,
} from "./sqlite-integrity.js";
import { runSqliteSchemaReadSnapshotSync } from "./sqlite-pinned-read-snapshot.js";
import { readSqliteSchemaObjects } from "./sqlite-schema-admission.js";
import {
  createSqliteTableContractReader,
  getCanonicalSqliteNamedIndexContracts,
  getCanonicalSqliteTableNames,
  hasCanonicalSqliteSchemaFingerprint,
  type CanonicalSqliteNamedIndexContract,
  type SqliteSchemaSource,
  type SqliteTableContractReader,
} from "./sqlite-schema-contract.js";
import { isSqliteSchemaMismatchError, SqliteSchemaMismatchError } from "./sqlite-schema-issues.js";
import { quoteSqliteIdentifier } from "./sqlite-schema-sql.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";

const SQLITE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;

type DeferredForeignKeyMismatch = { error: Error; parentTable: string };

type RepairCanonicalSqliteIndexesOptions = {
  allowMissingColumns?: boolean;
  nonUniqueOnly?: boolean;
  validateAfterRepair?: () => void;
  validateUnchanged?: (readTable?: SqliteTableContractReader) => void;
  integrity?: SqliteIntegrityCheckOptions;
  /** Checks tables whose indexes were rebuilt; set only when the caller requested a check. */
  checkRebuiltTables?: boolean;
  deferredForeignKeyMismatch?: DeferredForeignKeyMismatch;
};

function foreignKeyMismatch(error: unknown): DeferredForeignKeyMismatch | undefined {
  if (
    !(error instanceof Error) ||
    error.name !== "SqliteIntegrityError" ||
    !error.message.startsWith("SQLite foreign_key_check failed for ") ||
    !(error.cause instanceof Error) ||
    !("code" in error.cause) ||
    error.cause.code !== "ERR_SQLITE_ERROR"
  ) {
    return undefined;
  }
  const match =
    /^foreign key mismatch - "[A-Za-z_][A-Za-z0-9_]*" referencing "([A-Za-z_][A-Za-z0-9_]*)"$/u.exec(
      error.cause.message,
    );
  return match?.[1] ? { error, parentTable: match[1] } : undefined;
}

export function* verifyAndRepairCanonicalSqliteIndexSteps(
  db: DatabaseSync,
  databaseLabel: string,
  schemaSql: SqliteSchemaSource,
  options: RepairCanonicalSqliteIndexesOptions & {
    diagnostics?: SqliteIntegrityDiagnostics;
    reuseIntegrity?: boolean;
  } = {},
): SqliteIntegrityOperation<string[]> {
  const { diagnostics, reuseIntegrity, integrity, ...repairOptions } = options;
  let deferredForeignKeyMismatch: DeferredForeignKeyMismatch | undefined;
  if (reuseIntegrity) {
    if (diagnostics) {
      diagnostics.integrityGateOutcome = "cached";
    }
  } else if (integrity) {
    try {
      yield* sqliteIntegrityCheckSteps(db, databaseLabel, diagnostics, integrity);
    } catch (error) {
      deferredForeignKeyMismatch = foreignKeyMismatch(error);
      if (!deferredForeignKeyMismatch) {
        throw error;
      }
    }
  }

  const indexesStartedAt = performance.now();
  const repairedIndexes = repairCanonicalSqliteIndexes(db, databaseLabel, schemaSql, {
    ...repairOptions,
    checkRebuiltTables: integrity !== undefined,
    deferredForeignKeyMismatch,
  });
  if (diagnostics) {
    diagnostics.canonicalIndexMs = Math.floor(performance.now() - indexesStartedAt);
    diagnostics.repairedIndexCount = repairedIndexes.length;
    if (deferredForeignKeyMismatch) {
      diagnostics.integrityGateOutcome = "healthy";
    }
  }
  return repairedIndexes;
}

export function findCanonicalSqliteIndexDrift(
  schemaSql: SqliteSchemaSource,
  databaseLabel: string,
  readTable: SqliteTableContractReader,
): CanonicalSqliteNamedIndexContract[] {
  if (hasCanonicalSqliteSchemaFingerprint(schemaSql, readTable)) {
    return [];
  }
  const drifted: CanonicalSqliteNamedIndexContract[] = [];
  const indexesByTable = new Map<string, CanonicalSqliteNamedIndexContract[]>();
  for (const index of getCanonicalSqliteNamedIndexContracts(schemaSql)) {
    assertSqliteIdentifier(index.name);
    assertSqliteIdentifier(index.tableName);
    const tableIndexes = indexesByTable.get(index.tableName) ?? [];
    tableIndexes.push(index);
    indexesByTable.set(index.tableName, tableIndexes);
  }
  for (const tableName of getCanonicalSqliteTableNames(schemaSql)) {
    assertSqliteIdentifier(tableName);
    const table = readTable(tableName);
    if (!table) {
      continue;
    }
    const tableIndexes = indexesByTable.get(tableName) ?? [];
    const canonicalIndexNames = new Set(tableIndexes.map((index) => index.name));
    const actualIndexes = table.indexes;
    const unexpected = actualIndexes.find(
      (index) =>
        index.unique === 1 &&
        index.origin === "c" &&
        index.name !== null &&
        !canonicalIndexNames.has(index.name),
    );
    if (unexpected) {
      throw new SqliteSchemaMismatchError(
        `SQLite schema is incomplete or noncanonical for ${databaseLabel}: unexpected unique index ${unexpected.name}`,
      );
    }
    for (const index of tableIndexes) {
      const actual = actualIndexes.find((candidate) => candidate.name === index.name);
      if (JSON.stringify(actual) !== JSON.stringify(index.fingerprint)) {
        drifted.push(index);
      }
    }
  }
  return drifted;
}

export function repairCanonicalSqliteIndexes(
  db: DatabaseSync,
  databaseLabel: string,
  schemaSql: SqliteSchemaSource,
  options: RepairCanonicalSqliteIndexesOptions = {},
): string[] {
  const repairIndexes = new Set<CanonicalSqliteNamedIndexContract>();
  let deferredForeignKeyMismatch = options.deferredForeignKeyMismatch;
  runSqliteSchemaReadSnapshotSync(db, () => {
    const readTable = createSqliteTableContractReader(db);
    for (const index of findCanonicalSqliteIndexDrift(schemaSql, databaseLabel, readTable)) {
      const actual = readTable(index.tableName)?.indexes.find(
        (candidate) => candidate.name === index.name,
      );
      if (options.nonUniqueOnly && (index.unique || actual?.unique === 1)) {
        throw new SqliteSchemaMismatchError(
          `Canonical unique index ${index.name} requires full admission`,
        );
      }
      repairIndexes.add(index);
    }

    if (options.integrity) {
      try {
        assertSqliteIntegrity(db, databaseLabel, options.integrity);
      } catch (error) {
        deferredForeignKeyMismatch = foreignKeyMismatch(error);
        if (!deferredForeignKeyMismatch) {
          throw error;
        }
      }
    }
    if (
      deferredForeignKeyMismatch &&
      ![...repairIndexes].some(
        (index) => index.unique && index.tableName === deferredForeignKeyMismatch?.parentTable,
      )
    ) {
      throw deferredForeignKeyMismatch.error;
    }
    if (repairIndexes.size === 0) {
      options.validateUnchanged?.(readTable);
    }
  });
  if (repairIndexes.size === 0) {
    return [];
  }

  const savepoint = "repair_canonical_indexes";
  let activeIndex: CanonicalSqliteNamedIndexContract | undefined;
  db.exec(`SAVEPOINT ${savepoint};`);
  try {
    for (const index of repairIndexes) {
      activeIndex = index;
      db.exec("SAVEPOINT repair_canonical_index;");
      try {
        db.exec(`DROP INDEX IF EXISTS main.${index.name};`);
        const create = index.unique ? "CREATE UNIQUE INDEX" : "CREATE INDEX";
        db.exec(`${create} main.${index.name} ${index.definition};`);
      } catch (error) {
        db.exec("ROLLBACK TO SAVEPOINT repair_canonical_index;");
        if (options.allowMissingColumns && isMissingColumnError(error)) {
          repairIndexes.delete(index);
          continue;
        }
        throw error;
      } finally {
        db.exec("RELEASE SAVEPOINT repair_canonical_index;");
      }
    }
    if (repairIndexes.size === 0) {
      if (deferredForeignKeyMismatch) {
        throw deferredForeignKeyMismatch.error;
      }
      options.validateUnchanged?.();
      db.exec(`RELEASE SAVEPOINT ${savepoint};`);
      return [];
    }
    if (options.integrity || options.checkRebuiltTables) {
      for (const table of new Set([...repairIndexes].map((index) => index.tableName))) {
        assertSqliteTableIntegrity(db, databaseLabel, table);
      }
    }
    options.validateAfterRepair?.();
    if (deferredForeignKeyMismatch) {
      assertSqliteIntegrity(db, databaseLabel, { ...options.integrity, schemaOnly: undefined });
    }
    db.exec(`RELEASE SAVEPOINT ${savepoint};`);
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
    } finally {
      db.exec(`RELEASE SAVEPOINT ${savepoint};`);
    }
    if (
      isSqliteSchemaMismatchError(error) ||
      (error instanceof Error && isTerminalSqliteIntegrityError(error))
    ) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    if (options.nonUniqueOnly && isMissingColumnError(error)) {
      throw new SqliteSchemaMismatchError(detail, { cause: error });
    }
    throw new Error(
      `SQLite canonical index ${activeIndex?.name ?? "repair"} failed for ${databaseLabel}: ${detail}`,
      { cause: error },
    );
  }
  return [...repairIndexes].map((index) => index.name).toSorted();
}

type SqliteIndexCorruptionPlan = {
  indexes: string[];
  fts: boolean;
  all?: boolean;
};

type IndexCorruptionInspectionOptions = {
  ftsSchemas?: readonly string[];
  ftsOnly?: boolean;
  /** Recovery only: on page damage, rebuild every index instead of refusing. */
  allowStructuralDamage?: boolean;
};

export function inspectSqliteIndexCorruption(
  database: DatabaseSync,
  pathname: string,
  options: IndexCorruptionInspectionOptions,
): SqliteIndexCorruptionPlan {
  return runSqliteSchemaReadSnapshotSync(database, () => {
    const names = new Set<string>();
    const findings = readSqliteIntegrityFindings(database);
    const ftsTables = classifySqliteFtsIntegrityFindings(
      database,
      findings,
      options.ftsSchemas ?? [],
    );
    if (options.ftsOnly && !ftsTables) {
      throw new Error("Startup repair requires only canonical FTS integrity findings");
    }
    let all = false;
    for (const finding of ftsTables ? [] : findings) {
      if (finding === "ok") {
        continue;
      }
      const match =
        typeof finding === "string"
          ? /^(?:row \d+ missing from index|wrong # of entries in index|non-unique entry in index) (.+)$/u.exec(
              finding,
            )
          : null;
      const name = match?.[1];
      if (name) {
        names.add(name);
      } else if (options.allowStructuralDamage) {
        all = true;
      } else {
        throw new Error(`Unrecognized SQLite integrity finding: ${String(finding)}`);
      }
    }
    const tables = new Set<string>();
    if (all) {
      // Findings do not name every damaged index.
      for (const row of readSqliteSchemaObjects(database)) {
        if (row.type === "index") {
          names.add(String(row.name));
        }
      }
    }
    for (const name of names) {
      const index = database
        .prepare("SELECT tbl_name FROM main.sqlite_schema WHERE type = 'index' AND name = ?")
        .get(name);
      if (typeof index?.tbl_name !== "string") {
        throw new Error(`SQLite index repair refused unknown index ${name} for ${pathname}.`);
      }
      tables.add(index.tbl_name);
    }
    for (const table of tables) {
      const statement = database.prepare(
        `SELECT * FROM main.${quoteSqliteIdentifier(table)} NOT INDEXED`,
      );
      statement.setReadBigInts(true);
      const rows = statement.iterate();
      while (!rows.next().done) {}
    }
    return {
      indexes: ftsTables ?? (all ? ["all"] : [...names].toSorted()),
      fts: ftsTables !== undefined,
      all,
    };
  });
}

function runIndexCorruptionRepair(
  database: DatabaseSync,
  pathname: string,
  inspect: () => SqliteIndexCorruptionPlan,
  options: { backup: () => void; assertCurrent: () => void },
): string[] {
  let repaired: string[] = [];
  return runSqliteImmediateTransactionSync(
    database,
    () => {
      const plan = inspect();
      if (plan.indexes.length === 0) {
        return [];
      }
      options.backup();
      repaired = plan.indexes;
      if (plan.all) {
        database.exec("REINDEX;");
      }
      for (const name of plan.all ? [] : repaired) {
        const identifier = quoteSqliteIdentifier(name);
        database.exec(
          plan.fts
            ? `INSERT INTO main.${identifier}(${identifier}) VALUES('rebuild')`
            : `REINDEX main.${identifier}`,
        );
      }
      assertSqliteIntegrity(database, pathname);
      return repaired;
    },
    {
      databaseLabel: pathname,
      operationLabel: "sqlite.index-corruption-repair",
      withCommit: (commit) => {
        if (repaired.length > 0) {
          options.assertCurrent();
        }
        commit();
      },
    },
  );
}

export function applySqliteIndexCorruptionRepair(
  database: DatabaseSync,
  pathname: string,
  plan: SqliteIndexCorruptionPlan,
  assertCurrent: () => void,
): string[] {
  return runIndexCorruptionRepair(
    database,
    pathname,
    () => {
      assertCurrent();
      return plan;
    },
    { backup: () => {}, assertCurrent },
  );
}

export function repairSqliteIndexCorruption(
  database: DatabaseSync,
  pathname: string,
  options: IndexCorruptionInspectionOptions & { backup: () => void; assertCurrent: () => void },
): string[] {
  return runIndexCorruptionRepair(
    database,
    pathname,
    () => inspectSqliteIndexCorruption(database, pathname, options),
    options,
  );
}

function assertSqliteIdentifier(identifier: string): void {
  if (!SQLITE_IDENTIFIER_PATTERN.test(identifier)) {
    throw new Error(`invalid SQLite identifier: ${identifier}`);
  }
}

function isMissingColumnError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as NodeJS.ErrnoException).code === "ERR_SQLITE_ERROR" &&
    /^no such column:/iu.test(error.message)
  );
}
