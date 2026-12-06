import { channel } from "node:diagnostics_channel";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { emitChildProcessSpawnSample } from "../../process/spawn-diagnostics.js";
import { onDiagnosticEvent, setDiagnosticsEnabledForProcess } from "../diagnostic-events.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { readSqliteShmPosixLocks } from "../sqlite-posix-locks.test-support.js";
import { cleanupSnapshotOperations } from "../sqlite-readonly-location-cleanup.js";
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
    const results = await Promise.all(files.map((file) => readBackupEngineAsync(file)));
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

it.each([
  [undefined, true],
  ["0", false],
] as const)(
  "applies Linux OOM preference unless opted out (%s) and counts admitted sync relay spawns",
  async (optOut, adjusted) => {
    await cleanupSnapshotOperations();
    const root = directories.make("physical-store-oom-");
    const store = createStore(root, "a.sqlite");
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const write = vi.spyOn(fs.promises, "writeFile").mockResolvedValue();
    const syncWrite = vi.spyOn(fs, "writeFileSync");
    if (optOut === undefined) {
      vi.stubEnv("OPENCLAW_CHILD_OOM_SCORE_ADJ", undefined);
    } else {
      vi.stubEnv("OPENCLAW_CHILD_OOM_SCORE_ADJ", optOut);
    }
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const events: unknown[] = [];
    const stop = onDiagnosticEvent((event) => {
      if (event.type === "diagnostic.child_process.spawn") {
        events.push(event);
      }
    });
    try {
      setDiagnosticsEnabledForProcess(false);
      emitChildProcessSpawnSample();
      setDiagnosticsEnabledForProcess(true);

      // Two consecutive reads share one persistent child: 1 spawn event and 1 OOM write when enabled.
      expect(readBackupEngine(store)).toEqual({ engine: "sqlite" });
      expect(readBackupEngine(store)).toEqual({ engine: "sqlite" });

      const oomWrites = write.mock.calls.filter(
        ([file]) => typeof file === "string" && file.endsWith("/oom_score_adj"),
      );
      if (adjusted) {
        expect(oomWrites).toHaveLength(1);
        expect(oomWrites[0]).toEqual([
          expect.stringMatching(/^\/proc\/\d+\/oom_score_adj$/),
          "1000",
        ]);
      } else {
        expect(oomWrites).toEqual([]);
      }
      expect(syncWrite).not.toHaveBeenCalled();

      now = 60_000;
      emitChildProcessSpawnSample();
      expect(events).toEqual([
        expect.objectContaining({
          family: "node",
          operation: "sqlite.session.native",
          count: 1,
        }),
      ]);
    } finally {
      stop();
      setDiagnosticsEnabledForProcess(false);
      emitChildProcessSpawnSample();
      clock.mockRestore();
      write.mockRestore();
      syncWrite.mockRestore();
      platform.mockRestore();
    }
  },
);

it("retires an idle sync relay under critical memory pressure while active reads still settle", async () => {
  await cleanupSnapshotOperations();
  const root = directories.make("physical-store-pressure-");
  const store = createStore(root, "a.sqlite");
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const events: Array<{ operation?: string; count?: number }> = [];
  const stop = onDiagnosticEvent((event) => {
    if (event.type === "diagnostic.child_process.spawn") {
      events.push(event as { operation?: string; count?: number });
    }
  });
  const sampleSpawns = () => {
    now += 60_000;
    events.length = 0;
    emitChildProcessSpawnSample();
    return events
      .filter((event) => event.operation === "sqlite.session.native")
      .reduce((sum, event) => sum + (event.count ?? 0), 0);
  };
  try {
    setDiagnosticsEnabledForProcess(false);
    emitChildProcessSpawnSample();
    setDiagnosticsEnabledForProcess(true);

    // Cold read spawns one child; warm read reuses it (0 additional spawns).
    expect(readBackupEngine(store)).toEqual({ engine: "sqlite" });
    expect(sampleSpawns()).toBe(1);
    expect(readBackupEngine(store)).toEqual({ engine: "sqlite" });
    // Moderate pressure within the 1s grace preserves the warm relay.
    channel("openclaw.memory.critical").publish(false);
    expect(readBackupEngine(store)).toEqual({ engine: "sqlite" });
    expect(sampleSpawns()).toBe(0);

    // Critical pressure retires the idle relay immediately even at 0ms idle; next read spawns a fresh child.
    expect(readBackupEngine(store)).toEqual({ engine: "sqlite" });
    channel("openclaw.memory.critical").publish(true);
    expect(readBackupEngine(store)).toEqual({ engine: "sqlite" });
    expect(sampleSpawns()).toBe(1);

    // Critical pressure published during an active async read does not cancel it.
    const inFlight = readBackupEngineAsync(store);
    channel("openclaw.memory.critical").publish(true);
    await expect(inFlight).resolves.toEqual({ engine: "sqlite" });
  } finally {
    stop();
    setDiagnosticsEnabledForProcess(false);
    emitChildProcessSpawnSample();
    clock.mockRestore();
  }
});
