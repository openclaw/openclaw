import fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { sqliteSchedulerClock } from "../infra/sqlite-maintenance-fixture.test-support.js";
import * as walFlush from "../infra/sqlite-wal-flush.js";
import * as walWriteAdmission from "../infra/sqlite-wal-write-admission.js";
import { EMERGENCY_SQLITE_WAL_BYTES } from "../infra/sqlite-wal.js";
import { readDatabasePathIdentitySync } from "../infra/sqlite-worker-identity.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import { agentDatabaseBorrowers } from "./openclaw-agent-db-borrower.js";
import { useAgentDatabaseDirectories } from "./openclaw-agent-db-lifecycle.test-support.js";
import { hasOpenClawAgentDatabaseAsyncResources } from "./openclaw-agent-db-resources.js";
import {
  closeOpenClawAgentDatabaseByPath,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "./openclaw-agent-db.js";
import { registerOpenClawAgentWalMaintenance } from "./openclaw-agent-db.wal.js";
import * as agentExecution from "./openclaw-agent-execution.js";
import * as writeAdmission from "./openclaw-agent-write-admission.js";

const roots = useAgentDatabaseDirectories(() => {
  vi.restoreAllMocks();
});

it("copies a large log off the writer before its checkpoint tick, once per log", async () => {
  const clock = sqliteSchedulerClock();
  const env = { OPENCLAW_STATE_DIR: roots.make("agent-wal-flush-") };
  const { db, path, walMaintenance } = openOpenClawAgentDatabase({ agentId: "main", env });
  expect(walMaintenance.checkpoint()).toBe(true);
  const bytes = 8 * 1024 * 1024;
  const insert = db.prepare(
    "INSERT INTO cache_entries(scope, key, blob, updated_at) VALUES ('flush', ?, zeroblob(?), 1)",
  );
  insert.run("large", bytes);
  const borrowers = () => agentDatabaseBorrowers.borrowers.get(db)?.size ?? 0;
  const before = borrowers();
  const sizes: number[] = [];
  const retain = agentDatabaseBorrowers.borrowers.set.bind(agentDatabaseBorrowers.borrowers);
  vi.spyOn(agentDatabaseBorrowers.borrowers, "set").mockImplementation((owner, holders) => {
    if (owner === db) {
      sizes.push(fs.statSync(path).size);
      const release = holders.delete.bind(holders);
      vi.spyOn(holders, "delete").mockImplementationOnce((holder) => {
        sizes.push(fs.statSync(path).size);
        return release(holder);
      });
    }
    return retain(owner, holders);
  });
  const copiedBeforeCheckpoint: number[] = [];
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    if (sql.includes("wal_checkpoint")) {
      copiedBeforeCheckpoint.push(fs.statSync(path).size);
    }
    return prepare(sql);
  });

  await clock.advanceBy(10_000);
  expect(copiedBeforeCheckpoint[0]).toBeGreaterThan(bytes);
  expect(sizes[0]).toBeLessThan(bytes);
  expect(sizes[1]).toBeGreaterThan(bytes);
  expect(borrowers()).toBe(before);

  insert.run("small", 1);
  expect(fs.statSync(`${path}-wal`).size).toBeGreaterThan(bytes);
  const modified = () => fs.statSync(path, { bigint: true }).mtimeNs;
  const modifiedBefore = modified();
  await walFlush.flushLargeSqliteWal(path);
  expect(modified()).toBe(modifiedBefore);
  await walMaintenance.stop();
});

it("settles when a log flush fails so the checkpoint tick can continue", async () => {
  const root = roots.make("agent-wal-flush-failure-");
  const path = `${root}/broken.sqlite`;
  const file = `${root}/openclaw.log`;
  const log = Buffer.alloc(5 * 1024 * 1024);
  log.writeUInt32BE(4096, 8);
  fs.writeFileSync(path, "not a database".repeat(100));
  fs.writeFileSync(`${path}-wal`, log);
  let exited = false;
  const onWorker = (worker: Worker) => {
    worker.once("exit", () => {
      exited = true;
    });
  };
  process.once("worker", onWorker);
  setLoggerOverride({ level: "warn", consoleLevel: "silent", file });
  try {
    await walFlush.flushLargeSqliteWal(path);
    expect(exited).toBe(true);
    await flushLogger();
    expect(fs.readFileSync(file, "utf8")).toContain("SQLite log flush failed");
  } finally {
    process.off("worker", onWorker);
    setLoggerOverride(null);
  }
});

it("does not copy the log once maintenance stops during the size check", async () => {
  const clock = sqliteSchedulerClock();
  const env = { OPENCLAW_STATE_DIR: roots.make("agent-wal-flush-stop-") };
  const { db, path, walMaintenance } = openOpenClawAgentDatabase({ agentId: "main", env });
  const admissions: boolean[] = [];
  let stopping: Promise<void> | undefined;
  vi.spyOn(walFlush, "flushLargeSqliteWal").mockImplementationOnce(
    async (_path, expected, admit) => {
      expect(expected?.key).toBe(readDatabasePathIdentitySync(path).key);
      for (const stop of [false, true]) {
        if (stop) {
          stopping = walMaintenance.stop();
        }
        const release = await admit?.();
        admissions.push(release !== undefined);
        release?.();
      }
    },
  );
  db.exec("INSERT INTO cache_entries(scope, key, updated_at) VALUES ('flush', 'stop', 1)");

  await clock.advanceBy(10_000);
  await stopping;
  expect(db.isOpen).toBe(true);
  expect(admissions).toEqual([true, false]);
});

it("keeps a log copy registered through a synchronous close until it ends", async () => {
  const clock = sqliteSchedulerClock();
  const env = { OPENCLAW_STATE_DIR: roots.make("agent-wal-flush-close-") };
  const { db, path } = openOpenClawAgentDatabase({ agentId: "main", env });
  const gate = createEnteredGate();
  vi.spyOn(walFlush, "flushLargeSqliteWal").mockImplementationOnce(
    async (_path, _expected, admit) => {
      const release = await admit?.();
      await gate.wait();
      release?.();
    },
  );
  db.exec("INSERT INTO cache_entries(scope, key, updated_at) VALUES ('flush', 'close', 1)");
  const tick = clock.advanceBy(10_000);
  await gate.entered;
  try {
    closeOpenClawAgentDatabaseByPath(path);
    expect(db.isOpen).toBe(false);
    expect(hasOpenClawAgentDatabaseAsyncResources({ path })).toBe(true);
  } finally {
    gate.release();
  }
  await tick;
  await setImmediate();
  expect(hasOpenClawAgentDatabaseAsyncResources({ path })).toBe(false);
});

it("refuses to copy when another file replaces the database after the size check", async () => {
  const env = { OPENCLAW_STATE_DIR: roots.make("agent-wal-flush-replaced-") };
  const { db, path, walMaintenance } = openOpenClawAgentDatabase({ agentId: "main", env });
  expect(walMaintenance.checkpoint()).toBe(true);
  db.prepare(
    "INSERT INTO cache_entries(scope, key, blob, updated_at) VALUES ('flush', 'large', zeroblob(?), 1)",
  ).run(8 * 1024 * 1024);
  const copy = `${path}.copy`;
  const replacement = `${path}.replacement`;
  fs.copyFileSync(path, copy);
  fs.copyFileSync(path, replacement);
  fs.copyFileSync(`${path}-wal`, `${copy}-wal`);
  const size = fs.statSync(path).size;

  const expected = readDatabasePathIdentitySync(copy);
  await walFlush.flushLargeSqliteWal(copy, expected, () => {
    fs.renameSync(copy, `${path}.original`);
    fs.renameSync(replacement, copy);
    return () => {};
  });
  expect(fs.statSync(copy).size).toBe(size);
  await walFlush.flushLargeSqliteWal(copy, expected);
  expect(fs.statSync(copy).size).toBe(size);
});

describe("openclaw agent WAL maintenance priority", () => {
  afterEach(() => {
    closeOpenClawAgentDatabasesForTest();
    vi.restoreAllMocks();
  });

  function fixture() {
    const env = { OPENCLAW_STATE_DIR: roots.make("agent-wal-priority-") };
    const database = openOpenClawAgentDatabase({ agentId: "main", env });
    const registration = vi.spyOn(walWriteAdmission, "registerSqliteWalWorkerMaintenance");
    registerOpenClawAgentWalMaintenance(database, env);
    const [db, run, cancel] = registration.mock.calls[0]!;
    return { database, db, run, cancel };
  }

  it("releases the retained handle when cancelled during the WAL stat", async () => {
    const { database, db, run, cancel } = fixture();
    const holders = () => agentDatabaseBorrowers.borrowers.get(db)?.size ?? 0;
    const before = holders();
    const pending = Promise.withResolvers<fs.Stats>();
    const stat = vi.spyOn(fs.promises, "stat").mockReturnValueOnce(pending.promise);
    const dispatch = vi.spyOn(writeAdmission, "runOpenClawAgentWorkerWrite");
    const result = run({ maxPages: 128, checkpointMode: "PASSIVE", scheduled: true });
    expect(stat).toHaveBeenCalledWith(`${database.path}-wal`);
    expect(holders()).toBe(before + 1);
    await cancel?.();
    pending.reject(new Error("WAL removed"));
    await expect(result).resolves.toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
    expect(holders()).toBe(before);
  });

  it("uses background priority unless observed or cached WAL pressure is an emergency", async () => {
    const { database, run } = fixture();
    database.walMaintenance.checkpoint();
    const checkpoint = database.walMaintenance.checkpointSnapshot!;
    const execute = vi.fn().mockResolvedValue({ reclaimedPages: 0 });
    const capture = agentExecution.captureOpenClawAgentDatabaseExecution;
    vi.spyOn(agentExecution, "captureOpenClawAgentDatabaseExecution").mockImplementation(
      (...args) => ({
        ...capture(...args),
        runExisting: (_source, dispatch) => dispatch({ execute }),
      }),
    );
    const priorities: Array<unknown> = [];
    vi.spyOn(writeAdmission, "runOpenClawAgentWorkerWrite").mockImplementation(
      async (_options, write, _diagnostics, _signal, priority) => {
        priorities.push(priority);
        return write();
      },
    );

    const file = await fs.promises.stat(database.path);
    const sync = vi.spyOn(fs, "statSync");
    const stat = vi.spyOn(fs.promises, "stat");
    const request: walWriteAdmission.SqliteWalPeriodicRequest = {
      maxPages: 128,
      scheduled: true,
      checkpointMode: "PASSIVE",
    };

    stat.mockResolvedValueOnce(Object.assign(file, { size: 32 * 1024 * 1024 }));
    await run(request);
    expect(priorities).toEqual(["background"]);
    expect(execute.mock.calls[0]).toStrictEqual([
      { type: "database.walMaintenance", input: { ...request } },
    ]);
    expect(request).not.toHaveProperty("emergency");

    stat.mockResolvedValueOnce(Object.assign(file, { size: EMERGENCY_SQLITE_WAL_BYTES }));
    await run(request);
    expect(priorities).toEqual(["background", undefined]);
    expect(execute.mock.calls[1]).toStrictEqual([
      { type: "database.walMaintenance", input: { ...request, emergency: true } },
    ]);
    expect(stat).toHaveBeenCalledWith(`${database.path}-wal`);
    stat.mockClear();
    await run({
      ...request,
      checkpoint: {
        ...checkpoint,
        health: { ...checkpoint.health, walBytes: EMERGENCY_SQLITE_WAL_BYTES },
      },
    });
    expect(stat).not.toHaveBeenCalled();
    expect(priorities).toEqual(["background", undefined, undefined]);
    expect(sync.mock.calls.some(([target]) => String(target) === `${database.path}-wal`)).toBe(
      false,
    );
  });
});
