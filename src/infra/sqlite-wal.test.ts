import { AsyncLocalStorage } from "node:async_hooks";
import childProcess, { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { probeTreeClone } from "@openclaw/fs-safe/copy";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { sha256Hex } from "./crypto-digest.js";
import {
  assertNodeSqliteDisposalAllowed,
  disposeNodeSqliteDependents,
  registerNodeSqliteDisposeCallback,
  registerNodeSqliteDisposeGuard,
} from "./kysely-sync-cache-state.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import {
  sqliteMaintenanceFixture,
  sqliteSchedulerClock,
  spySqliteExec,
  thrownBy,
} from "./sqlite-maintenance-fixture.test-support.js";
import { sqliteMaintenanceEntrypoints } from "./sqlite-maintenance-runtime.test-support.js";
import { admitSqliteSchema } from "./sqlite-schema-facts.js";
import { prepareVerifiedSqliteFile } from "./sqlite-snapshot.js";
import {
  detectSqliteWalSplitBrain,
  detectSqliteWalSplitBrainSync,
  onReplacedSqliteDatabaseStop,
} from "./sqlite-wal-split-brain.js";
import {
  createSqliteWalMaintenanceScheduler,
  registerDeferredSqliteWalWriteAdmission,
  registerSqliteWalWorkerMaintenance,
} from "./sqlite-wal-write-admission.js";
import {
  configureSqliteConnectionPragmas,
  configureSqlitePreSchemaPragmas,
  configureSqliteWalMaintenance,
} from "./sqlite-wal.js";

const resources = sqliteMaintenanceFixture();
const tempDirs = { make: resources.dir };
const directoryFs: { readdir(pathname: fs.PathLike): Promise<string[]> } = fs.promises;

vi.mock("@openclaw/fs-safe/copy", { spy: true });

function configure(
  db: DatabaseSync,
  options: Parameters<typeof configureSqliteWalMaintenance>[1] = {},
) {
  return configureSqliteWalMaintenance(db, { checkpointIntervalMs: 0, ...options });
}

function observeScheduledCheckpoint(writer: DatabaseSync) {
  const read = vi.spyOn(fs, "readdirSync");
  const prepare = vi.spyOn(writer, "prepare");
  return {
    read,
    expectPass(sync: boolean) {
      const probes = read.mock.calls.flatMap(([name], index) =>
        name === "/proc/self/fd" ? [read.mock.invocationCallOrder[index]] : [],
      );
      const checkpoints = prepare.mock.calls.flatMap(([sql], index) =>
        sql === "PRAGMA wal_checkpoint(PASSIVE);" ? [prepare.mock.invocationCallOrder[index]] : [],
      );
      expect(checkpoints).toHaveLength(1);
      expect(probes).toHaveLength(sync ? 1 : 0);
      if (sync) {
        expect(probes[0]).toBeLessThan(expectDefined(checkpoints[0], "scheduled checkpoint"));
      }
      read.mockClear();
      prepare.mockClear();
    },
  };
}

function createMockDb(checkpointResult = { busy: 0, log: 0, checkpointed: 0 }): DatabaseSync {
  return {
    close: vi.fn(),
    exec: vi.fn(),
    isOpen: true,
    location: () => "untracked.sqlite",
    prepare: vi.fn((sql: string) => ({
      get: vi.fn(() =>
        sql.includes("wal_checkpoint")
          ? checkpointResult
          : sql === "PRAGMA freelist_count"
            ? { freelist_count: 1024 }
            : { journal_mode: sql === "PRAGMA journal_mode = WAL;" ? "wal" : "delete" },
      ),
    })),
  } as unknown as DatabaseSync;
}

function statfsFixture(type: number): ReturnType<typeof fs.statfsSync> {
  return {
    type,
    bsize: 1024,
    blocks: 1,
    bfree: 1,
    bavail: 1,
    files: 0,
    frsize: 1024,
    ffree: 0,
  };
}

function mockMountCommand(output: string): void {
  vi.spyOn(fs, "statfsSync").mockReturnValue(statfsFixture(0));
  vi.spyOn(fs, "readFileSync").mockImplementation(() => {
    throw new Error("no proc mountinfo");
  });
  vi.spyOn(childProcess, "execFileSync").mockReturnValue(Buffer.from(output));
  vi.mocked(probeTreeClone).mockReturnValue(undefined);
}

describe("sqlite WAL maintenance", () => {
  it("uses rollback journaling for databases on NFS-backed volumes", () => {
    const tempDir = tempDirs.make("openclaw-sqlite-nfs-");
    const db = createMockDb();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const statfs = vi.spyOn(fs, "statfsSync").mockReturnValue(statfsFixture(0x6969));

    const maintenance = configureSqliteWalMaintenance(db, {
      checkpointIntervalMs: 0,
      databasePath: path.join(tempDir, "missing", "openclaw.sqlite"),
    });

    expect(statfs).toHaveBeenCalledWith(fs.realpathSync(tempDir));
    expect(db["prepare"]).toHaveBeenCalledWith("PRAGMA journal_mode = DELETE;");
    expect(db["exec"]).not.toHaveBeenCalled();
    expect(maintenance.checkpoint()).toBe(true);
    expect(maintenance.close()).toBe(true);
    expect(db["exec"]).not.toHaveBeenCalled();
  });

  it.each([
    ["SMB", 0x517b],
    ["CIFS", 0xff534d42],
    ["SMB2", 0xfe534d42],
    ["9p (V9FS)", 0x01021997],
  ])("uses rollback journaling for databases on Linux %s volumes", (_label, fsType) => {
    const tempDir = tempDirs.make("openclaw-sqlite-network-");
    const db = createMockDb();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.spyOn(fs, "statfsSync").mockReturnValue(statfsFixture(fsType));

    configureSqliteWalMaintenance(db, {
      checkpointIntervalMs: 0,
      databasePath: path.join(tempDir, "openclaw.sqlite"),
    });

    expect(db["prepare"]).toHaveBeenCalledWith("PRAGMA journal_mode = DELETE;");
  });

  it.each([
    String.raw`\\server\share\openclaw.sqlite`,
    String.raw`\\?\UNC\server\share\openclaw.sqlite`,
  ])("uses rollback journaling for databases on Windows UNC paths: %s", (databasePath) => {
    const db = createMockDb();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");

    configure(db, { databasePath });

    expect(db["prepare"]).toHaveBeenCalledWith("PRAGMA journal_mode = DELETE;");
    expect(db["exec"]).not.toHaveBeenCalled();
  });

  it.each([
    [
      String.raw`Z:\state\openclaw.sqlite`,
      String.raw`\\server\share\state\openclaw.sqlite`,
      "DELETE",
    ],
    [String.raw`\\?\C:\state\openclaw.sqlite`, String.raw`\\?\C:\state\openclaw.sqlite`, "WAL"],
    [String.raw`Z:\restricted\openclaw.sqlite`, undefined, "DELETE"],
  ] as const)(
    "selects Windows journaling for %s resolved to %s",
    (databasePath, resolved, journal) => {
      const db = createMockDb();
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      const realpath = vi.spyOn(fs.realpathSync, "native").mockImplementation(() => {
        if (resolved === undefined) {
          throw new Error("access denied");
        }
        return resolved;
      });
      configure(db, { databasePath });
      expect(realpath).toHaveBeenCalledWith(databasePath);
      expect(db["prepare"]).toHaveBeenCalledWith(`PRAGMA journal_mode = ${journal};`);
      if (journal === "DELETE") {
        expect(db["exec"]).not.toHaveBeenCalled();
      }
    },
  );

  it("refuses network-backed databases when SQLite keeps WAL active", () => {
    const tempDir = tempDirs.make("openclaw-sqlite-nfs-");
    const db = createMockDb();
    vi.mocked(db["prepare"]).mockReturnValue({
      get: vi.fn(() => ({ journal_mode: "wal" })),
    } as unknown as ReturnType<DatabaseSync["prepare"]>);
    vi.spyOn(fs, "statfsSync").mockReturnValue(statfsFixture(0x6969));

    expect(() =>
      configure(db, {
        databaseLabel: "test-db",
        databasePath: path.join(tempDir, "openclaw.sqlite"),
      }),
    ).toThrow(/test-db .*journal_mode=wal/);
  });

  it("reclaims an inflated WAL on the first commit after a completed checkpoint", () => {
    const { writer: db, databasePath: dbPath } = resources.wal({
      autoCheckpointPages: 0,
      databaseLabel: "wal-size-default",
    });
    const walPath = `${dbPath}-wal`;
    db.exec("CREATE TABLE payload (id INTEGER PRIMARY KEY, value TEXT NOT NULL);");
    db.prepare("INSERT INTO payload (value) VALUES (?)").run("before-checkpoint");

    const checkpoint = expectDefined(
      db.prepare("PRAGMA wal_checkpoint(PASSIVE);").get(),
      "checkpoint result",
    );
    expect(checkpoint).toMatchObject({ busy: 0, checkpointed: checkpoint.log });

    const sizeLimit = Number(db.prepare("PRAGMA journal_size_limit;").get()?.journal_size_limit);
    expect(sizeLimit).toBe(64 * 1024 * 1024);
    fs.truncateSync(walPath, sizeLimit + 1024 * 1024);

    db.prepare("INSERT INTO payload (value) VALUES (?)").run("after-checkpoint");

    expect(fs.statSync(walPath).size).toBe(sizeLimit);
  });

  it("rejects a memory journal for a file-backed database", () => {
    const db = createMockDb();
    vi.mocked(db["prepare"]).mockImplementation(
      (sql) =>
        ({
          all: vi.fn(() =>
            sql === "PRAGMA database_list;"
              ? [{ name: "main", file: "/tmp/file-backed.sqlite" }]
              : [],
          ),
          get: vi.fn(() => ({ journal_mode: "memory" })),
        }) as unknown as ReturnType<DatabaseSync["prepare"]>,
    );

    expect(() => configure(db, { databaseLabel: "file-backed-test-db" })).toThrow(
      "file-backed-test-db could not enable WAL; SQLite kept journal_mode=memory",
    );
  });

  it.each([
    ["fuse.virtiofs", "host0 rw"],
    ["fakeowner", "/run/host_mark/Users rw,fakeowner"],
    ["fuse.grpcfuse", "grpcfuse rw"],
    ["fuse.osxfs", "osxfs rw"],
  ])("uses rollback journaling for cross-VM %s mounts", (fsType, source) => {
    const tempDir = tempDirs.make("openclaw-sqlite-virtiofs-");
    const db = createMockDb();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.spyOn(fs, "statfsSync").mockReturnValue(statfsFixture(0));
    vi.spyOn(fs, "readFileSync").mockReturnValue(
      `42 12 0:41 / ${tempDir} rw,nosuid,nodev,relatime - ${fsType} ${source}\n`,
    );

    configure(db, { databasePath: path.join(tempDir, "openclaw.sqlite") });

    expect(db["prepare"]).toHaveBeenCalledWith("PRAGMA journal_mode = DELETE;");
    expect(db["exec"]).not.toHaveBeenCalled();
  });

  it.each(["canonical", "raw"])(
    "refuses symlinked SSHFS paths matched by the %s mount prefix",
    (prefix) => {
      if (process.platform === "win32") {
        return;
      }
      const tempDir = tempDirs.make("openclaw-sqlite-sshfs-link-");
      const mountDir = path.join(tempDir, "mount");
      const linkedDir = path.join(tempDir, "linked");
      fs.mkdirSync(mountDir);
      fs.symlinkSync(mountDir, linkedDir);
      const canonicalMountDir = fs.realpathSync(mountDir);
      vi.spyOn(fs, "statfsSync").mockReturnValue(statfsFixture(0));
      vi.spyOn(fs, "readFileSync").mockReturnValue(
        `42 12 0:41 / ${prefix === "canonical" ? canonicalMountDir : linkedDir} rw,relatime - fuse.sshfs user@host:/share rw\n`,
      );

      expect(() =>
        configure(createMockDb(), { databasePath: path.join(linkedDir, "openclaw.sqlite") }),
      ).toThrow(/SSHFS.*refusing to open/);
    },
  );

  it.each([
    ["darwin", "smbfs", "//server/share", "DELETE"],
    ["darwin", "macfuse", "sshfs#user@host:/share", "refuse"],
    ["darwin", "macfuse", "host:/share", "refuse"],
    ["darwin", "osxfuse", "sshfs@osxfuse0", "refuse"],
    ["darwin", "macfuse", "remote-volume", "WAL"],
    ["linux", "nfs4", "server:/share", "DELETE"],
  ] as const)(
    "classifies %s mount output for %s source %s",
    (platform, fsType, source, journal) => {
      const tempDir = tempDirs.make("openclaw-sqlite-mount-");
      const db = createMockDb();
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      mockMountCommand(
        platform === "linux"
          ? `${source} on ${tempDir} type ${fsType} (rw,relatime)\n`
          : `${source} on ${tempDir} (${fsType}, nodev, nosuid)\n`,
      );
      const run = () => configure(db, { databasePath: path.join(tempDir, "openclaw.sqlite") });
      if (journal === "refuse") {
        expect(run).toThrow(/refusing to open/);
        expect(db["exec"]).not.toHaveBeenCalled();
      } else {
        run();
        expect(db["prepare"]).toHaveBeenCalledWith(`PRAGMA journal_mode = ${journal};`);
      }
    },
  );

  it("runs periodic maintenance outside request contexts and TRUNCATE on close", async () => {
    vi.useFakeTimers();
    const requestScope = new AsyncLocalStorage<object>();
    const sessionScope = new AsyncLocalStorage<object>();
    const request = {};
    const session = {};
    const timerContexts: Array<[object | undefined, object | undefined]> = [];
    const periodic = createDeferredCore<[object | undefined, object | undefined]>();
    const setTimeoutNative = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
      timerContexts.push([requestScope.getStore(), sessionScope.getStore()]);
      return setTimeoutNative(callback, delay, ...args);
    });
    const db = createMockDb();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.mocked(db["exec"]).mockImplementation((sql) => {
      if (sql === "PRAGMA incremental_vacuum(8);") {
        periodic.resolve([requestScope.getStore(), sessionScope.getStore()]);
      }
    });
    let maintenance: ReturnType<typeof configureSqliteWalMaintenance> | undefined;
    try {
      await requestScope.run(request, () =>
        sessionScope.run(session, async () => {
          maintenance = configureSqliteWalMaintenance(db, { checkpointIntervalMs: 5 });
          expect(requestScope.getStore()).toBe(request);
          expect(sessionScope.getStore()).toBe(session);
          expect(timerContexts).toEqual([[undefined, undefined]]);
          await vi.advanceTimersByTimeAsync(5);
          expect(await periodic.promise).toEqual([undefined, undefined]);
          expect(db["prepare"]).toHaveBeenCalledWith("PRAGMA wal_checkpoint(PASSIVE);");
          expect(db["exec"]).toHaveBeenCalledWith("PRAGMA incremental_vacuum(8);");
          await maintenance.stop();
          expect(maintenance.close()).toBe(true);
          expect(db["prepare"]).toHaveBeenCalledWith("PRAGMA wal_checkpoint(TRUNCATE);");
          expect(requestScope.getStore()).toBe(request);
          expect(sessionScope.getStore()).toBe(session);
          const statementsAfterClose = vi.mocked(db).exec.mock.calls.length;

          await vi.advanceTimersByTimeAsync(10);
          expect(db["exec"]).toHaveBeenCalledTimes(statementsAfterClose);
        }),
      );
    } finally {
      maintenance?.close();
      requestScope.disable();
      sessionScope.disable();
    }
  });

  it.runIf(process.platform === "linux")(
    "keeps standalone sidecar inspections on the full interval only",
    async () => {
      const clock = sqliteSchedulerClock();
      const databasePath = resources.file();
      const writer = resources.open(databasePath);
      const maintenance = configureSqliteWalMaintenance(writer, {
        databasePath,
        checkpointIntervalMs: 60_000,
      });
      try {
        writer.exec("CREATE TABLE events(value TEXT)");
        const scans = vi.spyOn(directoryFs, "readdir").mockResolvedValue([]);
        const stat = vi.spyOn(fs.promises, "stat");
        await clock.advanceBy(10_000);
        expect(scans).not.toHaveBeenCalled();
        await clock.advanceBy(50_000);
        expect(scans).toHaveBeenCalledOnce();
        expect(scans).toHaveBeenCalledWith("/proc/self/fd");
        expect(stat).toHaveBeenCalledWith(databasePath, { bigint: true });
      } finally {
        await maintenance.stop();
        maintenance.close();
      }
    },
  );

  it.each([false, true])(
    "joins a delayed sidecar scan without blocking host work (retire: %s)",
    async (retire) => {
      const clock = sqliteSchedulerClock();
      const databasePath = resources.file();
      const db = resources.open(databasePath);
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      vi.spyOn(fs, "statfsSync").mockReturnValue(statfsFixture(0));
      const maintenance = resources.maintain(db, { databasePath, checkpointIntervalMs: 100 });
      const execute = vi.fn(async () => undefined);
      registerSqliteWalWorkerMaintenance(db, execute);
      const scanned = createDeferredCore<string[]>();
      const readdir = vi.spyOn(directoryFs, "readdir").mockImplementation(() => scanned.promise);
      const syncRead = vi.spyOn(fs, "readdirSync").mockReturnValue([]);
      let closing: Promise<void> | undefined;
      const running = clock.advanceBy(100);
      try {
        expect(syncRead).not.toHaveBeenCalled();
        expect(readdir).toHaveBeenCalledOnce();
        await Promise.resolve();
        expect(execute).not.toHaveBeenCalled();
        if (retire) {
          closing = maintenance.stop();
        }
      } finally {
        scanned.resolve([]);
        await running;
        await closing;
      }
      expect(execute).toHaveBeenCalledTimes(retire ? 0 : 1);
      if (!retire) {
        expect(execute).toHaveBeenCalledWith(expect.objectContaining({ maxPages: 512 }));
      }
    },
  );

  it.each([
    { tracked: false, invalidated: false },
    { tracked: false, invalidated: true },
    { tracked: true, invalidated: false },
    { tracked: true, invalidated: true },
  ])(
    "reports reclamation exclusion and recovery (tracked: $tracked, invalidated: $invalidated)",
    async ({ tracked, invalidated }) => {
      const clock = sqliteSchedulerClock();
      const databasePath = resources.file();
      const db = resources.open(databasePath, {}, tracked);
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      vi.spyOn(fs, "statfsSync").mockReturnValue(statfsFixture(0));
      configureSqlitePreSchemaPragmas(db);
      const maintenance = resources.maintain(db, { databasePath, checkpointIntervalMs: 60_000 });
      db.exec(`CREATE TABLE entries (value TEXT);
        INSERT INTO entries VALUES (zeroblob(4194304));
        DELETE FROM entries;`);
      const reclaim = () => maintenance.reclaimFreePages({ maxPages: 5 });
      await clock.advanceBy(50_000);
      db.prepare("INSERT INTO entries VALUES ('pending');").run();
      const prepare = vi.spyOn(db, "prepare");
      const close = vi.spyOn(db, "close");
      const disposeDependent = vi.fn();
      registerNodeSqliteDisposeCallback(db, disposeDependent);
      const inspecting = createDeferredCore();
      const inspected = createDeferredCore<fs.BigIntStats>();
      const sidecarPath = `${databasePath}-wal`;
      vi.spyOn(directoryFs, "readdir").mockResolvedValue(["42"]);
      vi.spyOn(fs.promises, "readlink").mockResolvedValue(sidecarPath);
      vi.spyOn(fs, "fstat").mockImplementation((_fd, _options, callback) =>
        callback(null, { dev: 10n, ino: 20n, nlink: 1n } as fs.BigIntStats),
      );
      const openedFile = fs.statSync(databasePath, { bigint: true });
      vi.spyOn(fs.promises, "stat").mockImplementation(async (file) => {
        if (file === databasePath) {
          return openedFile;
        }
        inspecting.resolve();
        return inspected.promise;
      });
      vi.spyOn(fs, "writeSync").mockReturnValue(1);
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      vi.spyOn(process, "abort").mockImplementation(() => {
        throw new Error("process abort intercepted");
      });
      const running = clock.advanceBy(10_000);
      try {
        await inspecting.promise;
        expect(prepare).not.toHaveBeenCalled();
        expect(maintenance.checkpoint()).toBe(false);
        expect
          .soft(reclaim)
          .toThrow(
            "SQLite page reclamation is paused while WAL sidecars are being inspected; retry after inspection finishes.",
          );
        if (invalidated) {
          expect(maintenance.close()).toBe(false);
        }
        expect(() => assertNodeSqliteDisposalAllowed(db)).toThrow(
          "SQLite WAL inspection is pending",
        );
        expect(() => disposeNodeSqliteDependents(db)).toThrow("SQLite WAL inspection is pending");
        expect(() => db.close()).toThrow("SQLite WAL inspection is pending");
        expect(db.isOpen).toBe(true);
        expect(disposeDependent).not.toHaveBeenCalled();
        close.mockClear();
        expect(prepare).not.toHaveBeenCalled();
      } finally {
        inspected.resolve({ dev: 10n, ino: invalidated ? 21n : 20n } as fs.BigIntStats);
        await running;
      }
      expect(close).not.toHaveBeenCalled();
      if (invalidated) {
        expect(kill).toHaveBeenCalledWith(process.pid, "SIGKILL");
        expect
          .soft(reclaim)
          .toThrow(
            "SQLite page reclamation is blocked by a sidecar mismatch; a new database connection is required.",
          );
        expect(prepare).not.toHaveBeenCalled();
      } else {
        expect(kill).not.toHaveBeenCalled();
        const freePages = () => Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count);
        const before = freePages();
        expect(reclaim()).toMatchObject({ checkpointCompleted: true, vacuumPasses: 1 });
        expect(before - freePages()).toBeGreaterThan(0);
        expect(before - freePages()).toBeLessThanOrEqual(5);
      }
    },
  );

  it.each([
    { kind: "unlinked", sidecar: "wal", stopping: false },
    { kind: "replaced", sidecar: "shm", stopping: false },
    { kind: "replaced", sidecar: "shm", stopping: true },
  ] as const)(
    "hard-stops without closing a $kind -$sidecar handle (stopping: $stopping)",
    async ({ kind, sidecar, stopping }) => {
      const clock = sqliteSchedulerClock();
      const tempDir = tempDirs.make("openclaw-sqlite-wal-split-brain-");
      const databasePath = path.join(tempDir, "state.sqlite");
      fs.writeFileSync(databasePath, "fixture");
      const db = createMockDb();
      const close = vi.spyOn(db, "close");
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      vi.spyOn(fs, "statfsSync").mockReturnValue(statfsFixture(0));
      const maintenance = configureSqliteWalMaintenance(db, {
        checkpointIntervalMs: 100,
        databaseLabel: "split-brain-test",
        databasePath,
      });
      const prepare = vi.spyOn(db, "prepare");
      prepare.mockClear();
      const inspecting = createDeferredCore();
      const resumeInspection = createDeferredCore();
      const sidecarPath = `${databasePath}-${sidecar}`;
      vi.spyOn(directoryFs, "readdir").mockResolvedValue(["42"]);
      vi.spyOn(fs.promises, "readlink").mockResolvedValue(
        kind === "unlinked" ? `${sidecarPath} (deleted)` : sidecarPath,
      );
      vi.spyOn(fs, "fstat").mockImplementation((_fd, _options, callback) =>
        callback(null, {
          dev: 10n,
          ino: 20n,
          nlink: kind === "unlinked" ? 0n : 1n,
        } as fs.BigIntStats),
      );
      vi.spyOn(fs.promises, "stat").mockImplementation(async (pathname) => {
        if (pathname !== sidecarPath) {
          throw new Error(`unexpected stat: ${String(pathname)}`);
        }
        inspecting.resolve();
        if (stopping) {
          await resumeInspection.promise;
        }
        if (kind === "unlinked") {
          const error = new Error("missing sidecar") as NodeJS.ErrnoException;
          error.code = "ENOENT";
          throw error;
        }
        return { dev: 10n, ino: 21n } as fs.BigIntStats;
      });
      const write = vi.spyOn(fs, "writeSync").mockReturnValue(1);
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      const abort = vi.spyOn(process, "abort").mockImplementation(() => {
        throw new Error("process abort intercepted");
      });

      const running = clock.advanceBy(100);
      if (stopping) {
        await inspecting.promise;
        const stopped = vi.fn();
        const closing = maintenance.stop().then(stopped);
        try {
          await Promise.resolve();
          expect(stopped).not.toHaveBeenCalled();
        } finally {
          resumeInspection.resolve();
          await closing;
        }
      }
      await running;

      expect(kill).toHaveBeenCalledWith(process.pid, "SIGKILL");
      expect(abort).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
      expect(maintenance.checkpoint()).toBe(false);
      expect(maintenance.close()).toBe(false);
      expect(prepare).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledWith(
        2,
        expect.stringContaining(`"sidecarPath":"${sidecarPath}"`),
      );
    },
  );

  it("treats a missing procfs as no observation during synchronous checks", () => {
    const databasePath = resources.file();
    vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("missing procfs"), { code: "ENOENT" });
    });
    expect(detectSqliteWalSplitBrainSync(databasePath)).toBeUndefined();
  });

  it.runIf(process.platform === "linux")(
    "rechecks sidecars before a continuation after yielding between batches",
    async () => {
      const databasePath = resources.file();
      const wal = `${databasePath}-wal`;
      const fd = fs.openSync(wal, "wx");
      try {
        const passes: number[] = [];
        const { maintain: run } = createSqliteWalMaintenanceScheduler(
          resources.open(),
          ({ maxPages }) => {
            passes.push(maxPages);
            if (passes.length === 1) {
              queueMicrotask(() => fs.unlinkSync(wal));
            }
            return { reclaimedPages: 1 };
          },
          (maxPages) => ({ maxPages, checkpointMode: "PASSIVE" }),
          () => {},
          (error) => {
            throw error;
          },
          async () => {
            if (await detectSqliteWalSplitBrain(databasePath)) {
              throw new Error("sidecar removed");
            }
            return true;
          },
          () => {},
        );
        await expect(run(2)).rejects.toThrow("sidecar removed");
        expect(passes).toEqual([2]);
      } finally {
        fs.closeSync(fd);
      }
    },
  );

  it.runIf(process.platform === "linux").each(["scheduled", "synchronous"])(
    "finds a later mismatch after a denied %s descriptor lookup",
    async (mode) => {
      const databasePath = resources.file();
      const sidecarPath = `${databasePath}-shm`;
      const fd = fs.openSync(sidecarPath, "wx");
      try {
        const descriptors = ["0", String(fd)];
        const denied = Object.assign(new Error("unreadable descriptor"), { code: "EACCES" });
        const scan = async () => {
          if (mode === "scheduled") {
            vi.spyOn(directoryFs, "readdir").mockResolvedValueOnce(descriptors);
            vi.spyOn(fs.promises, "readlink").mockRejectedValueOnce(denied);
            return detectSqliteWalSplitBrain(databasePath);
          }
          const syncFs: { readdirSync(pathname: fs.PathLike): string[] } = fs;
          vi.spyOn(syncFs, "readdirSync").mockReturnValueOnce(descriptors);
          vi.spyOn(fs, "readlinkSync").mockImplementationOnce(() => {
            throw denied;
          });
          return detectSqliteWalSplitBrainSync(databasePath);
        };
        await expect(scan()).rejects.toBe(denied);
        fs.unlinkSync(sidecarPath);
        await expect(scan()).resolves.toMatchObject({
          databasePath,
          sidecarPath,
          descriptorInode: fs.fstatSync(fd, { bigint: true }).ino.toString(),
        });
      } finally {
        fs.closeSync(fd);
      }
    },
  );

  it.runIf(process.platform === "linux").each(["scheduled", "synchronous"])(
    "retains evidence of an unlink when the %s target lookup is denied",
    async (mode) => {
      const databasePath = resources.file();
      const sidecarPath = `${databasePath}-wal`;
      const fd = fs.openSync(sidecarPath, "wx");
      try {
        fs.unlinkSync(sidecarPath);
        fs.writeFileSync(sidecarPath, "replacement");
        const stale = fs.fstatSync(fd, { bigint: true });
        const replacement = fs.statSync(sidecarPath, { bigint: true });
        const detect =
          mode === "scheduled" ? detectSqliteWalSplitBrain : detectSqliteWalSplitBrainSync;
        const denied = Object.assign(new Error("access denied"), {
          code: "EACCES",
          path: sidecarPath,
        });
        const stat = fs.statSync;
        const probe =
          mode === "scheduled"
            ? vi.spyOn(fs.promises, "stat").mockRejectedValueOnce(denied)
            : vi.spyOn(fs, "statSync").mockImplementation((file, options) => {
                if (file === sidecarPath) {
                  throw denied;
                }
                return stat(file, options);
              });
        const event = await detect(databasePath);
        probe.mockRestore();
        expect(event).toEqual({
          event: "sqlite_wal_sidecar_identity_mismatch",
          databasePath,
          sidecarPath,
          descriptorDevice: stale.dev.toString(),
          descriptorInode: stale.ino.toString(),
        });
        expect(await detect(databasePath)).toMatchObject({
          targetDevice: replacement.dev.toString(),
          targetInode: replacement.ino.toString(),
        });
      } finally {
        fs.closeSync(fd);
      }
    },
  );

  it.runIf(process.platform === "linux").each(["healthy", "denied"])(
    "holds native close through a deferred scan with a %s lease-time probe",
    async (probe) => {
      const clock = sqliteSchedulerClock();
      const { writer, maintenance } = resources.wal({ checkpointIntervalMs: 100 });
      writer.exec("CREATE TABLE events (value TEXT NOT NULL);");
      const flush = registerDeferredSqliteWalWriteAdmission(writer);
      const inspection = createDeferredCore<string[]>();
      const read = vi.spyOn(directoryFs, "readdir").mockReturnValueOnce(inspection.promise);
      const running = clock.advanceBy(100);
      const admitted = vi.fn();
      const prepare = vi.spyOn(writer, "prepare");
      const checkpoints = () =>
        prepare.mock.calls.filter(([sql]) => sql.startsWith("PRAGMA wal_checkpoint("));
      const check = vi.spyOn(fs, "readdirSync");
      try {
        expect(read).toHaveBeenCalledWith("/proc/self/fd");
        if (probe === "denied") {
          check.mockImplementationOnce(() => {
            throw Object.assign(new Error("descriptor lookup failed"), { code: "EMFILE" });
          });
        }
        expect(() => writer.close()).toThrow("SQLite WAL inspection is pending");
        expect(check).not.toHaveBeenCalledWith("/proc/self/fd");
        expect(writer.isOpen).toBe(true);
        flush(admitted);
        expect(admitted).toHaveBeenCalledOnce();
        expect(check).toHaveBeenCalledWith("/proc/self/fd");
        expect(checkpoints()).toHaveLength(probe === "healthy" ? 1 : 0);
        if (probe === "healthy") {
          expect(maintenance.close()).toBe(false);
        }
      } finally {
        inspection.resolve([]);
        await running;
      }
      if (probe === "denied") {
        check.mockClear();
        expect(checkpoints()).toHaveLength(0);
        flush(admitted);
        expect(admitted).toHaveBeenCalledTimes(2);
        expect(check).toHaveBeenCalledWith("/proc/self/fd");
        expect(checkpoints()).toHaveLength(1);
        flush(admitted);
        expect(admitted).toHaveBeenCalledTimes(2);
        expect(checkpoints()).toHaveLength(1);
      }
      writer.close();
      expect(writer.isOpen).toBe(false);
    },
  );

  it.runIf(process.platform === "linux").each(["wal", "shm"])(
    "checks live descriptors when the original -%s pathname is restored",
    async (suffix) => {
      const databasePath = resources.file();
      const sidecarPath = `${databasePath}-${suffix}`;
      const original = fs.openSync(sidecarPath, "wx");
      try {
        expect(await detectSqliteWalSplitBrain(databasePath)).toBeUndefined();
        expect(detectSqliteWalSplitBrainSync(databasePath)).toBeUndefined();
        fs.renameSync(sidecarPath, `${sidecarPath}.original`);
        const stale = fs.openSync(sidecarPath, "wx");
        try {
          fs.renameSync(`${sidecarPath}.original`, sidecarPath);
          expect(detectSqliteWalSplitBrainSync(databasePath)).toMatchObject({
            databasePath,
            sidecarPath,
            descriptorInode: fs.fstatSync(stale, { bigint: true }).ino.toString(),
          });
        } finally {
          fs.closeSync(stale);
        }
        expect(detectSqliteWalSplitBrainSync(databasePath)).toBeUndefined();
      } finally {
        fs.closeSync(original);
      }
    },
  );

  it.runIf(process.platform === "linux").each([true, false])(
    "scans only at checkpoint and native close during retirement (delegated: %s)",
    async (delegated) => {
      const { writer, maintenance } = resources.wal();
      writer.exec("CREATE TABLE events (value TEXT NOT NULL);");
      if (delegated) {
        registerSqliteWalWorkerMaintenance(writer, async () => undefined);
      }
      await maintenance.stop();
      const read = vi.spyOn(fs, "readdirSync");
      const scans = () => read.mock.calls.filter(([dir]) => dir === "/proc/self/fd");
      const guard = vi.fn();
      registerNodeSqliteDisposeGuard(writer, guard);
      assertNodeSqliteDisposalAllowed(writer);
      disposeNodeSqliteDependents(writer);
      expect(guard.mock.calls).toEqual([["preflight"], ["preflight"]]);
      expect.soft(scans()).toHaveLength(0);
      expect(maintenance.close()).toBe(!delegated);
      expect.soft(scans()).toHaveLength(delegated ? 0 : 1);
      writer.close();
      expect(guard).toHaveBeenLastCalledWith("native");
      expect(scans()).toHaveLength(delegated ? 1 : 2);
    },
  );

  it.runIf(process.platform === "linux").each(["retire", "dispose"])(
    "lets %s close a removed database without touching one created later at its path",
    (method) => {
      const { writer, maintenance, databasePath } = resources.wal();
      writer.exec("CREATE TABLE events (value TEXT); INSERT INTO events VALUES ('removed');");
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      vi.spyOn(process, "abort").mockImplementation(() => {
        throw new Error("process abort intercepted");
      });
      const family = [databasePath, `${databasePath}-wal`, `${databasePath}-shm`];
      for (const file of family) {
        fs.unlinkSync(file);
      }
      const snapshot = () => family.map((file) => fs.readFileSync(file).toString("base64"));
      let created: string[] | undefined;
      registerNodeSqliteDisposeGuard(writer, (phase) => {
        if (phase === "native") {
          const later = resources.open(databasePath);
          later.exec(
            "PRAGMA journal_mode=WAL; CREATE TABLE events (value TEXT); INSERT INTO events VALUES ('later');",
          );
          created = snapshot();
        }
      });

      if (method === "retire") {
        expect(maintenance.close()).toBe(false);
        writer.close();
      } else {
        writer[Symbol.dispose]();
      }

      expect(kill).not.toHaveBeenCalled();
      expect(writer.isOpen).toBe(false);
      expect(created).toBeDefined();
      expect(snapshot()).toEqual(created);
    },
  );

  it.runIf(process.platform === "linux")(
    "stops before native close when a removed database returns without its sidecars",
    () => {
      const { writer, maintenance, databasePath } = resources.wal();
      writer.exec("CREATE TABLE events (value TEXT); INSERT INTO events VALUES ('stale');");
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      vi.spyOn(process, "abort").mockImplementation(() => {
        throw new Error("process abort intercepted");
      });
      fs.renameSync(databasePath, `${databasePath}.moved`);
      fs.unlinkSync(`${databasePath}-wal`);
      fs.unlinkSync(`${databasePath}-shm`);

      expect(maintenance.close()).toBe(false);
      expect(kill).not.toHaveBeenCalled();
      fs.renameSync(`${databasePath}.moved`, databasePath);

      expect(() => writer.close()).toThrow("process abort intercepted");
      expect(kill).toHaveBeenCalledWith(process.pid, "SIGKILL");
      expect(writer.isOpen).toBe(true);
    },
  );

  it.runIf(process.platform === "linux").each(["tick", "retire", "dispose"])(
    "avoids a hard kill on %s after the database file was replaced and leaves the new one alone",
    async (action) => {
      const clock = sqliteSchedulerClock();
      const { writer, maintenance, databasePath } = resources.wal({ checkpointIntervalMs: 100 });
      writer.exec("CREATE TABLE events (value TEXT); INSERT INTO events VALUES ('stale');");
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      vi.spyOn(process, "abort").mockImplementation(() => {
        throw new Error("process abort intercepted");
      });
      const family = [databasePath, `${databasePath}-wal`, `${databasePath}-shm`];
      for (const file of family) {
        fs.unlinkSync(file);
      }
      const restored = resources.open(databasePath);
      restored.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE events (value TEXT); INSERT INTO events VALUES ('restored');",
      );
      const snapshot = () => family.map((file) => fs.readFileSync(file).toString("base64"));
      const before = snapshot();

      if (action === "tick") {
        const requested = createDeferredCore();
        const release = onReplacedSqliteDatabaseStop(requested.resolve);
        try {
          await clock.advanceBy(100);
          await requested.promise;
        } finally {
          release();
        }
        expect(maintenance.health?.state).toBe("complete");
      } else if (action === "retire") {
        expect(maintenance.close()).toBe(true);
        writer.close();
      } else {
        writer[Symbol.dispose]();
      }

      expect(kill).not.toHaveBeenCalled();
      expect(writer.isOpen).toBe(action === "tick");
      expect(snapshot()).toEqual(before);
    },
  );

  it.runIf(process.platform === "linux").each([
    { owner: "a Gateway", stops: 1 },
    { owner: "a command", stops: 0 },
  ])(
    "requests $stops stops from $owner when OpenClaw publishes a new main database file",
    async ({ stops }) => {
      const clock = sqliteSchedulerClock();
      const { writer, databasePath } = resources.wal({ checkpointIntervalMs: 100 });
      writer.exec("CREATE TABLE events (value TEXT); PRAGMA wal_checkpoint(TRUNCATE);");
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      const requested = createDeferredCore();
      const onStop = vi.fn(requested.resolve);
      const release = stops ? onReplacedSqliteDatabaseStop(onStop) : undefined;
      try {
        const sourcePath = `${databasePath}.new`;
        fs.copyFileSync(databasePath, sourcePath);
        const identity = (file: string) => fs.lstatSync(file, { bigint: true });
        const bytes = fs.readFileSync(sourcePath);
        const expectedContent = { sha256: sha256Hex(bytes), sizeBytes: bytes.length };
        const image = await prepareVerifiedSqliteFile({
          sourcePath,
          sourceIdentity: identity(sourcePath),
          targetPath: databasePath,
          expectedContent,
          replaceExisting: {
            expectedIdentity: identity(databasePath),
            expectedContent,
            assertCustody: () => undefined,
          },
        });
        await image.publish();
        await image.cleanup();

        await clock.advanceBy(100);
        await clock.advanceBy(100);
        if (stops) {
          await requested.promise;
        }

        expect(onStop).toHaveBeenCalledTimes(stops);
        expect(kill).not.toHaveBeenCalled();
      } finally {
        release?.();
      }
    },
  );

  it.runIf(process.platform === "linux").each([
    { sidecars: "current", stops: 0 },
    { sidecars: "removed", stops: 1 },
  ])(
    "handles a generic store replacing its own database file with $sidecars sidecars",
    async ({ sidecars, stops }) => {
      const clock = sqliteSchedulerClock();
      const databasePath = resources.file();
      const writer = resources.open(databasePath);
      const maintenance = configureSqliteWalMaintenance(writer, {
        databasePath,
        checkpointIntervalMs: 100,
      });
      const requested = createDeferredCore();
      const onStop = vi.fn(requested.resolve);
      const release = onReplacedSqliteDatabaseStop(onStop);
      try {
        writer.exec("CREATE TABLE events (value TEXT);");
        const kill = vi.spyOn(process, "kill").mockReturnValue(true);
        vi.spyOn(process, "abort").mockImplementation(() => {
          throw new Error("process abort intercepted");
        });
        fs.copyFileSync(databasePath, `${databasePath}.new`);
        fs.renameSync(`${databasePath}.new`, databasePath);
        if (sidecars === "removed") {
          fs.unlinkSync(`${databasePath}-wal`);
          fs.unlinkSync(`${databasePath}-shm`);
        }

        await clock.advanceBy(100);
        if (stops) {
          await requested.promise;
        }

        expect(onStop).toHaveBeenCalledTimes(stops);
        expect(kill).not.toHaveBeenCalled();
      } finally {
        release();
        await maintenance.stop();
        maintenance.close();
      }
    },
  );

  it
    .runIf(process.platform === "linux")
    .each(["passive close", "truncating close", "native disposal"])(
    "leaves a restored WAL untouched on %s",
    (method) => {
      const { writer, maintenance, databasePath } = resources.wal();
      writer.exec(
        "CREATE TABLE events (value TEXT); INSERT INTO events VALUES ('main file'); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO events VALUES ('only in the log');",
      );
      const family = [databasePath, `${databasePath}-wal`];
      for (const file of family) {
        fs.copyFileSync(file, `${file}.backup`);
      }
      writer.exec("INSERT INTO events VALUES ('stale');");
      for (const file of family) {
        fs.renameSync(`${file}.backup`, file);
      }
      const restored = family.map((file) => fs.readFileSync(file).toString("base64"));

      const release = onReplacedSqliteDatabaseStop(() => undefined);
      try {
        if (method === "native disposal") {
          writer[Symbol.dispose]();
        } else {
          maintenance.close({
            checkpointMode: method === "passive close" ? "PASSIVE" : "TRUNCATE",
          });
          writer.close();
        }
      } finally {
        release();
      }

      expect(family.map((file) => fs.readFileSync(file).toString("base64"))).toEqual(restored);
      expect(resources.open(databasePath).prepare("SELECT value FROM events").all()).toEqual([
        { value: "main file" },
        { value: "only in the log" },
      ]);
    },
  );

  it.runIf(process.platform === "linux").each(["passive close", "native disposal"])(
    "empties the old WAL on %s so it cannot replay into a restored database",
    (method) => {
      const { writer, maintenance, databasePath } = resources.wal();
      writer.exec(
        "CREATE TABLE events (value TEXT); INSERT INTO events VALUES ('restored'); PRAGMA wal_checkpoint(TRUNCATE);",
      );
      fs.copyFileSync(databasePath, `${databasePath}.backup`);
      writer.exec("INSERT INTO events VALUES ('stale');");
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      vi.spyOn(process, "abort").mockImplementation(() => {
        throw new Error("process abort intercepted");
      });
      fs.unlinkSync(`${databasePath}-shm`);
      fs.renameSync(`${databasePath}.backup`, databasePath);

      const release = onReplacedSqliteDatabaseStop(() => undefined);
      try {
        if (method === "passive close") {
          expect(maintenance.close({ checkpointMode: "PASSIVE" })).toBe(true);
          writer.close();
        } else {
          writer[Symbol.dispose]();
        }
      } finally {
        release();
      }

      expect(kill).not.toHaveBeenCalled();
      expect(resources.open(databasePath).prepare("SELECT value FROM events").all()).toEqual([
        { value: "restored" },
      ]);
    },
  );

  it.runIf(process.platform === "linux").each([
    { tracked: true, method: "retire" },
    { tracked: false, method: "dispose" },
  ])("allows healthy $method during a short sidecar scan", async ({ tracked, method }) => {
    const clock = sqliteSchedulerClock();
    const { writer, maintenance } = resources.wal({ checkpointIntervalMs: 60_000 }, {}, tracked);
    writer.exec("CREATE TABLE events (value TEXT NOT NULL);");
    const prepare = vi.spyOn(writer, "prepare");
    const inspection = createDeferredCore<string[]>();
    const read = vi.spyOn(directoryFs, "readdir").mockReturnValueOnce(inspection.promise);
    const check = vi.spyOn(fs, "readdirSync");
    const disposed = vi.fn();
    const guard = vi.fn();
    registerNodeSqliteDisposeGuard(writer, guard);
    registerNodeSqliteDisposeCallback(writer, disposed);

    const running = clock.advanceBy(10_000);
    try {
      expect(read).toHaveBeenCalledWith("/proc/self/fd");
      if (method === "retire") {
        expect(maintenance.close()).toBe(true);
        writer.close();
      } else {
        writer[Symbol.dispose]();
      }
      expect(check).toHaveBeenCalledWith("/proc/self/fd");
      expect(writer.isOpen).toBe(false);
      expect(guard.mock.calls).toEqual([["native"]]);
      expect(disposed).toHaveBeenCalledOnce();
      prepare.mockClear();
    } finally {
      inspection.resolve([]);
      await running;
    }
    expect(prepare).not.toHaveBeenCalled();
    expect(clock.armedAtMs).toBeNull();
  });

  it.runIf(process.platform === "linux")(
    "keeps descriptor enumeration asynchronous on short and full maintenance ticks",
    async () => {
      const clock = sqliteSchedulerClock();
      const { writer } = resources.wal({ checkpointIntervalMs: 15_000 });
      const prepare = vi.spyOn(writer, "prepare");
      const scan = vi.spyOn(fs, "readdirSync");
      const inspect = vi.spyOn(fs.promises, "readdir");
      await clock.advanceBy(10_000);
      expect(inspect).toHaveBeenCalledWith("/proc/self/fd");
      await clock.advanceBy(5_000);
      expect(
        prepare.mock.calls.filter(([sql]) => sql === "PRAGMA wal_checkpoint(PASSIVE);"),
      ).toHaveLength(2);
      expect(scan).not.toHaveBeenCalledWith("/proc/self/fd");
    },
  );

  it.each(["closed", "reused"] as const)(
    "discards a stale mismatch when its descriptor was %s during target inspection",
    async (retirement) => {
      const databasePath = resources.file();
      const db = resources.open(databasePath);
      const identity = fs.statSync(databasePath, { bigint: true });
      const target = createDeferredCore<fs.BigIntStats>();
      const inspecting = createDeferredCore();
      vi.spyOn(directoryFs, "readdir").mockResolvedValue(["42"]);
      vi.spyOn(fs.promises, "readlink").mockResolvedValue(`${databasePath}-wal`);
      const descriptor = vi
        .spyOn(fs, "fstat")
        .mockImplementation((_fd, _options, callback) => callback(null, identity));
      vi.spyOn(fs.promises, "stat").mockImplementation(async () => {
        inspecting.resolve();
        return target.promise;
      });
      const observation = detectSqliteWalSplitBrain(databasePath);
      await inspecting.promise;
      descriptor.mockImplementation((_fd, _options, callback) => {
        if (retirement === "closed") {
          callback(Object.assign(new Error("closed"), { code: "EBADF" }), identity);
        } else {
          callback(null, Object.assign({}, identity, { ino: identity.ino + 1n }));
        }
      });
      target.resolve(Object.assign({}, identity, { ino: identity.ino + 2n }));
      expect(await observation).toBeUndefined();
      expect(db.isOpen).toBe(true);
    },
  );

  it.runIf(process.platform === "linux").each(["checkpoint", "cleanup"])(
    "guards the temporary state connection used for lease release before %s",
    (action) => {
      const databasePath = resources.file();
      const marker = `${databasePath}.writeback`;
      const child = childProcess.spawnSync(
        process.execPath,
        [
          ...resolveRuntimeWorkerArgv(
            resolveRuntimeWorkerUrl(sqliteMaintenanceEntrypoints.walReplacement),
          ),
          "startup",
          databasePath,
          marker,
          action,
        ],
        { encoding: "utf8", timeout: 15_000 },
      );
      expect(child.error).toBeUndefined();
      expect(child.signal, child.stderr).toBe("SIGKILL");
      expect(child.stderr).toContain("sqlite_wal_sidecar_identity_mismatch");
      expect(fs.existsSync(marker)).toBe(false);
      const seed = fs.readFileSync(`${databasePath}.seed`);
      expect(fs.readFileSync(databasePath).equals(seed)).toBe(true);
    },
    20_000,
  );

  it.runIf(process.platform === "linux").each([
    ["main", "tick", "open"],
    ["worker", "tick", "open"],
    ["agent", "tick", "open"],
    ["agent", "deferred", "open"],
    ["agent", "deferred-flush", "open"],
    ["shared", "tick", "open"],
    ["agent", "close", "open"],
    ["shared", "close", "open"],
    ["shared", "checkpoint", "open"],
    ["shared", "dispose", "open"],
    ["agent", "close", "exited"],
    ["shared", "close", "exited"],
    ["heartbeat", "close", "exited"],
    ["shared", "checkpoint", "exited"],
    ["shared", "dispose", "exited"],
  ] as const)(
    "preserves the replacement WAL family through containment and reopen for %s on %s (peer %s)",
    async (thread, action, peer) => {
      const tempDir = tempDirs.make("openclaw-sqlite-wal-replacement-");
      const databasePath =
        thread === "heartbeat"
          ? resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: tempDir })
          : path.join(tempDir, "state.sqlite");
      const staleCloseMarker = path.join(tempDir, "stale-close-marker");
      const { DatabaseSync } = requireNodeSqlite();
      const registered = thread === "agent" || thread === "shared" || thread === "heartbeat";
      if (!registered) {
        const seed = new DatabaseSync(databasePath);
        seed.exec(
          "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE events (value TEXT PRIMARY KEY);",
        );
        seed.prepare("INSERT INTO events VALUES (?)").run("base");
        seed.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        seed.close();
        fs.copyFileSync(databasePath, `${databasePath}.seed`);
      }

      const spawnRole = (role: "current" | "stale", readyLine: string) => {
        let stdout = "";
        let stderr = "";
        const survived = createDeferredCore();
        const childRole = role === "current" ? role : thread === "main" ? "stale" : thread;
        const child = spawn(
          process.execPath,
          [
            ...resolveRuntimeWorkerArgv(
              resolveRuntimeWorkerUrl(sqliteMaintenanceEntrypoints.walReplacement),
            ),
            childRole,
            databasePath,
            staleCloseMarker,
            action,
          ],
          {
            env: { ...process.env, OPENCLAW_TEST_CONSOLE: "1" },
            stdio: ["ignore", "pipe", "pipe", "ipc"],
          },
        );
        const childStdout = expectDefined(child.stdout, "WAL fixture stdout");
        const childStderr = expectDefined(child.stderr, "WAL fixture stderr");
        const ready = new Promise<void>((resolve, reject) => {
          childStdout.on("data", (chunk) => {
            stdout += chunk;
            if (stdout.includes(readyLine)) {
              resolve();
            }
          });
          child.once("error", reject);
          child.once("close", (code, signal) => {
            if (!stdout.includes(readyLine)) {
              reject(new Error(`${role} exited before ready (${code}/${signal}): ${stderr}`));
            }
          });
        });
        childStderr.on("data", (chunk) => (stderr += chunk));
        child.on("message", (message) => {
          if (message === "survived") {
            survived.resolve();
          }
        });
        const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) => {
            child.once("close", (code, signal) => resolve({ code, signal }));
          },
        );
        return { child, closed, ready, survived: survived.promise, stderr: () => stderr };
      };

      const stale = spawnRole("stale", "stale-ready");
      let current: ReturnType<typeof spawnRole> | undefined;
      try {
        await stale.ready;
        const originalIdentity = fs.statSync(databasePath, { bigint: true });
        fs.unlinkSync(`${databasePath}-wal`);
        fs.unlinkSync(`${databasePath}-shm`);
        // Exercise shutdown before the first scan with the original main database still in place.
        if (thread !== "main" && action === "tick") {
          fs.unlinkSync(databasePath);
          fs.copyFileSync(`${databasePath}.seed`, databasePath);
          const replacementIdentity = fs.statSync(databasePath, { bigint: true });
          expect([replacementIdentity.dev, replacementIdentity.ino]).not.toEqual([
            originalIdentity.dev,
            originalIdentity.ino,
          ]);
        }
        current = spawnRole("current", "current-ready");
        await current.ready;
        if (peer === "exited") {
          // A surviving peer can prevent SQLite's last-close checkpoint. Leave
          // its committed WAL in place with no peer lock protecting the family.
          expect(current.child.kill("SIGKILL")).toBe(true);
          expect(await current.closed).toEqual({ code: null, signal: "SIGKILL" });
          current = undefined;
        }
        const snapshot = () =>
          [databasePath, `${databasePath}-wal`, `${databasePath}-shm`].map((file) =>
            fs.readFileSync(file),
          );
        const before = snapshot();

        let containmentWatchdogFired = false;
        const timeout = setTimeout(() => {
          containmentWatchdogFired = true;
          stale.child.kill("SIGKILL");
        }, 20_000);
        let childResult: Awaited<typeof stale.closed>;
        try {
          if (registered) {
            stale.child.send(action);
          }
          childResult = await Promise.race([
            stale.closed,
            stale.survived.then(() => {
              throw new Error(`WAL ${action} returned before fatal containment`);
            }),
          ]);
        } finally {
          clearTimeout(timeout);
        }

        expect(childResult, stale.stderr()).toEqual({ code: null, signal: "SIGKILL" });
        expect(containmentWatchdogFired).toBe(false);
        if (action === "deferred-flush") {
          expect(fs.readFileSync(`${staleCloseMarker}.admission`, "utf8")).toBe("entered");
        }
        if (fs.existsSync(staleCloseMarker)) {
          throw new Error(`Stale connection reached ${fs.readFileSync(staleCloseMarker, "utf8")}`);
        }
        for (const [index, file] of snapshot().entries()) {
          expect(file.equals(expectDefined(before[index], "original SQLite file"))).toBe(true);
        }
        const fatalEvents = stale
          .stderr()
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line))
          .filter((event) => event.event === "sqlite_wal_sidecar_identity_mismatch");
        expect(fatalEvents).toHaveLength(1);
        expect(fatalEvents[0]).toMatchObject({
          level: "fatal",
          subsystem: "infra/sqlite-wal",
          message: "SQLite WAL sidecar identity mismatch; terminating without SQLite cleanup",
          databasePath,
          databaseLabel:
            thread === "agent"
              ? "openclaw-agent:main"
              : registered
                ? "openclaw-state"
                : "replacement-family-test",
          pid: stale.child.pid,
          descriptorDevice: expect.stringMatching(/^\d+$/u),
          descriptorInode: expect.stringMatching(/^\d+$/u),
        });
        expect([`${databasePath}-wal`, `${databasePath}-shm`]).toContain(
          fatalEvents[0].sidecarPath,
        );
      } finally {
        if (stale.child.exitCode === null && stale.child.signalCode === null) {
          stale.child.kill("SIGKILL");
        }
        await stale.closed;
        if (current && current.child.exitCode === null && current.child.signalCode === null) {
          current.child.kill("SIGKILL");
        }
        if (current) {
          await current.closed;
        }
      }

      const reopened = new DatabaseSync(databasePath);
      try {
        expect(reopened.prepare("PRAGMA integrity_check;").get()).toEqual({
          integrity_check: "ok",
        });
        expect(reopened.prepare("SELECT value FROM events ORDER BY value").all()).toEqual([
          { value: "base" },
          { value: "current" },
        ]);
      } finally {
        reopened.close();
      }
    },
    30_000,
  );

  it.runIf(process.platform === "linux").each(["EMFILE", "EACCES", "EPERM"])(
    "keeps scheduled and explicit checks active after a synchronous %s",
    async (code) => {
      const clock = sqliteSchedulerClock();
      const { writer, maintenance } = resources.wal({ checkpointIntervalMs: 100 });
      writer.exec("CREATE TABLE events (value TEXT NOT NULL);");
      const scheduled = vi.spyOn(directoryFs, "readdir");
      const explicit = vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => {
        throw Object.assign(new Error("descriptor lookup failed"), { code });
      });

      expect(maintenance.checkpoint()).toBe(true);
      await clock.advanceBy(100);
      expect(scheduled).toHaveBeenCalledWith("/proc/self/fd");
      explicit.mockClear();
      expect(maintenance.checkpoint()).toBe(true);
      expect(explicit).toHaveBeenCalledWith("/proc/self/fd");
    },
  );

  it.runIf(process.platform === "linux").each([
    { operation: "readlink", code: "EPERM", initialMs: 10_000, nextMs: 5_000 },
    { operation: "stat", code: "EACCES", initialMs: 100, nextMs: 100 },
  ] as const)(
    "keeps scheduled and close checks after a denied $operation",
    async ({ operation, code, initialMs, nextMs }) => {
      const clock = sqliteSchedulerClock();
      const { writer, maintenance } = resources.wal({
        checkpointIntervalMs: operation === "readlink" ? 15_000 : initialMs,
      });
      writer.exec("CREATE TABLE events (value TEXT NOT NULL);");
      const scheduled = observeScheduledCheckpoint(writer);
      const scans = vi.spyOn(directoryFs, "readdir");
      const deny = async (pathname: fs.PathLike): Promise<never> => {
        throw Object.assign(new Error("access denied"), { code, path: pathname });
      };
      const probe =
        operation === "readlink"
          ? vi.spyOn(fs.promises, "readlink").mockImplementationOnce(deny)
          : vi.spyOn(fs.promises, "stat").mockImplementationOnce(deny);

      await clock.advanceBy(initialMs);
      expect(probe).toHaveBeenCalled();
      scheduled.expectPass(true);
      scans.mockClear();
      writer.exec("INSERT INTO events VALUES ('next')");
      await clock.advanceBy(nextMs);
      expect(scans).toHaveBeenCalledWith("/proc/self/fd");
      scheduled.expectPass(false);
      expect(maintenance.close()).toBe(true);
      expect(scheduled.read).toHaveBeenCalledWith("/proc/self/fd");
    },
  );

  it.runIf(process.platform === "linux").each(["EACCES", "EPERM", "ENOENT"])(
    "rechecks synchronously before scheduled writeback after procfs %s",
    async (code) => {
      const clock = sqliteSchedulerClock();
      const { writer, maintenance } = resources.wal({ checkpointIntervalMs: 100 });
      const scheduled = observeScheduledCheckpoint(writer);
      const readdir = vi.spyOn(fs.promises, "readdir").mockImplementationOnce(async () => {
        throw Object.assign(new Error("restricted procfs"), {
          code,
          path: "/proc/self/fd",
        });
      });
      writer.exec("CREATE TABLE events (value TEXT NOT NULL);");

      await clock.advanceBy(100);
      expect(readdir).toHaveBeenCalledTimes(1);
      scheduled.expectPass(true);
      expect(() => writer.prepare("INSERT INTO events VALUES (?)").run("still-open")).not.toThrow();

      await clock.advanceBy(100);

      expect(readdir).toHaveBeenCalledTimes(code === "ENOENT" ? 2 : 1);
      scheduled.expectPass(code !== "ENOENT");
      expect(writer.isOpen).toBe(true);

      const synchronous = scheduled.read;
      expect(maintenance.checkpoint()).toBe(true);
      expect(synchronous).toHaveBeenCalledWith("/proc/self/fd");
      synchronous.mockClear();
      expect(maintenance.close()).toBe(true);
      expect(synchronous).toHaveBeenCalledWith("/proc/self/fd");
    },
  );

  it("does not run an oversized checkpoint interval immediately", async () => {
    vi.useFakeTimers();
    const db = createMockDb();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");

    const maintenance = configureSqliteWalMaintenance(db, {
      checkpointIntervalMs: Number.MAX_SAFE_INTEGER,
    });

    await vi.advanceTimersByTimeAsync(1);
    expect(maintenance.health).toBeUndefined();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(db["prepare"]).toHaveBeenCalledWith("PRAGMA wal_checkpoint(PASSIVE);");
    expect(db["exec"]).not.toHaveBeenCalledWith("PRAGMA incremental_vacuum(8);");
    await maintenance.stop();
    maintenance.close();
  });

  it("honors explicit checkpoint mode overrides for periodic and close checkpoints", () => {
    vi.useFakeTimers();
    const db = createMockDb();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");

    const maintenance = configureSqliteWalMaintenance(db, {
      checkpointIntervalMs: 100,
      checkpointMode: "FULL",
    });

    vi.advanceTimersByTime(100);
    expect(db["prepare"]).toHaveBeenCalledWith("PRAGMA wal_checkpoint(FULL);");
    expect(db["exec"]).toHaveBeenCalledWith("PRAGMA incremental_vacuum(8);");

    expect(maintenance.close({ checkpointMode: "PASSIVE" })).toBe(true);
    expect(db["prepare"]).toHaveBeenLastCalledWith("PRAGMA wal_checkpoint(PASSIVE);");
  });

  it("reports checkpoint errors without throwing from background maintenance", () => {
    const db = createMockDb();
    const error = new Error("busy");
    const onCheckpointError = vi.fn();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.mocked(db["prepare"]).mockImplementation((sql) => {
      if (sql.includes("wal_checkpoint")) {
        throw error;
      }
      return {
        get: vi.fn(() => ({
          journal_mode: sql === "PRAGMA journal_mode = WAL;" ? "wal" : "delete",
        })),
      } as unknown as ReturnType<DatabaseSync["prepare"]>;
    });

    const maintenance = configureSqliteWalMaintenance(db, {
      checkpointIntervalMs: 0,
      onCheckpointError,
    });

    expect(maintenance.checkpoint()).toBe(false);
    expect(onCheckpointError).toHaveBeenCalledWith(error);
    expect(maintenance.health).toMatchObject({
      state: "error",
      error: "busy",
      logFrames: null,
      checkpointedFrames: null,
      consecutiveBlocked: 0,
      lastCompletedAtMs: null,
      warning: true,
    });
  });

  it.each([
    { databaseMiB: 1, walMiB: 64, excess: 0, warning: false },
    { databaseMiB: 128, walMiB: 256, excess: 1, warning: true },
  ])(
    "warns on the first blocked checkpoint only above the size-derived limit: $databaseMiB/$walMiB MiB + $excess",
    ({ databaseMiB, walMiB, excess, warning }) => {
      const databasePath = path.join(tempDirs.make("openclaw-wal-health-size-"), "state.sqlite");
      fs.writeFileSync(databasePath, "");
      fs.writeFileSync(`${databasePath}-wal`, "");
      fs.truncateSync(databasePath, databaseMiB * 1024 * 1024);
      fs.truncateSync(`${databasePath}-wal`, walMiB * 1024 * 1024 + excess);
      const db = createMockDb({ busy: 0, log: 8, checkpointed: 5 });
      const maintenance = configureSqliteWalMaintenance(db, {
        databasePath,
        checkpointIntervalMs: 0,
        checkpointMode: "PASSIVE",
      });
      expect(maintenance.checkpoint()).toBe(false);
      expect(maintenance.health).toMatchObject({
        state: "blocked",
        consecutiveBlocked: 1,
        warning,
      });
    },
  );

  it("retries the WAL transition when SQLite bypasses the busy handler", () => {
    const db = createMockDb();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    let journalModeAttempts = 0;
    vi.mocked(db["prepare"]).mockReturnValue({
      get: vi.fn(() => {
        if (journalModeAttempts++ === 0) {
          throw Object.assign(new Error("database is locked"), {
            code: "ERR_SQLITE_ERROR",
            errcode: 5,
          });
        }
        return { journal_mode: "wal" };
      }),
    } as unknown as ReturnType<DatabaseSync["prepare"]>);

    configureSqliteConnectionPragmas(db, {
      busyTimeoutMs: 50,
      checkpointIntervalMs: 0,
    });

    expect(journalModeAttempts).toBe(2);
    expect(
      vi.mocked(db["exec"]).mock.calls.filter(([sql]) => sql.startsWith("PRAGMA busy_timeout")),
    ).toEqual([
      ["PRAGMA busy_timeout = 50"],
      ["PRAGMA busy_timeout = 0"],
      ["PRAGMA busy_timeout = 50"],
    ]);
  });

  it("rejects a WAL transition that SQLite silently declines", () => {
    const db = createMockDb();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.mocked(db["prepare"]).mockImplementation(
      (sql) =>
        ({
          get: vi.fn(() => ({
            journal_mode: sql === "PRAGMA journal_mode = WAL;" ? "delete" : "wal",
          })),
        }) as unknown as ReturnType<DatabaseSync["prepare"]>,
    );

    expect(() =>
      configureSqliteConnectionPragmas(db, {
        busyTimeoutMs: 50,
        checkpointIntervalMs: 0,
        databaseLabel: "test-db",
      }),
    ).toThrow("test-db could not enable WAL; SQLite kept journal_mode=delete");
  });

  it("preserves incremental auto-vacuum initialization after empty schema admission", () => {
    const db = resources.open(resources.file(), {}, true);
    admitSqliteSchema(db);
    const probes = resources.count(db, "pageCount", /^PRAGMA page_count$/);

    configureSqlitePreSchemaPragmas(db);

    expect(probes.counts.pageCount).toBe(1);
    expect(db.prepare("PRAGMA auto_vacuum").get()).toMatchObject({ auto_vacuum: 2 });
  });

  it("skips freshness probes for admitted nonempty databases across reopen", () => {
    const pathname = resources.file();
    const db = resources.open(pathname, {}, true);
    admitSqliteSchema(db);
    db.exec(
      "PRAGMA auto_vacuum = FULL; CREATE TABLE payload (value INTEGER); INSERT INTO payload VALUES (7);",
    );
    admitSqliteSchema(db);
    const probes = resources.count(db, "pageCount", /^PRAGMA page_count$/);

    configureSqlitePreSchemaPragmas(db);

    expect(probes.counts.pageCount).toBe(0);
    expect(db.prepare("PRAGMA auto_vacuum").get()).toMatchObject({ auto_vacuum: 1 });
    db.close();

    const reopened = resources.open(pathname, {}, true);
    admitSqliteSchema(reopened);
    const reopenedProbes = resources.count(reopened, "pageCount", /^PRAGMA page_count$/);
    configureSqlitePreSchemaPragmas(reopened);

    expect(reopenedProbes.counts.pageCount).toBe(0);
    expect(reopened.prepare("PRAGMA auto_vacuum").get()).toMatchObject({ auto_vacuum: 1 });
    expect(reopened.prepare("SELECT value FROM payload").get()).toMatchObject({ value: 7 });
  });

  it("configures lock retry before inspecting a fresh database header", () => {
    const db = createMockDb();
    vi.mocked(db["prepare"]).mockImplementation(
      (sql: string) =>
        ({
          get: vi.fn(() => (sql === "PRAGMA page_count" ? { page_count: 0 } : undefined)),
        }) as unknown as ReturnType<DatabaseSync["prepare"]>,
    );

    configureSqlitePreSchemaPragmas(db, { busyTimeoutMs: 5000 });

    expect(db["exec"]).toHaveBeenNthCalledWith(1, "PRAGMA busy_timeout = 5000");
    expect(db["prepare"]).toHaveBeenCalledWith("PRAGMA page_count");
    expect(db["exec"]).toHaveBeenNthCalledWith(2, "PRAGMA auto_vacuum = INCREMENTAL;");
    expect(vi.mocked(db["exec"]).mock.invocationCallOrder[0]).toBeLessThan(
      expectDefined(
        vi.mocked(db["prepare"]).mock.invocationCallOrder[0],
        'vi.mocked(db["prepare"]).mock.invocationCallOrder[0] test invariant',
      ),
    );
  });
});

describe("SQLite connection pragma acquisition", () => {
  it("releases unpublished maintenance when a connection pragma fails", () => {
    const pragma = "synchronous = NORMAL";
    vi.useFakeTimers();
    const dbPath = resources.file();
    const db = resources.open(dbPath);
    const failure = new Error("connection pragma failed");
    db.exec("CREATE TABLE payload (value TEXT); INSERT INTO payload VALUES ('committed');");
    const execSpy = spySqliteExec(db, (sql) => {
      if (sql === `PRAGMA ${pragma};`) {
        expect(vi.getTimerCount()).toBe(1);
        throw failure;
      }
    });
    const acquire = () =>
      configureSqliteConnectionPragmas(db, {
        databasePath: dbPath,
        foreignKeys: true,
        synchronous: "NORMAL",
      });
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(acquire).toThrow(failure);
      expect(vi.getTimerCount()).toBe(0);
      expect(db.isOpen).toBe(true);
    }
    execSpy.mockRestore();
    const maintenance = acquire();
    try {
      expect(db.prepare("SELECT value FROM payload").all()).toEqual([{ value: "committed" }]);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      maintenance.close();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains the pragma failure when maintenance cleanup also throws", () => {
    vi.useFakeTimers();
    const dbPath = resources.file();
    const db = resources.open(dbPath);
    const failure = new Error("connection pragma failed");
    const checkpointFailure = new Error("checkpoint failed");
    const reportFailure = new Error("checkpoint error reporting failed");
    spySqliteExec(db, (sql) => {
      if (sql === "PRAGMA foreign_keys = ON;") {
        throw failure;
      }
    });
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.startsWith("PRAGMA wal_checkpoint")) {
        throw checkpointFailure;
      }
      return prepare(sql);
    });
    const caught = thrownBy(() => {
      configureSqliteConnectionPragmas(db, {
        databasePath: dbPath,
        foreignKeys: true,
        onCheckpointError: () => {
          throw reportFailure;
        },
      });
    });
    expect(caught).toBeInstanceOf(AggregateError);
    expect(caught).toMatchObject({ cause: failure, errors: [failure, reportFailure] });
    expect(vi.getTimerCount()).toBe(0);
    expect(db.isOpen).toBe(true);
  });
});

it.runIf(process.platform !== "win32").each(["apfs", "unknown", "failed", "aliased"])(
  "preserves a WAL peer through a mount timeout only with canonical APFS evidence: %s",
  (classification) => {
    const root = fs.realpathSync(tempDirs.make("openclaw-wal-mount-timeout-"));
    const directory = path.join(root, "database");
    fs.mkdirSync(directory);
    const alias = path.join(root, "alias");
    if (classification === "aliased") {
      fs.symlinkSync(directory, alias);
    }
    const databasePath = path.join(
      classification === "aliased" ? alias : directory,
      "state.sqlite",
    );
    const first = resources.open(databasePath);
    first.exec("PRAGMA journal_mode=WAL; CREATE TABLE records(value TEXT);");
    const second = resources.open(databasePath);
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.spyOn(fs, "readFileSync").mockImplementation(() => {
      throw new Error("no proc mountinfo");
    });
    vi.spyOn(childProcess, "execFileSync").mockImplementation(() => {
      throw Object.assign(new Error("mount classification timed out"), { code: "ETIMEDOUT" });
    });
    vi.mocked(probeTreeClone).mockImplementation(() => {
      if (classification === "failed") {
        throw new Error("native filesystem inspection failed");
      }
      return classification === "unknown" ? undefined : "apfs";
    });
    const configureSecond = () =>
      resources.maintain(second, { databasePath, checkpointIntervalMs: 0 });
    if (classification === "apfs") {
      configureSecond();
      second.exec("INSERT INTO records VALUES ('second');");
    } else {
      expect(configureSecond).toThrow(/database is locked/);
    }
    first.exec("INSERT INTO records VALUES ('first');");
    expect(first.prepare("PRAGMA journal_mode;").get()).toEqual({ journal_mode: "wal" });
    expect(first.prepare("SELECT value FROM records ORDER BY value").all()).toEqual(
      classification === "apfs" ? [{ value: "first" }, { value: "second" }] : [{ value: "first" }],
    );
  },
);
