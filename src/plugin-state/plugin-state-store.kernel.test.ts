import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { expect, it } from "vitest";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { explainQueryPlan, observeQueries } from "../test-utils/sqlite-query-plan.test-support.js";
import type { PluginStateOperationInput } from "./plugin-state-operation-contract.js";
import { executePluginStateOperation } from "./plugin-state-operation.kernel.js";
import {
  deleteExpiredPluginStateEntries,
  selectPluginStateEntry,
  upsertPluginStateEntry,
} from "./plugin-state-store.kernel.js";
import type { PluginStateOperationTransaction } from "./plugin-state-store.types.js";

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE plugin_state_entries (
    plugin_id TEXT NOT NULL, namespace TEXT NOT NULL, entry_key TEXT NOT NULL,
    value_json TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER,
    PRIMARY KEY (plugin_id, namespace, entry_key)
  ) STRICT`);
  return db;
}

function operation(
  db: DatabaseSync,
  namespaces: string[],
  maxEntries: number,
  evictOldest?: number,
) {
  const input: PluginStateOperationInput = {
    module: {
      modulePath: import.meta.filename,
      boundaryRoot: import.meta.dirname,
      origin: "bundled",
      pluginId: "fixture",
    },
    exportName: "fixture",
    stores: namespaces.map((namespace, index) => ({
      pluginId: "fixture",
      namespace,
      maxEntries,
      overflowPolicy: index === evictOldest ? "evict-oldest" : "reject-new",
      defaultTtlMs: undefined,
    })),
    writeStores: namespaces.map((_, index) => index),
    command: { type: "fixture", input: null },
    receiptId: "fixture",
  };
  return (run: (tx: PluginStateOperationTransaction) => unknown) =>
    runSqliteImmediateTransactionSync(db, () =>
      executePluginStateOperation({ db, path: ":memory:" }, input, (_command, tx) => run(tx)),
    );
}

it("checks companion authority and rolls back capacity eviction with its dependent row", () => {
  using db = database();
  const run = operation(db, ["primary", "companion"], 1, 0);
  run((tx) => {
    expect(() => tx.set(0, "first", 1, { evictSameKeysFrom: 2 })).toThrow(/no authority/);
    tx.set(0, "first", 1);
    tx.set(1, "first", 2);
  });
  expect(() =>
    run((tx) => {
      tx.set(0, "second", 3, { evictSameKeysFrom: 1 });
      expect(tx.lookup(1, "first")).toBeUndefined();
      throw new Error("later write failed");
    }),
  ).toThrow("later write failed");
  run((tx) => {
    expect(tx.lookup(0, "first")).toBe(1);
    expect(tx.lookup(1, "first")).toBe(2);
    expect(tx.lookup(0, "second")).toBeUndefined();
  });
});

it("refuses NUL plugin keys before PostgreSQL reads or writes", () => {
  using db = new DatabaseSync(":memory:");
  Object.defineProperty(db, Symbol.for("openclaw.postgres-sync-connection"), { value: true });
  const scope = { pluginId: "test", namespace: "test", key: "nul\0tail" };
  for (const run of [
    () => selectPluginStateEntry(db, { ...scope, now: 1 }),
    () =>
      upsertPluginStateEntry(db, {
        plugin_id: scope.pluginId,
        namespace: scope.namespace,
        entry_key: scope.key,
        value_json: "{}",
        created_at: 1,
        expires_at: null,
      }),
  ]) {
    expect(run).toThrow(
      expect.objectContaining({
        code: "PLUGIN_STATE_INVALID_INPUT",
        message: "PostgreSQL plugin state keys cannot contain NUL characters.",
      }),
    );
  }
});

it.each([
  { scanned: false, expiredCount: 1 },
  { scanned: true, expiredCount: 1 },
  { scanned: false, expiredCount: 1_025 },
])(
  "preserves cleanup, capacity, and read-own-write ($scanned, $expiredCount expired)",
  ({ scanned, expiredCount }) => {
    using db = database();
    db.exec(`INSERT INTO plugin_state_entries VALUES
    ('fixture', 'bounded', 'live', '1', 1, NULL),
    ('fixture', 'bounded', 'removed', '2', 2, NULL),
    ('fixture', 'bounded', 'expired', '3', 3, 1);`);
    const insert = db.prepare(
      "INSERT INTO plugin_state_entries VALUES ('fixture', 'bounded', ?, '0', 3, 1)",
    );
    for (let index = 1; index < expiredCount; index++) {
      insert.run(`expired-${index}`);
    }
    const run = operation(db, ["bounded"], 2);
    const result = run((tx) => {
      if (scanned) {
        tx.entries(0);
      }
      tx.delete(0, "removed");
      tx.set(0, "live", 4);
      tx.set(0, "new", 5);
      return tx.entries(0);
    });
    expect(result.value).toEqual([
      expect.objectContaining({ key: "live", value: 4 }),
      expect.objectContaining({ key: "new", value: 5 }),
    ]);
    expect(
      db.prepare("SELECT entry_key FROM plugin_state_entries ORDER BY entry_key").all(),
    ).toEqual([{ entry_key: "live" }, { entry_key: "new" }]);
    expect(() =>
      run((tx) => {
        tx.set(0, "over-capacity", 6);
      }),
    ).toThrow(/reached its 2-row limit/);
  },
);

it.each([1, 4, 5])(
  "preserves namespace limits and rollback across retention batch sizes (%i scopes)",
  (scopeCount) => {
    using db = database();
    const namespaces = Array.from({ length: scopeCount }, (_, index) => `scope-${index}`);
    const seed = db.prepare("INSERT INTO plugin_state_entries VALUES ('fixture', ?, ?, '0', 1, ?)");
    for (const namespace of namespaces) {
      seed.run(namespace, "live", null);
      seed.run(namespace, "expired", 1);
    }
    const run = operation(db, namespaces, 1);
    run((tx) => {
      tx.set(0, "live", 1);
      for (let index = 1; index < scopeCount; index++) {
        expect(tx.lookup(index, "live")).toBe(0);
        expect(tx.delete(index, "live")).toBe(true);
        tx.set(index, "replacement", index);
        expect(tx.lookup(index, "replacement")).toBe(index);
      }
      expect(() => tx.set(0, "over-capacity", 2)).toThrow(/1-row limit/);
      expect(tx.lookup(0, "live")).toBe(1);
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM plugin_state_entries").get()).toEqual({
      count: scopeCount,
    });
    expect(() =>
      run((tx) => {
        tx.set(0, "live", 99);
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(
      db.prepare("SELECT value_json FROM plugin_state_entries WHERE namespace=?").get("scope-0"),
    ).toEqual({ value_json: "1" });
  },
);

it.each([false, true])(
  "isolates a scanned write from delete-only and unused siblings (scanned=%s)",
  (scanned) => {
    using db = database();
    db.exec(
      "INSERT INTO plugin_state_entries VALUES ('fixture', 'other', 'removed', '0', 1, NULL)",
    );
    const run = operation(db, ["written", "other", "unused"], 1);
    run((tx) => {
      if (scanned) {
        tx.entries(0);
      }
      tx.set(0, "new", 1);
      expect(tx.delete(1, "removed")).toBe(true);
      expect(tx.lookup(0, "new")).toBe(1);
    });
    expect(db.prepare("SELECT namespace FROM plugin_state_entries").all()).toEqual([
      { namespace: "written" },
    ]);
  },
);

it("deletes only the scoped expired rows when an unrelated namespace is expired", () => {
  using db = database();
  db.exec(`INSERT INTO plugin_state_entries VALUES
    ('plugin', 'scoped', 'live', '1', 1, NULL),
    ('plugin', 'scoped', 'future', '1', 1, 9_000),
    ('plugin', 'scoped', 'stale-a', '1', 1, 5),
    ('plugin', 'scoped', 'stale-b', '1', 1, 6),
    ('other-plugin', 'scoped', 'sibling-stale', '1', 1, 5),
    ('unrelated', 'other', 'dead', '1', 1, 5)`);
  const deleted = deleteExpiredPluginStateEntries(db, 100, {
    pluginId: "plugin",
    namespace: "scoped",
  });
  expect(deleted).toBe(2);
  expect(db.prepare("SELECT entry_key FROM plugin_state_entries ORDER BY entry_key").all()).toEqual(
    [
      { entry_key: "dead" },
      { entry_key: "future" },
      { entry_key: "live" },
      { entry_key: "sibling-stale" },
    ],
  );
});

it("deletes nothing and preserves every row when the scope has no expired entries", () => {
  using db = database();
  db.exec(`INSERT INTO plugin_state_entries VALUES
    ('plugin', 'scoped', 'live', '1', 1, NULL),
    ('plugin', 'scoped', 'future', '1', 1, 9_000),
    ('unrelated', 'other', 'dead', '1', 1, 5)`);
  // The global expiry probe sees the unrelated row, but the scoped delete must touch nothing.
  expect(
    deleteExpiredPluginStateEntries(db, 100, { pluginId: "plugin", namespace: "scoped" }),
  ).toBe(0);
  expect(db.prepare("SELECT entry_key FROM plugin_state_entries ORDER BY entry_key").all()).toEqual(
    [{ entry_key: "dead" }, { entry_key: "future" }, { entry_key: "live" }],
  );
});

it("deletes expired rows by primary key without rescanning the shared table", () => {
  using db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../state/openclaw-state-schema.sql", import.meta.url), "utf8"));
  const insert = db.prepare("INSERT INTO plugin_state_entries VALUES (?, ?, ?, '0', ?, ?)");
  db.exec("BEGIN");
  // The written scope plugin1/ns1 holds only live and future rows; only an unrelated namespace is expired.
  insert.run("plugin1", "ns1", "live", 1, null);
  insert.run("plugin1", "ns1", "future", 1, 9_000);
  insert.run("unrelated", "any", "dead", 1, 5);
  for (let index = 0; index < 500; index++) {
    insert.run(`plugin-${index % 25}`, `ns-${index % 9}`, `key-${index}`, index, null);
  }
  db.exec("COMMIT");

  const deletes: { sql: string; params: SQLInputValue[] }[] = [];
  let deleted: number;
  {
    using _ = observeQueries(/delete\s+from\s+"?plugin_state_entries"?/iu, (sql, params) =>
      deletes.push({ sql, params }),
    );
    deleted = deleteExpiredPluginStateEntries(db, 100, { pluginId: "plugin1", namespace: "ns1" });
  }

  // The unrelated expired row fires the probe, but the scoped delete still runs and touches nothing.
  expect(deleted).toBe(0);
  expect(deletes).toHaveLength(1);
  const deleteSql = deletes[0]!.sql;
  // The old shape matched a (plugin_id, namespace, entry_key) tuple against a subquery that re-derived
  // the same columns; on SQLite 3.55 that pushed the outer DELETE into a full scan of the shared table.
  expect(deleteSql).not.toMatch(
    /\(\s*"?plugin_id"?\s*,\s*"?namespace"?\s*,\s*"?entry_key"?\s*\)\s+in\b/iu,
  );
  expect(deleteSql).toMatch(/"plugin_id"\s*=\s*\?/iu);
  expect(deleteSql).toMatch(/"namespace"\s*=\s*\?/iu);
  const plan = explainQueryPlan(db, deleteSql, deletes[0]!.params);
  expect(plan).not.toMatch(/^SCAN /mu);
  expect(plan).toContain(
    "SEARCH plugin_state_entries USING COVERING INDEX sqlite_autoindex_plugin_state_entries_1 (plugin_id=? AND namespace=? AND entry_key=?)",
  );
  expect(db.prepare("SELECT entry_key FROM plugin_state_entries ORDER BY entry_key").all()).toEqual(
    expect.arrayContaining([{ entry_key: "live" }, { entry_key: "future" }, { entry_key: "dead" }]),
  );
});
