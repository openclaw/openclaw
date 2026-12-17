import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  runSqliteImmediateTransactionSync,
  tableExists,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";

type SchemaStep = { version: number; apply: (db: DatabaseSync) => void };
export type KnowledgeSchema = {
  store: "state" | "registry";
  steps: readonly SchemaStep[];
  detect: (db: DatabaseSync) => number | undefined;
};

type SchemaTables = { knowledge_schema: { store: string; version: number } };

export class UnrecognizedSchema extends Error {}

function stampedVersion(db: DatabaseSync, store: string): number | undefined {
  if (!tableExists(db, "knowledge_schema")) {
    return undefined;
  }
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<SchemaTables>(db)
      .selectFrom("knowledge_schema")
      .select("version")
      .where("store", "=", store),
  );
  return row?.version;
}

export function isKnowledgeSchemaCurrent(db: DatabaseSync, schema: KnowledgeSchema): boolean {
  return stampedVersion(db, schema.store) === schema.steps.at(-1)!.version;
}

export function ensureKnowledgeSchema(db: DatabaseSync, schema: KnowledgeSchema): void {
  const latest = schema.steps.at(-1)!.version;
  const current = stampedVersion(db, schema.store);
  if (current === latest) {
    return;
  }
  if (current !== undefined && current > latest) {
    throw new UnrecognizedSchema(`Knowledge ${schema.store} database uses a newer schema.`);
  }
  runSqliteImmediateTransactionSync(
    db,
    () => {
      const version = stampedVersion(db, schema.store) ?? schema.detect(db);
      if (version === undefined || version > latest) {
        throw new UnrecognizedSchema(`Not a recognized Knowledge ${schema.store} database.`);
      }
      for (const step of schema.steps) {
        if (step.version > version) {
          step.apply(db);
        }
      }
      db.exec(
        "CREATE TABLE IF NOT EXISTS knowledge_schema (store TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT",
      );
      executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<SchemaTables>(db)
          .insertInto("knowledge_schema")
          .values({ store: schema.store, version: latest })
          .onConflict((oc) => oc.column("store").doUpdateSet({ version: latest })),
      );
    },
    { operationLabel: `knowledge.schema.${schema.store}` },
  );
}
