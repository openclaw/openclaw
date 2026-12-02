import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { readSqliteShmPosixLocks } from "../sqlite-posix-locks.test-support.js";
import { readBackupEngine, readBackupEngineAsync, readBackupEngines } from "./physical-store.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

function createStore(
  root: string,
  name: string,
  postgres?: { storeId: string; namespace: string },
): string {
  const source = path.join(root, name);
  using db = openNodeSqliteDatabase(source);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE evidence(value TEXT)");
  if (postgres) {
    db.exec(
      `CREATE TABLE openclaw_engine_anchor(store_id TEXT, engine TEXT, schema TEXT);
       INSERT INTO openclaw_engine_anchor VALUES ('${postgres.storeId}', 'postgres', '${postgres.namespace}')`,
    );
  }
  return source;
}

it("reuses a persistent child for repeated readBackupEngine calls while preserving live POSIX locks", () => {
  const root = directories.make("physical-store-sync-reuse-");
  const files = [
    createStore(root, "a.sqlite"),
    createStore(root, "b.sqlite", { storeId: "store-b", namespace: "ns_b" }),
    createStore(root, "c.sqlite"),
    createStore(root, "d.sqlite", { storeId: "store-d", namespace: "ns_d" }),
    createStore(root, "e.sqlite"),
  ];
  using writer = openNodeSqliteDatabase(files[0]!);
  writer.exec("BEGIN IMMEDIATE; INSERT INTO evidence VALUES ('locked')");
  const locks = () =>
    process.platform === "linux" || process.platform === "darwin"
      ? readSqliteShmPosixLocks(`${files[0]!}-shm`)
      : undefined;
  const held = locks();
  try {
    if (held) {
      expect(held.length).toBeGreaterThan(0);
    }
    // Warm the persistent child once, then batch-read all 5 stores.
    expect(readBackupEngine(files[0]!)).toEqual({ engine: "sqlite" });
    const startMs = performance.now();
    const results = readBackupEngines(files);
    const elapsedMs = performance.now() - startMs;

    expect(Object.values(results)).toEqual([
      { engine: "sqlite" },
      { engine: "postgres", storeId: "store-b", namespace: "ns_b" },
      { engine: "sqlite" },
      { engine: "postgres", storeId: "store-d", namespace: "ns_d" },
      { engine: "sqlite" },
    ]);
    expect(locks()).toEqual(held);
    // Five cold Node spawnSync startups exceed ~800ms; warm IPC reuse finishes in milliseconds.
    expect(elapsedMs).toBeLessThan(500);
  } finally {
    writer.exec("ROLLBACK");
  }
});

it("recovers cleanly after an invalid anchor error and rotates on launch env changes", () => {
  const root = directories.make("physical-store-sync-recovery-");
  const valid = createStore(root, "valid.sqlite", { storeId: "store-ok", namespace: "ns_ok" });
  const broken = path.join(root, "broken.sqlite");
  {
    using db = openNodeSqliteDatabase(broken);
    db.exec(
      "CREATE TABLE openclaw_engine_anchor(store_id TEXT, engine TEXT, schema TEXT); INSERT INTO openclaw_engine_anchor VALUES ('s', 'postgres', 'bad schema!')",
    );
  }

  expect(readBackupEngine(valid)).toEqual({
    engine: "postgres",
    storeId: "store-ok",
    namespace: "ns_ok",
  });
  expect(() => readBackupEngine(broken)).toThrow(/Invalid PostgreSQL anchor/);
  expect(readBackupEngine(valid)).toEqual({
    engine: "postgres",
    storeId: "store-ok",
    namespace: "ns_ok",
  });

  vi.stubEnv("OPENCLAW_TEST_BACKUP_ENGINE_ENV", "rotated");
  expect(readBackupEngine(valid)).toEqual({
    engine: "postgres",
    storeId: "store-ok",
    namespace: "ns_ok",
  });
});

it("reads backup engines asynchronously through the pooled child while preserving POSIX locks", async () => {
  const root = directories.make("physical-store-async-reuse-");
  const files = [
    createStore(root, "a.sqlite"),
    createStore(root, "b.sqlite", { storeId: "store-b", namespace: "ns_b" }),
    createStore(root, "c.sqlite"),
    createStore(root, "d.sqlite", { storeId: "store-d", namespace: "ns_d" }),
    createStore(root, "e.sqlite"),
  ];
  using writer = openNodeSqliteDatabase(files[0]!);
  writer.exec("BEGIN IMMEDIATE; INSERT INTO evidence VALUES ('locked')");
  const locks = () =>
    process.platform === "linux" || process.platform === "darwin"
      ? readSqliteShmPosixLocks(`${files[0]!}-shm`)
      : undefined;
  const held = locks();
  try {
    if (held) {
      expect(held.length).toBeGreaterThan(0);
    }
    await expect(readBackupEngineAsync(files[0]!)).resolves.toEqual({ engine: "sqlite" });
    const startMs = performance.now();
    const results = [];
    for (const file of files) {
      results.push(await readBackupEngineAsync(file));
    }
    const elapsedMs = performance.now() - startMs;

    expect(results).toEqual([
      { engine: "sqlite" },
      { engine: "postgres", storeId: "store-b", namespace: "ns_b" },
      { engine: "sqlite" },
      { engine: "postgres", storeId: "store-d", namespace: "ns_d" },
      { engine: "sqlite" },
    ]);
    expect(locks()).toEqual(held);
    expect(elapsedMs).toBeLessThan(500);
  } finally {
    writer.exec("ROLLBACK");
  }
});
