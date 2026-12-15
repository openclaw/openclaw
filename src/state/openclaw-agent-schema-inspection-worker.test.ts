import { execFile, fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as sqlite from "../infra/node-sqlite.js";
import * as sqliteAdmission from "../infra/sqlite-database-admission.js";
import * as sqliteInspection from "../infra/sqlite-readonly-worker.js";
import { sqliteWorkerPreloadEnv } from "../infra/sqlite-worker-preload.test-support.js";
import { withEnvAsync } from "../test-utils/env.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import { agentSchemaMetadataKey } from "./openclaw-agent-db-metadata.js";
import { OpenClawAgentDatabaseMediaMigrationRequiredError } from "./openclaw-agent-db-migration-required.js";
import { agentDatabaseValidationKey } from "./openclaw-agent-db-validation-facts.js";
import { createAgentSchemaInspectionWorker } from "./openclaw-agent-schema-inspection-worker.js";
import { preflightAgentDatabasesBounded } from "./openclaw-database-preflight-agent-scheduler.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, fork: vi.fn(actual.fork) };
});
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function createSource(sql: string) {
  const pathname = path.join(tempDirs.make("agent-schema-inspection-"), "source.sqlite");
  using database = sqlite.openNodeSqliteDatabase(pathname);
  database.exec(sql);
  return pathname;
}

function admittedFlag() {
  const buffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  new Int32Array(buffer)[0] = 1;
  return buffer;
}

/** A reader child that never replies, so the worker stays on its in-flight request. */
function hangingReader() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const add = (event: string, listener: (...args: unknown[]) => void) => {
    const current = listeners.get(event) ?? [];
    current.push(listener);
    listeners.set(event, current);
  };
  const child = {
    killed: false,
    pid: 4242,
    connected: true,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stderr: undefined,
    on(event: string, listener: (...args: unknown[]) => void) {
      add(event, listener);
      return child;
    },
    once(event: string, listener: (...args: unknown[]) => void) {
      const wrapped = (...args: unknown[]) => {
        const current = listeners.get(event);
        const index = current?.indexOf(wrapped) ?? -1;
        if (index >= 0) {
          current?.splice(index, 1);
        }
        listener(...args);
      };
      add(event, wrapped);
      return child;
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      const current = listeners.get(event);
      const index = current?.indexOf(listener) ?? -1;
      if (index >= 0) {
        current?.splice(index, 1);
      }
      return child;
    },
    send(message: unknown, callback?: (error?: Error | null) => void) {
      callback?.();
      if (message && typeof message === "object" && "type" in message && message.type === "close") {
        child.kill();
      }
      return true;
    },
    kill() {
      child.killed = true;
      child.exitCode = 0;
      for (const listener of (listeners.get("close") ?? []).slice()) {
        listener(0, null);
      }
    },
  };
  return child;
}

function observeChild() {
  const child = vi.mocked(fork).mock.results.at(-1)?.value;
  const closed = vi.fn();
  child.once("close", closed);
  return { child, closed };
}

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
    expect(fs.existsSync(`${pathname}.seal`)).toBe(true);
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
        if (priorSchema) {
          expect(fs.readFileSync(ddlLog, "utf8")).toContain("PRAGMA integrity_check");
          expect(result?.startupMetrics).toEqual({
            stateIntegrityCheckCount: 1,
            stateIntegrityMs: expect.any(Number),
            stateSealCount: 0,
            stateIntegrityReason: "schema-mismatch",
          });
        } else {
          expect(fs.readFileSync(ddlLog, "utf8")).toBe("");
          expect(result?.startupMetrics).toEqual({
            stateIntegrityCheckCount: 0,
            stateIntegrityMs: 0,
            stateSealCount: 1,
          });
        }
      }
      using writer = new (sqlite.requireNodeSqlite().DatabaseSync)(pathname);
      writer.exec(`PRAGMA foreign_keys=OFF;
      INSERT INTO acp_replay_events
        (session_id, seq, at, session_key, run_id, update_json, estimated_bytes)
        VALUES ('missing-session', 1, 10, 'session', NULL, '{}', 0)`);
      await using reader = createAgentSchemaInspectionWorker();
      await expect(
        reader.inspectState(
          {
            pathname,
            supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION,
            requireStartupMigrationReadiness: true,
            purpose: "runtime",
            scope: "state",
          },
          undefined,
        ),
      ).rejects.toThrow(/foreign_key_check/);
      expect(fs.readFileSync(ddlLog, "utf8")).toContain("PRAGMA integrity_check");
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

it("reads a clean-close cache while a schema reader child is still busy", async () => {
  const pathname = createSource("CREATE TABLE probe(value TEXT);");
  const forkMock = vi.mocked(fork);
  const implementation = forkMock.getMockImplementation();
  forkMock.mockImplementation(() => hangingReader() as never);
  const cleanClose = vi
    .spyOn(sqliteAdmission, "readSqliteDatabaseCleanClose")
    .mockReturnValue(true);
  const identity = vi
    .spyOn(sqliteAdmission, "prepareSqliteDatabaseAdmission")
    .mockReturnValue("id:born");
  let minReader: number | undefined;
  const facts = vi
    .spyOn(sqliteAdmission, "getOrLoadSqliteDatabaseAdmissionForPath")
    .mockImplementation((_pathname, key) => {
      if (key === agentDatabaseValidationKey) {
        return {
          agentId: "sealed",
          identity: "id",
          birthtime: "born",
          valid: admittedFlag(),
          schema: { facts: { userVersion: 21 }, valid: admittedFlag() },
        };
      }
      if (key === agentSchemaMetadataKey) {
        return {
          agentId: "sealed",
          role: "agent",
          schemaVersion: 21,
          ...(minReader === undefined ? {} : { minReader }),
        };
      }
      return undefined;
    });
  try {
    await using reader = createAgentSchemaInspectionWorker();
    forkMock.mockClear();
    const blocked = reader.inspect({ pathname, supportedVersion: 21 });
    void blocked.catch(() => {});
    const cached = await reader.inspect({
      pathname,
      supportedVersion: 21,
      agentId: "sealed",
      requireStartupMigrationReadiness: true,
    });
    expect(cached).toMatchObject({
      version: 21,
      integrityGateOutcome: "cached",
      agentSchemaMeta: { agentId: "sealed" },
    });
    minReader = 20;
    await expect(
      reader.inspect({
        pathname,
        supportedVersion: 21,
        agentId: "sealed",
        requireStartupMigrationReadiness: true,
      }),
    ).resolves.toMatchObject({
      version: 21,
      minReader: 20,
      integrityGateOutcome: "cached",
      agentSchemaMeta: { agentId: "sealed", minReader: 20 },
    });
    minReader = 22;
    let unsupportedSettled = false;
    const unsupported = reader.inspect({
      pathname,
      supportedVersion: 21,
      agentId: "sealed",
      requireStartupMigrationReadiness: true,
    });
    void unsupported.then(
      () => {
        unsupportedSettled = true;
      },
      () => {
        unsupportedSettled = true;
      },
    );
    let finished = false;
    void blocked.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    await Promise.resolve();
    expect({ finished, unsupportedSettled }).toEqual({
      finished: false,
      unsupportedSettled: false,
    });
    expect(forkMock).toHaveBeenCalledOnce();
  } finally {
    cleanClose.mockRestore();
    identity.mockRestore();
    facts.mockRestore();
    if (implementation) {
      forkMock.mockImplementation(implementation);
    }
  }
});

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
