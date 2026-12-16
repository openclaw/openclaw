import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { STATE_SCHEMA_MIGRATION_DESCRIPTIONS } from "./openclaw-state-db-contract.js";
import { STATE_SCHEMA_MIGRATION_READ_TABLES } from "./openclaw-state-db-schema-repair.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("reads an admitted registry without enumerating the canonical schema on cold import", async () => {
  vi.resetModules();
  const schemaContract = await import("../infra/sqlite-schema-contract.js");
  using split = vi.spyOn(String.prototype, "split");
  using tableNames = vi.spyOn(schemaContract, "getCanonicalSqliteTableNames");
  const schemaLineSplits = () =>
    split.mock.calls.filter(
      ([separator], index) =>
        separator === "\n" && split.mock.contexts[index] === OPENCLAW_STATE_SCHEMA_SQL,
    ).length;
  const { readRegisteredAgentDatabaseRows } = await import("./openclaw-agent-db-registry.read.js");
  const coldSplits = schemaLineSplits();
  const coldEnumerations = tableNames.mock.calls.length;

  const { openOpenClawStateDatabase, closeOpenClawStateDatabaseForTest } =
    await import("./openclaw-state-db.js");
  const { getStateRuntimeSchemaAdmission } = await import("./openclaw-state-db-admission.js");
  const { runSqliteReadOperationSync } = await import("../infra/sqlite-schema-facts.js");
  const stateDir = tempDirs.make("openclaw-registry-cold-");
  const pathname = path.join(stateDir, "state", "openclaw.sqlite");
  const options = { path: pathname, env: { OPENCLAW_STATE_DIR: stateDir } };
  try {
    openOpenClawStateDatabase(options);
    closeOpenClawStateDatabaseForTest();
    const { db } = openOpenClawStateDatabase(options);
    db.exec(`INSERT INTO agent_databases (agent_id, path, schema_version, last_seen_at, size_bytes)
      VALUES ('worker', 'agent.sqlite', 1, 10, NULL)`);
    // Schema initialization legitimately uses the DDL. Measure the reader import and its query.
    split.mockClear();
    tableNames.mockClear();
    const rows = runSqliteReadOperationSync(db, () => {
      expect(getStateRuntimeSchemaAdmission(db)).toEqual({ startupReady: true });
      return readRegisteredAgentDatabaseRows(db, pathname, false);
    });
    expect(rows).toMatchObject([{ agentId: "worker", schemaVersion: 1, lastSeenAt: 10 }]);
    expect(coldSplits + schemaLineSplits()).toBe(0);
    expect(coldEnumerations).toBe(0);
    expect(tableNames).not.toHaveBeenCalledWith(OPENCLAW_STATE_SCHEMA_SQL);
  } finally {
    closeOpenClawStateDatabaseForTest();
  }
});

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
  expect(strictTables.toSorted()).toEqual(canonicalTables.toSorted());
  expect(STATE_SCHEMA_MIGRATION_READ_TABLES["strict-tables-v3"]).toBe(strictTables);
});
