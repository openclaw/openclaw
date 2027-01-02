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
import { runSqliteReadOnlySyncBridge } from "../sqlite-readonly-sync-bridge.js";
import { SQLITE_READONLY_SESSION_READY_ARG } from "../sqlite-readonly-worker-protocol.js";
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

function startSpawnCounter(operation: string) {
  let now = performance.now();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const events: Array<{ operation?: string; count?: number }> = [];
  const stop = onDiagnosticEvent((event) => {
    if (event.type === "diagnostic.child_process.spawn") {
      events.push(event as { operation?: string; count?: number });
    }
  });
  setDiagnosticsEnabledForProcess(false);
  emitChildProcessSpawnSample();
  setDiagnosticsEnabledForProcess(true);
  return {
    sample: () => {
      now += 60_000;
      events.length = 0;
      emitChildProcessSpawnSample();
      return events
        .filter((event) => event.operation === operation)
        .reduce((sum, event) => sum + (event.count ?? 0), 0);
    },
    dispose: () => {
      stop();
      setDiagnosticsEnabledForProcess(false);
      emitChildProcessSpawnSample();
      clock.mockRestore();
    },
  };
}

it("reuses a persistent child for repeated readBackupEngine calls while preserving live POSIX locks", async () => {
  await cleanupSnapshotOperations();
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
  const spawns = startSpawnCounter("sqlite.session.native");
  try {
    if (held) {
      expect(held.length).toBeGreaterThan(0);
    }
    expect(readBackupEngine(files[0]!)).toEqual({ engine: "sqlite" });
    expect(spawns.sample()).toBe(1);
    const results = readBackupEngines(files);

    expect(Object.values(results)).toEqual([
      { engine: "sqlite" },
      { engine: "postgres", storeId: "store-b", namespace: "ns_b" },
      { engine: "sqlite" },
      { engine: "postgres", storeId: "store-d", namespace: "ns_d" },
      { engine: "sqlite" },
    ]);
    expect(locks()).toEqual(held);
    expect(spawns.sample()).toBe(0);
  } finally {
    spawns.dispose();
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
  await cleanupSnapshotOperations();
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
  const expected = [
    { engine: "sqlite" },
    { engine: "postgres", storeId: "store-b", namespace: "ns_b" },
    { engine: "sqlite" },
    { engine: "postgres", storeId: "store-d", namespace: "ns_d" },
    { engine: "sqlite" },
  ];
  const spawns = startSpawnCounter("sqlite.scoped-read.native");
  try {
    if (held) {
      expect(held.length).toBeGreaterThan(0);
    }
    const firstBatch = await Promise.all(files.map((file) => readBackupEngineAsync(file)));
    expect(firstBatch).toEqual(expected);
    expect(locks()).toEqual(held);
    const coldSpawns = spawns.sample();
    expect(coldSpawns).toBeGreaterThan(0);
    expect(coldSpawns).toBeLessThanOrEqual(4);

    const warmBatch = await Promise.all(files.map((file) => readBackupEngineAsync(file)));
    expect(warmBatch).toEqual(expected);
    expect(locks()).toEqual(held);
    expect(spawns.sample()).toBe(0);
  } finally {
    spawns.dispose();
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
  const spawns = startSpawnCounter("sqlite.session.native");
  try {
    expect(readBackupEngine(store)).toEqual({ engine: "sqlite" });
    expect(spawns.sample()).toBe(1);
    expect(readBackupEngine(store)).toEqual({ engine: "sqlite" });
    channel("openclaw.memory.critical").publish(false);
    expect(readBackupEngine(store)).toEqual({ engine: "sqlite" });
    expect(spawns.sample()).toBe(0);

    expect(readBackupEngine(store)).toEqual({ engine: "sqlite" });
    channel("openclaw.memory.critical").publish(true);
    expect(readBackupEngine(store)).toEqual({ engine: "sqlite" });
    expect(spawns.sample()).toBe(1);

    const inFlight = readBackupEngineAsync(store);
    channel("openclaw.memory.critical").publish(true);
    await expect(inFlight).resolves.toEqual({ engine: "sqlite" });
  } finally {
    spawns.dispose();
  }
});

it("waits for child readiness before sending the first sync request and enforces startup deadline", async () => {
  await cleanupSnapshotOperations();
  const root = directories.make("physical-store-readiness-");
  const delayedChild = path.join(root, "delayed-ready-child.mjs");
  const hungChild = path.join(root, "hung-ready-child.mjs");
  fs.writeFileSync(
    delayedChild,
    [
      "let handler;",
      'process.on("message", (message) => {',
      "  handler?.(message);",
      "});",
      "setTimeout(() => {",
      "  handler = (message) => {",
      '    if (message === "close") {',
      "      process.disconnect?.();",
      "      return;",
      "    }",
      '    process.send?.({ id: message.id, result: { ok: true, value: { engine: "sqlite" } } });',
      "  };",
      `  if (process.argv.includes(${JSON.stringify(SQLITE_READONLY_SESSION_READY_ARG)})) {`,
      '    process.send?.("ready");',
      "  }",
      "}, 150);",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(hungChild, "setInterval(() => {}, 1000);\n", "utf8");

  try {
    const delayed = runSqliteReadOnlySyncBridge({
      pathname: path.join(root, "delayed.sqlite"),
      args: ["backup-engine", path.join(root, "delayed.sqlite")],
      sessionArgv: [delayedChild, "session"],
      env: process.env,
      timeoutMs: 2_000,
      timeoutErrorMessage: "delayed child timed out",
    });
    expect(delayed.output).toEqual({
      kind: "launched",
      stdout: JSON.stringify({ ok: true, value: { engine: "sqlite" } }),
      stderr: "",
      status: 0,
    });
    expect(delayed.runtimeCheck.started).toBe(true);

    const hung = runSqliteReadOnlySyncBridge({
      pathname: path.join(root, "hung.sqlite"),
      args: ["backup-engine", path.join(root, "hung.sqlite")],
      sessionArgv: [hungChild, "session"],
      env: process.env,
      timeoutMs: 300,
      timeoutErrorMessage: "startup readiness timed out",
    });
    expect(hung.output.kind).toBe("launch-failed");
    if (hung.output.kind === "launch-failed") {
      expect(hung.output.error.message).toBe("startup readiness timed out");
      expect((hung.output.error as NodeJS.ErrnoException).code).toBe("ETIMEDOUT");
    }
    expect(hung.runtimeCheck.started).toBe(false);

    const recovered = runSqliteReadOnlySyncBridge({
      pathname: path.join(root, "recovered.sqlite"),
      args: ["backup-engine", path.join(root, "recovered.sqlite")],
      sessionArgv: [delayedChild, "session"],
      env: process.env,
      timeoutMs: 2_000,
      timeoutErrorMessage: "recovered child timed out",
    });
    expect(recovered.output).toEqual({
      kind: "launched",
      stdout: JSON.stringify({ ok: true, value: { engine: "sqlite" } }),
      stderr: "",
      status: 0,
    });
  } finally {
    await cleanupSnapshotOperations();
  }
});
