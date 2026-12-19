import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createDeferredCore } from "../shared/deferred.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { sqliteReadOnlyWorkerRequestArgs } from "./sqlite-readonly-worker-protocol.js";
import {
  captureSqliteReadOnlyWorkerLaunch,
  createScopedSqliteReadOnlyWorker,
  readSqliteInspectionBudgetAsync,
  resolveAggregateSqliteInspectionTimeoutMs,
  runSqliteReadOnlyWorker,
  runSqliteReadOnlyWorkerSync,
  withSqliteReadOnlyWorkerScope,
} from "./sqlite-readonly-worker.js";
import {
  forkSqlitePrivateSnapshot,
  prepareSqliteReadOnlyLocation,
  startSqliteReadOnlyLocationAsync,
} from "./sqlite-snapshot-source.js";
import { allocateWorkerOwnedSqliteSnapshotDirectory } from "./sqlite-snapshot-staging-allocation.js";
import { captureSqliteSnapshotStagingOwner } from "./sqlite-snapshot-staging-owner.js";
import { waitForGate } from "./sqlite-snapshot-staging-owner.test-support.js";
import { closeDefaultRetainedNativeWorkerSource } from "./worker-native-lifecycle.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { mockChildProcesses } = await import("./sqlite-readonly.test-support.js");
  return mockChildProcesses(actual);
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.runIf(process.platform === "linux")(
  "preserves a large diagnostic across nonblocking worker stdout",
  async () => {
    const root = tempDirs.make("sqlite-large-diagnostic-");
    const pathname = path.join(root, "source.sqlite");
    const diagnostic =
      "synthetic SQLite inspection failure: " + "\u0001".repeat(90_000) + ":end ⚡";
    const payloadBytes = Buffer.byteLength(JSON.stringify({ ok: false, message: diagnostic }));
    expect(payloadBytes).toBeGreaterThan(512 * 1024);
    expect(payloadBytes).toBeLessThan(1024 * 1024);
    const preload = path.join(root, "large-diagnostic.mjs");
    // Inject a deterministic native-boundary error only in the real child. Native
    // ENAMETOOLONG messages are truncated by Bun before the worker serializes them.
    fs.writeFileSync(
      preload,
      `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const openSync = fs.openSync;
      fs.openSync = function (file, ...args) {
        if (file === ${JSON.stringify(pathname)}) {
          throw new Error("synthetic SQLite inspection failure: " + "\\u0001".repeat(90_000) + ":end ⚡");
        }
        return openSync.call(this, file, ...args);
      };
      syncBuiltinESMExports();
      // Exercise a nonblocking pipe/socket even before startup imports touch stdout.
      process.stdout._handle.setBlocking(false);
    `,
    );
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    let response: ReturnType<typeof actual.spawnSync> | undefined;
    vi.mocked(spawnSync).mockImplementationOnce((file, args, options) => {
      response = actual.spawnSync(file, ["--import", preload, ...(args ?? [])], options);
      return response;
    });
    let failure: unknown;
    try {
      runSqliteReadOnlyWorkerSync(pathname, undefined, "file-generation");
    } catch (error) {
      failure = error;
    }
    expect(response?.error).toBeUndefined();
    expect(response?.status).toBe(1);
    expect(response?.stderr).toBe("");
    expect(Buffer.byteLength(String(response?.stdout))).toBe(payloadBytes);
    expect(failure).toBeInstanceOf(Error);
    const expectedFailure = `SQLite read-only worker ${diagnostic}`;
    expect((failure as Error).message.length).toBe(expectedFailure.length);
    expect((failure as Error).message).toBe(expectedFailure);
  },
);

const openDatabase = (location: string, readOnly = false) =>
  new (requireNodeSqlite().DatabaseSync)(location, { readOnly });
const witnessSql = (value: string) =>
  `CREATE TABLE witness (value TEXT); INSERT INTO witness VALUES ('${value}');`;
type Worker = ReturnType<typeof createScopedSqliteReadOnlyWorker>;
beforeEach(() => {
  vi.mocked(execFile).mockReset();
  vi.mocked(spawn).mockClear();
  vi.mocked(spawnSync).mockClear();
});

function createDatabase(sql = ""): string {
  const source = path.join(tempDirs.make("openclaw-snapshot-budget-"), "source.sqlite");
  using database = openDatabase(source);
  if (sql) {
    database.exec(sql);
  }
  return source;
}

async function withWorker<T>(
  run: (worker: Worker) => Promise<T>,
  launch: Parameters<
    typeof createScopedSqliteReadOnlyWorker
  >[0] = captureSqliteReadOnlyWorkerLaunch(),
) {
  const worker = createScopedSqliteReadOnlyWorker(launch);
  try {
    return await run(worker);
  } finally {
    await worker.close();
  }
}

async function readSnapshotVersion(source: string) {
  const stagingRoot = tempDirs.make("openclaw-scoped-snapshot-");
  const location = await runSqliteReadOnlyWorker(source, { mode: "sync", stagingRoot });
  return readQueries(location, "PRAGMA user_version")[0]?.user_version;
}

function readQueries(location: string, ...queries: string[]) {
  using snapshot = openDatabase(location, true);
  return queries.map((sql) => snapshot.prepare(sql).get());
}

it.for(["caller", "shutdown"] as const)(
  "retires an owned snapshot after %s cancellation during native staging",
  { timeout: 10_000 },
  async (ending, { signal }) => {
    const source = createDatabase();
    const sourceBefore = fs.readFileSync(source);
    const root = tempDirs.make("openclaw-snapshot-cancel-allocation-");
    const preload = path.join(root, "hold-allocation.mjs");
    const ready = path.join(root, "ready");
    fs.writeFileSync(
      preload,
      `import fs from "node:fs";
const copy = ["sync", "async", "staged-sync", "staged-async"].some(mode => process.argv.includes(mode));
let held = false;
const hold = () => {
  if (copy && !held) {
    held = true;
    fs.writeFileSync(${JSON.stringify(ready)}, "ready");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
};
for (const method of ["mkdtempSync", "chmodSync"]) {
  const original = fs[method];
  fs[method] = (target, ...args) => {
    const result = original(target, ...args);
    if (String(method === "mkdtempSync" ? result : target).startsWith(${JSON.stringify(`${root}${path.sep}`)})) hold();
    return result;
  };
}
const open = fs.openSync;
let sourceOpens = 0;
fs.openSync = (pathname, ...args) => {
  const descriptor = open(pathname, ...args);
  if (pathname === ${JSON.stringify(source)} && ++sourceOpens === 2) hold();
  return descriptor;
};
`,
    );
    const entered = createDeferredCore();
    const watcher = fs.watch(root, (_event, filename) => {
      if (filename === "ready") {
        entered.resolve();
      }
    });
    const controller = new AbortController();
    const reason = new Error("snapshot caller canceled during allocation");
    const { env, cwd } = captureSqliteReadOnlyWorkerLaunch();
    const request = captureSqliteSnapshotStagingOwner().start(
      {
        type: "prepare",
        root,
        pathname: source,
        allowLegacyWorker: false,
        preserveSourceArtifacts: ending === "shutdown",
        deadlineOwnedByCaller: false,
        launch: {
          env: {
            ...env,
            ...(process.versions.bun
              ? { BUN_OPTIONS: `--preload=${pathToFileURL(preload).href}` }
              : { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }),
          },
          cwd,
          transport: { kind: "native" },
        },
      },
      controller.signal,
    );
    const pending = request.result;
    void pending.catch(() => {});
    let shutdown: Promise<void> | undefined;
    try {
      await withinTest(waitForGate({ entered }, pending), signal);
      if (ending === "shutdown") {
        shutdown = closeDefaultRetainedNativeWorkerSource();
      } else {
        controller.abort(reason);
      }
      await withinTest(expect(pending).rejects.toThrow("snapshot preparation"), signal);
      await shutdown;
      await request.startClose().result;
      expect(fs.readdirSync(root).toSorted()).toEqual(["hold-allocation.mjs", "ready"]);
      expect(fs.readFileSync(source)).toEqual(sourceBefore);
    } finally {
      watcher.close();
      controller.abort(reason);
      await Promise.allSettled([pending, request.startClose().result, shutdown]);
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
        }
      }
    }
  },
);

describe("scoped SQLite read-only children", () => {
  it("preserves selected Node compiler flags in scoped snapshot children", async () => {
    const source = createDatabase(witnessSql("preserved"));
    const root = tempDirs.make("openclaw-scoped-compiler-policy-");
    const observed = path.join(root, "exec-argv.json");
    const preload = path.join(root, "compiler-policy.mjs");
    fs.writeFileSync(
      preload,
      `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify(process.execArgv));`,
    );
    const originalExecArgv = process.execArgv;
    process.execArgv = [...originalExecArgv, "--no-concurrent-sparkplug"];
    try {
      await withWorker(
        async (worker) => {
          const location = await worker.run(source, { mode: "sync", stagingRoot: root });
          if (typeof location !== "string") {
            throw new Error("Expected a snapshot location");
          }
          expect(readQueries(location, "SELECT value FROM witness")).toEqual([
            { value: "preserved" },
          ]);
          expect(JSON.parse(fs.readFileSync(observed, "utf8"))).toContain(
            "--no-concurrent-sparkplug",
          );
        },
        captureSqliteReadOnlyWorkerLaunch({
          ...process.env,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`]
            .filter(Boolean)
            .join(" "),
        }),
      );
    } finally {
      process.execArgv = originalExecArgv;
    }
  });

  it("forks through retained IPC and joins cleanup after disposal refusal", async () => {
    const source = createDatabase(witnessSql("checkpointed"));
    using writer = openDatabase(source);
    writer.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO witness VALUES ('seed WAL'); DELETE FROM witness WHERE value='seed WAL'; PRAGMA wal_checkpoint(TRUNCATE)",
    );
    writer.exec("INSERT INTO witness VALUES ('committed in WAL')");
    const preparation = startSqliteReadOnlyLocationAsync(source, {
      preserveSourceArtifacts: true,
      signal: new AbortController().signal,
    });
    let prepared: Awaited<typeof preparation.result> | undefined;
    let fork: Awaited<ReturnType<typeof forkSqlitePrivateSnapshot>> | undefined;
    const assertCurrent = vi.fn();
    let forkChildren: ReturnType<typeof spawn>[] = [];
    try {
      prepared = await preparation.result;
      const family = prepared.privateFamily;
      if (!family) {
        throw new Error("Retained fixture did not publish its captured WAL family");
      }
      const firstChild = vi.mocked(spawn).mock.results.length;
      fork = await forkSqlitePrivateSnapshot(
        prepared.location,
        family,
        new AbortController().signal,
        assertCurrent,
      );
      forkChildren = vi
        .mocked(spawn)
        .mock.results.slice(firstChild)
        .map(({ value }) => value);
      expect(assertCurrent).toHaveBeenCalledOnce();
      {
        using writable = openDatabase(fork.location);
        expect(writable.prepare("SELECT value FROM witness ORDER BY rowid").all()).toEqual([
          { value: "checkpointed" },
          { value: "committed in WAL" },
        ]);
      }
      const remove = fs.promises.rm.bind(fs.promises);
      using _ = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
        if (String(target) === fork!.cleanupRoot) {
          throw Object.assign(new Error("fixture directory is busy"), { code: "EBUSY" });
        }
        return remove(target, options);
      });
      expect(await fork.cleanupAsync()).toBe(false);
    } finally {
      if (fork) {
        expect(await fork.cleanupAsync()).toBe(true);
        expect(fs.existsSync(fork.cleanupRoot!)).toBe(false);
      }
      if (prepared) {
        expect(await prepared.cleanupAsync()).toBe(true);
      }
      await preparation.startClose().result;
    }
    expect(fs.existsSync(prepared!.cleanupRoot!)).toBe(false);
    expect(forkChildren).toHaveLength(1);
    for (const child of forkChildren) {
      expect(child.connected).toBe(false);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    }
  });

  it.each(["callback", "throw"])(
    "joins a staging IPC send %s failure before admitting another request",
    async (failureMode) => {
      const stagingRoot = tempDirs.make("openclaw-staging-send-failure-");
      const actual =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      const failure = new Error("fixture IPC channel closed");
      vi.mocked(spawn).mockImplementationOnce((...args) => {
        const child = actual.spawn(...args);
        vi.spyOn(child, "send").mockImplementationOnce((_message: unknown, callback?: unknown) => {
          if (failureMode === "throw") {
            throw failure;
          }
          if (typeof callback !== "function") {
            throw new Error("fixture expected an IPC completion callback");
          }
          queueMicrotask(() => callback(failure));
          return false;
        });
        return child;
      });
      await withWorker(async (failed) => {
        await expect(failed.run(stagingRoot, { mode: "staging-create" })).rejects.toBe(failure);
        expect(vi.mocked(spawn).mock.results[0]?.value.signalCode).toBe("SIGKILL");
      });
      await withWorker(async (replacement) => {
        const directory = await replacement.run(stagingRoot, { mode: "staging-create" });
        if (typeof directory !== "string") {
          throw new Error("Expected a staging directory");
        }
        expect(fs.existsSync(directory)).toBe(true);
        await replacement.run(directory, { mode: "staging-retire" });
      });
      expect(spawn).toHaveBeenCalledTimes(2);
    },
  );

  it("reuses fresh raw snapshots while joining backup-capable children before returning", async () => {
    const source = createDatabase();
    using writer = openDatabase(source);
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    await withSqliteReadOnlyWorkerScope(async () => {
      for (const [index, mode] of (["sync", "async", "sync"] as const).entries()) {
        writer.exec(`PRAGMA user_version = ${index + 1}`);
        if (mode === "sync") {
          expect(await readSnapshotVersion(source)).toBe(index + 1);
        } else {
          const prepared = await prepareSqliteReadOnlyLocation(source);
          try {
            expect(readQueries(prepared.location, "PRAGMA user_version")).toEqual([
              { user_version: index + 1 },
            ]);
          } finally {
            expect(await prepared.cleanupAsync()).toBe(true);
          }
          const child = vi.mocked(execFile).mock.results.at(-1)?.value;
          expect(child).toMatchObject({ exitCode: 0, connected: false });
        }
        expect(vi.mocked(spawn).mock.results[0]?.value.exitCode).toBeNull();
      }
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    for (const { value } of vi.mocked(execFile).mock.results) {
      expect(value).toMatchObject({ exitCode: 0, connected: false });
    }
    expect(vi.mocked(spawn).mock.results[0]?.value.exitCode).toBe(0);
  });

  it("keeps concurrent source inspections in separate processes", async () => {
    const source = createDatabase("CREATE TABLE witness(value)");
    await withSqliteReadOnlyWorkerScope(async () => {
      expect(await Promise.all([readSnapshotVersion(source), readSnapshotVersion(source)])).toEqual(
        [0, 0],
      );
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawn).mock.results[0]?.value.pid).not.toBe(
      vi.mocked(execFile).mock.results[0]?.value.pid,
    );
  });

  it("refuses a descendant inspection after its scope closes", async () => {
    const resumed = createDeferredCore();
    let late: Promise<unknown> | undefined;
    await withSqliteReadOnlyWorkerScope(async () => {
      late = resumed.promise.then(() =>
        runSqliteReadOnlyWorker("unused.sqlite", { mode: "async" }),
      );
    });
    resumed.resolve();
    await expect(late).rejects.toMatchObject({
      message: "SQLite read-only worker scope closed",
      code: "SQLITE_READONLY_WORKER_SCOPE_CLOSED",
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });
});

it("starts sidecar reads together and budgets the journal even without a WAL", async () => {
  const source = createDatabase();
  fs.writeFileSync(`${source}-journal`, "");
  fs.truncateSync(`${source}-journal`, 8 * 1024 * 1024);
  const stat = vi.spyOn(fs.promises, "stat");
  try {
    const budget = readSqliteInspectionBudgetAsync("integrity check", source, 4096n);
    const started = stat.mock.calls.map(([file]) => file);
    await expect(budget).resolves.toMatchObject({ timeoutMs: 311_000 });
    expect(started).toEqual(
      expect.arrayContaining([`${source}-wal`, `${source}-shm`, `${source}-journal`]),
    );
  } finally {
    stat.mockRestore();
  }
});

it("sums serial size-aware schema inspection budgets without giant fixtures", () => {
  const budget = (files: Parameters<typeof resolveAggregateSqliteInspectionTimeoutMs>[1]) =>
    resolveAggregateSqliteInspectionTimeoutMs("state schema inspection", files);
  expect(
    budget([
      { path: "large.sqlite", sizeBytes: 3_489_660_928n },
      { path: "second.sqlite", sizeBytes: 64n * 1024n * 1024n },
    ]),
  ).toBe(4_840_000);
  expect(budget([])).toBe(300_000);
  expect(
    budget(
      Array.from({ length: 2_000 }, (_, index) => ({
        path: `database-${index}.sqlite`,
        sizeBytes: BigInt(Number.MAX_SAFE_INTEGER),
      })),
    ),
  ).toBe(MAX_TIMER_TIMEOUT_MS);
});

describe("argument-fed synchronous SQLite workers", () => {
  it.each(["EPERM", "ENOBUFS"])("retains %s despite status 0 and valid JSON", (code) => {
    const error = Object.assign(new Error(`spawnSync ${code}`), { code });
    const stdout = '{"ok":true,"location":"private.sqlite"}';
    vi.mocked(spawnSync).mockReturnValueOnce({
      pid: 1,
      output: [null, stdout, ""],
      stdout,
      stderr: "",
      status: 0,
      signal: null,
      error,
    });

    expect(() => runSqliteReadOnlyWorkerSync("source.sqlite", undefined)).toThrow(
      expect.objectContaining({ cause: error }),
    );
  });

  it("rejects an empty response even when the child exits successfully", () => {
    vi.mocked(spawnSync).mockReturnValueOnce({
      pid: 1,
      output: [null, "", ""],
      stdout: "",
      stderr: "",
      status: 0,
      signal: null,
    });
    expect(() => runSqliteReadOnlyWorkerSync("source.sqlite", undefined)).toThrow(
      "returned no JSON result",
    );
  });
});

it("preserves an intermittent failed launch without parsing absent worker output", async () => {
  const source = createDatabase();
  const stagingRoot = tempDirs.make("openclaw-snapshot-launch-");
  const run = () => runSqliteReadOnlyWorkerSync(source, stagingRoot);
  expect(fs.existsSync(run())).toBe(true);

  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  vi.mocked(spawnSync).mockImplementationOnce((_command, args, options) =>
    actual.spawnSync(path.join(stagingRoot, "missing-node"), args, options),
  );
  expect(run).toThrow(
    expect.objectContaining({
      message: expect.stringContaining(`failed to start for ${source}`),
      cause: expect.objectContaining({ code: "ENOENT" }),
    }),
  );

  expect(fs.existsSync(run())).toBe(true);
  expect(fs.readFileSync(source)).toEqual(Buffer.alloc(0));
});

describe.each(["async", "sync"] as const)("SQLite read-only snapshot worker (%s)", (mode) => {
  async function run(source: string): Promise<string> {
    const stagingRoot = tempDirs.make("openclaw-snapshot-budget-staging-");
    return mode === "sync"
      ? runSqliteReadOnlyWorkerSync(source, stagingRoot)
      : runSqliteReadOnlyWorker(source, { mode: "async", stagingRoot });
  }

  function expectBudget(timeout: number): void {
    const calls =
      mode === "sync"
        ? vi.mocked(spawnSync).mock.calls.filter(([, argv]) => argv?.[0] !== "--version")
        : vi.mocked(execFile).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[2]).toMatchObject({ timeout, killSignal: "SIGKILL", windowsHide: true });
    if (mode === "sync") {
      expect(calls[0]?.[2]).toHaveProperty("stdio", ["ignore", "pipe", "pipe"]);
    }
  }

  it("budgets the WAL family while copying committed data from an open writer", async () => {
    const source = createDatabase();
    using writer = openDatabase(source);
    writer.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE padding (data BLOB)",
    );
    writer.prepare("INSERT INTO padding VALUES (zeroblob(?))").run(32 * 1024 * 1024);
    const mainBytes = fs.statSync(source).size;
    const walBytes = fs.statSync(`${source}-wal`).size;
    expect(mainBytes).toBeLessThan(32 * 1024);
    expect(walBytes).toBeGreaterThan(32 * 1024 * 1024);
    const snapshot = await run(source);
    if (mode === "async") {
      expect(fs.existsSync(`${snapshot}-wal`)).toBe(false);
      expect(fs.existsSync(`${snapshot}-shm`)).toBe(false);
    }
    expect(readQueries(snapshot, "SELECT length(data) AS bytes FROM padding")).toEqual([
      { bytes: 32 * 1024 * 1024 },
    ]);
    expectBudget(341_000);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "copies a snapshot when the invoking cwd cannot be entered",
    async () => {
      const source = createDatabase(witnessSql("preserved"));
      const inaccessibleCwd = tempDirs.make("openclaw-snapshot-inaccessible-cwd-");
      fs.chmodSync(inaccessibleCwd, 0o000);
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(inaccessibleCwd);
      try {
        const snapshot = await run(source);
        expect(readQueries(snapshot, "SELECT value FROM witness")).toEqual([
          { value: "preserved" },
        ]);
      } finally {
        cwd.mockRestore();
        fs.chmodSync(inaccessibleCwd, 0o700);
      }
    },
  );

  it("uses the base budget on stat failure and retains the child's source error", async () => {
    const source = path.join(tempDirs.make("openclaw-snapshot-budget-missing-"), "missing.sqlite");
    await expect(run(source)).rejects.toThrow(/SQLite read-only worker.*ENOENT/);
    expectBudget(300_000);
  });
});

it.each(
  process.platform !== "win32" && process.getuid?.() !== 0
    ? ["unavailable", "inaccessible"]
    : ["unavailable"],
)("cold-starts an absolute SQLite snapshot when the invoking cwd is %s", async (condition) => {
  const root = tempDirs.make("openclaw-sqlite-unavailable-cwd-");
  const source = createDatabase(witnessSql("preserved"));
  const stagingRoot = path.join(root, "staging");
  fs.mkdirSync(stagingRoot);
  const before = fs.readFileSync(source);
  const inaccessibleCwd = path.join(root, "inaccessible-cwd");
  fs.mkdirSync(inaccessibleCwd, { mode: 0o000 });
  const unavailable = new Error("ENOENT: invoking directory was removed");
  const cwd = vi.spyOn(process, "cwd").mockImplementation(() => {
    if (condition === "inaccessible") {
      return inaccessibleCwd;
    }
    throw unavailable;
  });
  let worker: Worker | undefined;
  let witness: unknown;
  try {
    worker = createScopedSqliteReadOnlyWorker(captureSqliteReadOnlyWorkerLaunch());
    const location = await worker.run(source, { mode: "sync", stagingRoot });
    if (typeof location !== "string") {
      throw new Error("Snapshot worker did not return its absolute location");
    }
    [witness] = readQueries(location, "SELECT value FROM witness");
  } finally {
    cwd.mockRestore();
    fs.chmodSync(inaccessibleCwd, 0o700);
    await worker?.close();
  }
  expect(witness).toEqual({ value: "preserved" });
  expect(fs.readFileSync(source)).toEqual(before);
});

it.each(["source", "allocation", "staging"] as const)(
  "refuses unresolved relative %s paths instead of rebasing them after cwd loss",
  async (input) => {
    const source = path.join(tempDirs.make("openclaw-sqlite-relative-cwd-"), "source.sqlite");
    const unavailable = new Error("ENOENT: invoking directory was removed");
    const cwd = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw unavailable;
    });
    let observed: unknown;
    try {
      if (input === "source") {
        await startSqliteReadOnlyLocationAsync("relative.sqlite").result;
      } else if (input === "allocation") {
        await allocateWorkerOwnedSqliteSnapshotDirectory("relative-staging", false);
      } else {
        sqliteReadOnlyWorkerRequestArgs(source, {
          mode: "sync",
          stagingRoot: "relative-staging",
        });
      }
    } catch (error) {
      observed = error;
    } finally {
      cwd.mockRestore();
    }
    expect(observed).toBe(unavailable);
  },
);

it.runIf(process.platform !== "win32")(
  "reports the real SQLite write errcode across the isolated worker boundary",
  () => {
    const cacheRoot = tempDirs.make("openclaw-sqlite-snapshot-worker-full-");
    const databasePath = createDatabase("CREATE TABLE probe AS SELECT zeroblob(8192) AS payload");
    const workerUrl = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.sqliteReadOnly);
    const extension = workerUrl.pathname.endsWith(".ts") ? ".ts" : ".js";
    const moduleUrl = new URL(`./sqlite-snapshot-source${extension}`, workerUrl).href;
    const script = `
      const { prepareSqliteReadOnlyLocation } = await import(${JSON.stringify(moduleUrl)});
      try {
        await prepareSqliteReadOnlyLocation(${JSON.stringify(databasePath)});
        process.exitCode = 24;
      } catch (error) {
        console.log(JSON.stringify({ message: error.message }));
      }
    `;
    const child = spawnSync(
      "/bin/sh",
      [
        "-c",
        'ulimit -f 1; exec "$@"',
        "openclaw-sqlite-snapshot-quota",
        process.execPath,
        ...resolveRuntimeWorkerArgv(workerUrl).slice(0, -1),
        "--input-type=module",
        "-e",
        script,
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: { ...process.env, XDG_CACHE_HOME: cacheRoot },
      },
    );

    expect(child.status, child.stderr).toBe(0);
    const reported = JSON.parse(child.stdout) as { message: string };
    expect(reported.message).toContain(cacheRoot);
    expect(reported.message).toContain("check filesystem health and write permissions");
    expect(reported.message).not.toContain("free disk space/quota");
    expect(reported.message).toContain("(code=ERR_SQLITE_ERROR, errcode=778)");
  },
);

it("reports the missing cwd for an actual worker startup failure", async () => {
  const root = tempDirs.make("openclaw-sqlite-worker-diagnostics-");
  const cwd = path.join(root, "missing-cwd");
  await withWorker(
    async (worker) => {
      const startupError = await worker
        .run(root, { mode: "staging-create" })
        .catch((error: unknown) => error);
      expect(startupError).toMatchObject({ code: "ENOENT", cause: { code: "ENOENT" } });
      expect((startupError as Error).message).toContain(process.execPath);
      expect((startupError as Error).message).toContain(cwd);
      expect((startupError as Error).message).not.toContain("XDG_CACHE_HOME");
    },
    { cwd, env: { ...process.env }, transport: { kind: "native" }, retainLifetime: false },
  );
});
