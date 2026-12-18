import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { STATE_SCHEMA_MIGRATION_DESCRIPTIONS } from "./openclaw-state-db-contract.js";
import { STATE_SCHEMA_MIGRATION_READ_TABLES } from "./openclaw-state-db-schema-repair.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

it("declares a read-contract table set for every shared-state migration", () => {
  expect(Object.keys(STATE_SCHEMA_MIGRATION_READ_TABLES).toSorted()).toEqual(
    Object.keys(STATE_SCHEMA_MIGRATION_DESCRIPTIONS).toSorted(),
  );
});

it("includes every canonical table in the STRICT migration's read contract", () => {
  using db = new DatabaseSync(":memory:");
  db.exec(OPENCLAW_STATE_SCHEMA_SQL);
  const canonicalTables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'")
    .all()
    .map(({ name }) => name);
  const strictTables = STATE_SCHEMA_MIGRATION_READ_TABLES["strict-tables-v3"];
  expect(strictTables).toHaveLength(canonicalTables.length);
  expect(new Set(strictTables)).toEqual(new Set(canonicalTables));
  expect(STATE_SCHEMA_MIGRATION_READ_TABLES["strict-tables-v3"]).toBe(strictTables);
});
