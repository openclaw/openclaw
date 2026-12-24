import { execFile, fork, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as hostMemory from "../infra/host-memory.js";
import * as sqlite from "../infra/node-sqlite.js";
import * as sqliteInspection from "../infra/sqlite-readonly-worker.js";
import * as sqliteIdentity from "../infra/sqlite-worker-identity.js";
import { sqliteWorkerPreloadEnv } from "../infra/sqlite-worker-preload.test-support.js";
import { withEnvAsync } from "../test-utils/env.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import { OpenClawAgentDatabaseMediaMigrationRequiredError } from "./openclaw-agent-db-migration-required.js";
import {
  createAgentSchemaInspectionWorker,
  inspectStateSchemaSnapshot,
} from "./openclaw-agent-schema-inspection-worker.js";
import { preflightAgentDatabasesBounded } from "./openclaw-database-preflight-agent-scheduler.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const mocked = { ...actual, fork: vi.fn(actual.fork), spawn: vi.fn(actual.spawn) };
  return { ...mocked, default: mocked };
});
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function createSource(sql: string) {
  const pathname = path.join(tempDirs.make("agent-schema-inspection-"), "source.sqlite");
  using database = sqlite.openNodeSqliteDatabase(pathname);
  database.exec(sql);
  return pathname;
}

function observeChild() {
  const child = vi.mocked(fork).mock.results.at(-1)?.value;
  const closed = vi.fn();
  child.once("close", closed);
  return { child, closed };
}

it.for([false, true])(
  "settles snapshot cancellation before starting a reader (before identity lookup: %s)",
  async (beforeLookup, { signal }) => {
    const pathname = createSource("CREATE TABLE probe(value TEXT); PRAGMA user_version = 1;");
    const identity = await sqliteIdentity.readDatabasePathIdentity(pathname);
    const pendingIdentity = createDeferred<typeof identity>();
    const started = createDeferred();
    const lookup = vi.spyOn(sqliteIdentity, "readDatabasePathIdentity").mockImplementation(() => {
      started.resolve();
      return pendingIdentity.promise;
    });
    const controller = new AbortController();
    const failure = new Error("snapshot identity lookup cancelled");
    const readers = vi.mocked(spawn).mock.results.length;
    if (beforeLookup) {
      controller.abort(failure);
    }
    const inspection = inspectStateSchemaSnapshot(
      { pathname, supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION, purpose: "runtime" },
      pathname,
      { ...process.env, OPENCLAW_STATE_DIR: path.dirname(pathname) },
      controller.signal,
    );
    try {
      if (!beforeLookup) {
        await withinTest(
          awaitGateBeforeSettlement(started.promise, inspection, "identity lookup did not start"),
          signal,
        );
        controller.abort(failure);
      }
      await expect(withinTest(inspection, signal)).rejects.toBe(failure);
      expect(lookup).toHaveBeenCalledTimes(beforeLookup ? 0 : 1);
      expect(vi.mocked(spawn).mock.results).toHaveLength(readers);
    } finally {
      lookup.mockRestore();
      pendingIdentity.resolve(identity);
      await Promise.allSettled([inspection]);
    }
  },
);

it("bounds pooled snapshot admission while preserving a caller-owned deadline", async ({
  signal,
}) => {
  const pathname = createSource("CREATE TABLE probe(value TEXT); PRAGMA user_version = 1;");
  const input = {
    pathname,
    supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION,
    purpose: "runtime" as const,
  };
  const env = { ...process.env, OPENCLAW_STATE_DIR: path.dirname(pathname) };
  const admitted = createDeferred();
  const spawnChild = vi.mocked(spawn).getMockImplementation()!;
  const children: Array<ReturnType<typeof spawn>> = [];
  const release: Array<() => void> = [];
  const restoreReceivers: Array<() => void> = [];
  let readers = 0;
  const pressure = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  vi.mocked(spawn).mockImplementation((...args) => {
    const child = spawnChild(...args);
    children.push(child);
    const emit = child.emit.bind(child);
    let held = false;
    const receiving = vi.spyOn(child, "emit").mockImplementation((event, ...values) => {
      const message: unknown = values[0];
      if (event === "message" && message && typeof message === "object" && "result" in message) {
        release.push(() => {
          emit(event, ...values);
        });
        if (!held) {
          held = true;
          if (++readers === 4) {
            admitted.resolve();
          }
        }
        return true;
      }
      return emit(event, ...values);
    });
    restoreReceivers.push(() => receiving.mockRestore());
    return child;
  });
  const occupied = Array.from({ length: 4 }, (_, index) =>
    inspectStateSchemaSnapshot(input, pathname, {
      ...env,
      OPENCLAW_SCHEMA_READER_SLOT: String(index),
    }),
  );
  const caller = new AbortController();
  const cleanup = new AbortController();
  let ownDeadline: ReturnType<typeof inspectStateSchemaSnapshot> | undefined;
  let callerDeadline: ReturnType<typeof inspectStateSchemaSnapshot> | undefined;
  try {
    await withinTest(
      awaitGateBeforeSettlement(
        admitted.promise,
        Promise.race(occupied),
        "snapshot reader settled before the pool filled",
      ),
      signal,
    );
    using budget = vi
      .spyOn(sqliteInspection, "readSqliteInspectionBudget")
      .mockReturnValue({ timeoutMs: 50, size: "fixture" });
    ownDeadline = inspectStateSchemaSnapshot(input, pathname, env, cleanup.signal);
    let callerSettled = false;
    callerDeadline = sqliteInspection.withSqliteReadOnlyWorkerScope(
      () => inspectStateSchemaSnapshot(input, pathname, env),
      { signal: caller.signal, deadlineOwnedByCaller: true },
    );
    void callerDeadline.then(
      () => {
        callerSettled = true;
      },
      () => {
        callerSettled = true;
      },
    );
    await expect(withinTest(ownDeadline, signal)).rejects.toThrow(
      "SQLite schema inspection timed out after 0.05 seconds",
    );
    expect(callerSettled).toBe(false);
    expect(budget).toHaveBeenCalledTimes(1);
    caller.abort(new Error("caller inspection deadline"));
    await expect(callerDeadline).rejects.toThrow("caller inspection deadline");
  } finally {
    pressure.mockRestore();
    caller.abort(new Error("snapshot admission test cleanup"));
    cleanup.abort(new Error("snapshot admission test cleanup"));
    vi.mocked(spawn).mockImplementation(spawnChild);
    for (const restore of restoreReceivers) {
      restore();
    }
    for (const resume of release) {
      resume();
    }
    await Promise.allSettled([...occupied, ownDeadline, callerDeadline]);
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill("SIGKILL");
        await closed;
      }
    }
  }
});

it("retires a failed snapshot reader before its error permits snapshot cleanup", async () => {
  const pathname = createSource("CREATE TABLE probe(value TEXT); PRAGMA user_version = 1;");
  const preload = path.join(path.dirname(pathname), "fail-state-snapshot-close.cjs");
  fs.writeFileSync(
    preload,
    `const { DatabaseSync } = require('node:sqlite');
const close = DatabaseSync.prototype.close;
DatabaseSync.prototype.close = function(...args) {
  if (this.location() === ${JSON.stringify(pathname)}) {
    throw new Error('synthetic state snapshot close failure');
  }
  return close.apply(this, args);
};`,
  );
  const started = vi.mocked(spawn).mock.results.length;
  try {
    await withEnvAsync(sqliteWorkerPreloadEnv(preload), async () => {
      await expect(
        inspectStateSchemaSnapshot(
          { pathname, supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION, purpose: "runtime" },
          pathname,
          { ...process.env, OPENCLAW_STATE_DIR: path.dirname(pathname) },
        ),
      ).rejects.toThrow("synthetic state snapshot close failure");
      const child = vi.mocked(spawn).mock.results.at(-1)?.value;
      expect(child).toBeDefined();
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      fs.unlinkSync(pathname);
    });
  } finally {
    for (const { value: child } of vi.mocked(spawn).mock.results.slice(started)) {
      if (child && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill("SIGKILL");
        await closed;
      }
    }
  }
});

it("rejects a snapshot replaced while the worker reply is in flight", async () => {
  const pathname = createSource("CREATE TABLE probe(value TEXT); PRAGMA user_version = 1;");
  const spawnChild = vi.mocked(spawn).getMockImplementation()!;
  const children: Array<ReturnType<typeof spawn>> = [];
  let replaced = false;
  vi.mocked(spawn).mockImplementation((...args) => {
    const child = spawnChild(...args);
    children.push(child);
    child.prependListener("message", (message: unknown) => {
      if (!replaced && message && typeof message === "object" && "result" in message) {
        replaced = true;
        const original = `${pathname}.original`;
        fs.renameSync(pathname, original);
        fs.copyFileSync(original, pathname);
      }
    });
    return child;
  });
  try {
    await expect(
      inspectStateSchemaSnapshot(
        { pathname, supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION, purpose: "runtime" },
        pathname,
        { ...process.env, OPENCLAW_STATE_DIR: path.dirname(pathname) },
      ),
    ).rejects.toThrow("SQLite source changed during integrity admission");
    expect(replaced).toBe(true);
  } finally {
    vi.mocked(spawn).mockImplementation(spawnChild);
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill("SIGKILL");
        await closed;
      }
    }
  }
});

it("reads the agent floor without projecting ownership for a newer store", async () => {
  const supportedVersion = OPENCLAW_AGENT_SCHEMA_VERSION;
  const pathname = createSource(`CREATE TABLE schema_meta (
    meta_key TEXT PRIMARY KEY, role TEXT, schema_version INTEGER,
    agent_id TEXT, app_version TEXT, min_reader INTEGER);
    INSERT INTO schema_meta VALUES ('primary', 'agent', ${supportedVersion + 1}, 'main', 'future', ${supportedVersion});
    PRAGMA user_version = ${supportedVersion + 1};`);
  await using reader = createAgentSchemaInspectionWorker();
  expect(await reader.inspect({ pathname, supportedVersion, inspectOwnership: false })).toEqual({
    version: supportedVersion + 1,
    minReader: supportedVersion,
    writerAppVersion: "future",
  });
});

it("selects the standalone image for its embedded child over Bun's disk runner", async () => {
  vi.stubGlobal("__openclawStandaloneIsEmbeddedModule", () => true);
  vi.mocked(fork).mockClear();
  try {
    await using reader = createAgentSchemaInspectionWorker();
    reader.prestart();
    expect(vi.mocked(fork).mock.lastCall?.[2]?.env).toMatchObject({ BUN_BE_BUN: "0" });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("hands its prestarted child to the first scheduler slot without spending inspection time", async () => {
  const pathname = createSource("CREATE TABLE probe(value TEXT); PRAGMA user_version = 1;");
  await using reader = createAgentSchemaInspectionWorker();
  vi.mocked(fork).mockClear();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const budget = vi.spyOn(sqliteInspection, "readSqliteInspectionBudget").mockReturnValue({
    timeoutMs: 1_000,
    size: "fixture",
  });
  try {
    reader.prestart();
    const { child, closed } = observeChild();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(child.killed).toBe(false);
    let available: typeof reader | undefined = reader;
    const stats = await preflightAgentDatabasesBounded(
      [pathname],
      async (target, _inspection, _claim, inspect) => {
        const result = await inspect({ pathname: target, supportedVersion: 1 });
        expect(result).toMatchObject({ version: 1, failure: undefined });
      },
      { incompatible: [], indeterminate: [] },
      undefined,
      undefined,
      () => {
        const transferred = available;
        available = undefined;
        return transferred;
      },
    );
    expect(stats).toEqual({
      schemaProcessCount: 1,
      schemaInspectionCount: 1,
      schemaSnapshotCount: 0,
    });
    expect(fork).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    budget.mockRestore();
    vi.useRealTimers();
  }
});

it.each([false, true])(
  "reports cold state seal admission (prior schema=%s)",
  async (priorSchema) => {
    const directory = tempDirs.make("state-schema-contract-transfer-");
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        ...(process.versions.bun ? ["--no-install"] : ["--import", import.meta.resolve("tsx")]),
        "--input-type=module",
        "--eval",
        `import { registerHooks } from 'node:module';
       import { readFileSync } from 'node:fs';
       const schemaUrl = ${JSON.stringify(new URL("./openclaw-state-schema.ts", import.meta.url).href)};
       if (${priorSchema}) registerHooks({ load(url, context, nextLoad) {
         if (url !== schemaUrl) return nextLoad(url, context);
         const sql = readFileSync(${JSON.stringify(fileURLToPath(new URL("./openclaw-state-schema.sql", import.meta.url)))}, 'utf8').replace('  bootstrap_deferred INTEGER,\\n', '');
         return { format: 'module', shortCircuit: true, source: 'export const OPENCLAW_STATE_SCHEMA_SQL = ' + JSON.stringify(sql) };
       }});
       const { openOpenClawStateDatabase, closeOpenClawStateDatabaseAsync } = await import(${JSON.stringify(new URL("./openclaw-state-db.ts", import.meta.url).href)});
       const state = openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: ${JSON.stringify(directory)} } });
       await closeOpenClawStateDatabaseAsync();
       console.log(state.path);`,
      ],
      { timeout: 30_000 },
    );
    const pathname = stdout.trim();
    const ddlLog = path.join(directory, "comparison-ddl.log");
    const preload = path.join(directory, "observe-comparison-ddl.cjs");
    fs.writeFileSync(ddlLog, "");
    fs.writeFileSync(
      preload,
      `const fs = require('node:fs');
const { DatabaseSync, StatementSync } = require('node:sqlite');
for (const method of ['all', 'get', 'iterate']) {
  const read = StatementSync.prototype[method];
  StatementSync.prototype[method] = function(...args) {
    if (/^PRAGMA (?:integrity|quick|foreign_key)_check/i.test(this.sourceSQL)) {
      fs.appendFileSync(${JSON.stringify(ddlLog)}, this.sourceSQL + '\\n');
    }
    return read.apply(this, args);
  };
}
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  if (this.location() === null && /CREATE TABLE/i.test(sql)) {
    fs.appendFileSync(${JSON.stringify(ddlLog)}, 'comparison\\n');
  }
  return exec.call(this, sql);
};`,
    );
    await withEnvAsync(sqliteWorkerPreloadEnv(preload), async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        await using reader = createAgentSchemaInspectionWorker();
        const result = await reader.inspectState(
          {
            pathname,
            supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION,
            verifyCurrentSchemaShape: true,
            requireStartupMigrationReadiness: true,
            purpose: "runtime",
            scope: "state",
          },
          undefined,
        );
        expect(result?.schemas).toEqual({ incompatible: [], indeterminate: [] });
        expect(fs.readFileSync(ddlLog, "utf8")).not.toMatch(/PRAGMA (?:integrity|quick)_check/i);
      }
    });
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "agentSchemaInspection child names a native snapshot-open refusal and reuses a healthy replacement",
  async () => {
    const pathname = createSource(
      "CREATE TABLE probe(value TEXT); INSERT INTO probe VALUES ('unchanged');",
    );
    const snapshot = path.join(path.dirname(pathname), "snapshot.sqlite");
    fs.copyFileSync(pathname, snapshot);
    const before = fs.readFileSync(pathname);
    const identity = fs.statSync(snapshot, { bigint: true });
    try {
      await using reader = createAgentSchemaInspectionWorker();
      fs.chmodSync(snapshot, 0);
      const inspection = reader.inspect({ pathname, supportedVersion: 21 }, undefined, snapshot);
      const { closed } = observeChild();
      const failure = await inspection.catch((error: unknown) => error);
      expect(failure).toMatchObject({
        code: "ERR_SQLITE_ERROR",
        errcode: 14,
      });
      expect(closed).toHaveBeenCalledOnce();
      expect(fs.statSync(snapshot, { bigint: true })).toMatchObject({
        dev: identity.dev,
        ino: identity.ino,
        size: identity.size,
      });
      expect(fs.readFileSync(pathname)).toEqual(before);
      fs.chmodSync(snapshot, 0o600);
      expect(fs.readFileSync(snapshot)).toEqual(before);
      for (let request = 0; request < 2; request += 1) {
        await expect(
          reader.inspect({ pathname, supportedVersion: 21 }, undefined, snapshot),
        ).resolves.toMatchObject({ version: 0, failure: undefined });
      }
      expect([reader.processCount, reader.inspectionCount, reader.snapshotCount]).toEqual([
        2, 2, 2,
      ]);
      expect([pathname, snapshot].map((location) => fs.readFileSync(location))).toEqual([
        before,
        before,
      ]);
    } finally {
      fs.chmodSync(snapshot, 0o600);
    }
  },
);

it("agentSchemaInspection carries a Proxy env across IPC and retains typed migration failures", async () => {
  const pathname = createSource("CREATE TABLE probe(value TEXT); PRAGMA user_version = 1;");
  const before = fs.readFileSync(pathname);
  await using reader = createAgentSchemaInspectionWorker();
  const inspection = await reader.inspect({
    pathname,
    supportedVersion: 21,
    env: new Proxy({ OPENCLAW_STATE_DIR: path.dirname(pathname) }, {}),
    requireStartupMigrationReadiness: true,
  });
  expect(inspection?.version).toBe(1);
  expect(inspection?.failure).toBeInstanceOf(OpenClawAgentDatabaseMediaMigrationRequiredError);
  expect(inspection?.failure).toMatchObject({
    kind: "agent-media",
    pathname,
    schemaVersion: 1,
  });
  expect(fs.readFileSync(pathname)).toEqual(before);
});

it.each(["before launch", "during read"])(
  "settles canceled ownership %s after joining its schema reader",
  async (phase) => {
    const pathname = path.join(tempDirs.make("agent-schema-cancellation-"), "source.sqlite");
    fs.writeFileSync(pathname, "");
    const controller = new AbortController();
    const reason = new Error("preflight ownership stopped");
    vi.mocked(fork).mockClear();
    if (phase === "before launch") {
      controller.abort(reason);
    }
    await using reader = createAgentSchemaInspectionWorker();
    const operation = reader.inspect({ pathname, supportedVersion: 1 }, controller.signal);
    if (phase === "before launch") {
      await expect(operation).rejects.toBe(reason);
      expect(fork).not.toHaveBeenCalled();
      return;
    }
    const { child, closed } = observeChild();
    expect(child?.pid).toBeGreaterThan(0);
    const rejected = expect(operation).rejects.toBe(reason);
    controller.abort(reason);
    await rejected;
    expect(closed).toHaveBeenCalledOnce();
  },
);
