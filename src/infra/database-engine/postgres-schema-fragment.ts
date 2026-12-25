import type { PostgresSqlConnection } from "../sql-connection.js";
import {
  invalidateLocalSqliteSchemaAdmissions,
  publishSqliteDatabaseSchemaChange,
} from "../sqlite-database-admission.js";
import { stageSqliteTransactionState } from "../sqlite-post-commit.js";
import { getPostgresPhysicalFacts, publishPostgresSchemaFacts } from "./physical-facts.js";
import {
  getAdmittedPostgresSchema,
  retainPostgresSchema,
  verifyAndRecordPostgresSchema,
} from "./postgres-schema.js";

export function installPostgresSchemaFragment(db: PostgresSqlConnection, id: string): void {
  if (!db.isTransaction) {
    throw new Error("PostgreSQL schema fragments require the owner's writer transaction");
  }
  const schema = getAdmittedPostgresSchema(db);
  const facts = getPostgresPhysicalFacts(db);
  const fragment = schema?.postgresFragments?.find((item) => item.id === id);
  if (!schema || !facts || !fragment) {
    throw new Error(`PostgreSQL schema fragment ${id} requires an admitted store that declares it`);
  }
  const present = new Set(
    facts.catalog.flatMap((fact) => (fact.kind === "table" ? [fact.table] : [])),
  );
  if (fragment.tables.every((table) => present.has(table))) {
    return;
  }
  db.runTransaction(
    () => {
      // sqlite-allow-raw: Canonical first-use DDL declared by the store's schema owner.
      db.exec(fragment.sql);
      const minReader = Math.max(facts.minReader, fragment.minReader ?? 0);
      if (minReader > facts.minReader) {
        db.prepare("UPDATE openclaw_schema_meta SET min_reader = ? WHERE store = ?").run(
          minReader < facts.version ? minReader : null,
          schema.id,
        );
      }
      const after = verifyAndRecordPostgresSchema(db, facts.namespace, schema);
      invalidateLocalSqliteSchemaAdmissions(db);
      stageSqliteTransactionState(db, {
        commit: () => publishSqliteDatabaseSchemaChange(db),
      });
      retainPostgresSchema(db, schema);
      publishPostgresSchemaFacts(db, { ...facts, minReader }, after.catalog, schema);
    },
    { maintenance: true },
  );
}
