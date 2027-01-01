import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runCliProcessChild } from "../cli/cli-process-child.test-helpers.js";
import { resolveDaemonRuntimePinStorePath } from "../daemon/runtime-pin-paths.js";
import { readDaemonRuntimePinMigrationPending } from "../daemon/runtime-pin-state.js";
import {
  type DaemonRuntimePinDatabase,
  withDaemonRuntimePinStore,
} from "../daemon/runtime-pin-store.js";
import {
  closeOpenClawStateDatabaseForTest,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withDatabaseEngineSelection } from "./database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "./database-engine/registry.js";
import { acquireGatewayLock } from "./gateway-lock.js";
import type { EngineConnection } from "./sql-connection.js";
import * as sqliteReadOnlyWorker from "./sqlite-readonly-worker.js";
import {
  initializeFreshDaemonRuntimePinMigration,
  copyDaemonRuntimePins,
  migrateDaemonRuntimePins,
} from "./state-migrations.daemon-runtime-pins.js";
import { readUpdateDatabaseGenerations } from "./update-database-generations.js";
import { createUpdateDoctorDatabaseWriteCapture } from "./update-doctor-result.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
type DaemonRuntimePinRow = DaemonRuntimePinDatabase["daemon_runtime_pins"];
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  env = { ...process.env, OPENCLAW_STATE_DIR: tempDirs.make("daemon-pin-migration-") };
});
afterEach(() => closeOpenClawStateDatabaseForTest());

const pin: DaemonRuntimePinRow = {
  state_key: `daemon-runtime-pin:${"a".repeat(64)}`,
  value_json: ' { "version": 1, "revision": "original", "runtime": "node" }\n',
  updated_at_ms: 1234,
};
const sourceDb = <T>(run: (db: EngineConnection) => T) =>
  runOpenClawStateWriteTransaction(({ db }) => run(db), { env });
const sourceRows = () =>
  sourceDb((db) =>
    db
      .prepare("SELECT * FROM config_machine_state WHERE state_key LIKE 'daemon-runtime-pin:%'")
      .all(),
  );
const targetRows = () =>
  withDaemonRuntimePinStore(env, false, (db) =>
    db.prepare("SELECT * FROM daemon_runtime_pins ORDER BY state_key").all(),
  );
function receipt() {
  return withDaemonRuntimePinStore(env, false, (db) =>
    db
      .prepare(
        "SELECT source_state, phase, updated_at FROM daemon_runtime_pin_migration WHERE version = 1",
      )
      .get(),
  );
}
function seedSource(rows: DaemonRuntimePinRow[]): void {
  sourceDb((db) => {
    const insert = db.prepare("INSERT INTO config_machine_state VALUES (?, ?, ?)");
    for (const row of rows) {
      insert.run(row.state_key, row.value_json, row.updated_at_ms);
    }
  });
}
function seedTarget(row: DaemonRuntimePinRow, source: string | null) {
  withDaemonRuntimePinStore(env, true, (db) => {
    db.prepare("INSERT INTO daemon_runtime_pins VALUES (?, ?, ?)").run(
      row.state_key,
      row.value_json,
      row.updated_at_ms,
    );
    if (source) {
      db.prepare("INSERT INTO daemon_runtime_pin_migration VALUES (1, ?, 'copied', 123)").run(
        source,
      );
    }
  });
}
function expectCustody(
  source: DaemonRuntimePinRow[],
  target: DaemonRuntimePinRow[],
  phase: string,
) {
  expect(sourceRows()).toEqual(source);
  expect(targetRows()).toEqual(target);
  expect(receipt()).toEqual({
    source_state: resolveOpenClawStateSqlitePath(env),
    phase,
    updated_at: expect.any(Number),
  });
}
const expectNoChanges = async () =>
  expect(await migrateDaemonRuntimePins(env)).toEqual({ changes: [], warnings: [] });

async function captureMigration() {
  const warnings: string[] = [];
  const capture = createUpdateDoctorDatabaseWriteCapture(
    readUpdateDatabaseGenerations([
      resolveOpenClawStateSqlitePath(env),
      resolveDaemonRuntimePinStorePath(env),
    ]),
    { env, signal: new AbortController().signal, warn: (message) => warnings.push(message) },
  )!;
  await capture.admit();
  const synchronous = vi.spyOn(sqliteReadOnlyWorker, "runSqliteReadOnlyWorkerSync");
  let result: Awaited<ReturnType<typeof migrateDaemonRuntimePins>>;
  try {
    result = await capture.run(() => migrateDaemonRuntimePins(env));
    expect(synchronous).not.toHaveBeenCalled();
  } finally {
    synchronous.mockRestore();
    await capture.settle();
  }
  return { result, receipt: capture.receipt, warnings };
}

describe("daemon runtime pin owner migration", () => {
  async function withGatewayOwnership(
    run: (owner: NonNullable<Awaited<ReturnType<typeof acquireGatewayLock>>>) => Promise<void>,
  ) {
    const owner = await acquireGatewayLock({ allowInTests: true, env, timeoutMs: 0 });
    if (!owner) {
      throw new Error("Expected Gateway state ownership");
    }
    try {
      await run(owner);
    } finally {
      await owner.release();
    }
  }
  it("consumes the completed same-source receipt while the Gateway owns the profile", async () => {
    seedSource([pin]);
    await migrateDaemonRuntimePins(env);
    const completed = receipt();
    await withGatewayOwnership(async (owner) => {
      await expectNoChanges();
      expect(receipt()).toEqual(completed);
      owner.assertCurrent();
    });
    expect(sourceRows()).toEqual([]);
    expect(targetRows()).toEqual([pin]);
  });

  it("keeps pending migration blocked while the Gateway owns the profile", async () => {
    seedSource([pin]);
    await withGatewayOwnership(async (owner) => {
      const result = await migrateDaemonRuntimePins(env);
      expect(result.changes).toEqual([]);
      expect(result.warnings).toEqual([
        expect.stringMatching(/Stop the Gateway.*openclaw doctor --fix.*same state\/config/s),
      ]);
      expect(receipt()).toBeUndefined();
      expect(targetRows()).toBeUndefined();
      owner.assertCurrent();
    });
    expect(sourceRows()).toEqual([pin]);
    expect((await migrateDaemonRuntimePins(env)).warnings).toEqual([]);
    expectCustody([], [pin], "complete");
  });

  it.each([false, true])(
    "consumes completed receipts across state-directory aliases without offline custody (alias first: %s)",
    async (aliasFirst) => {
      const canonical = fs.realpathSync(env.OPENCLAW_STATE_DIR!);
      const alias = path.join(tempDirs.make("daemon-pin-alias-"), "profile");
      fs.symlinkSync(canonical, alias, process.platform === "win32" ? "junction" : "dir");
      env = { ...env, OPENCLAW_STATE_DIR: aliasFirst ? alias : canonical };
      seedSource([pin]);
      expect((await migrateDaemonRuntimePins(env)).warnings).toEqual([]);
      const completed = receipt();
      env = { ...env, OPENCLAW_STATE_DIR: aliasFirst ? canonical : alias };
      await withGatewayOwnership(async (owner) => {
        const pending = readDaemonRuntimePinMigrationPending(env);
        const result = await migrateDaemonRuntimePins(env);
        expect(pending).toBe(false);
        expect(result).toEqual({ changes: [], warnings: [] });
        expect(receipt()).toEqual(completed);
        owner.assertCurrent();
      });
      expect(sourceRows()).toEqual([]);
      expect(targetRows()).toEqual([pin]);
    },
  );

  it.each(["different", "missing", "not-directory"])(
    "does not treat a %s recorded source as a completed migration of the current database",
    async (kind) => {
      seedSource([pin]);
      expect((await migrateDaemonRuntimePins(env)).warnings).toEqual([]);
      const other = path.join(tempDirs.make("daemon-pin-foreign-"), "source.sqlite");
      if (kind !== "missing") {
        fs.copyFileSync(resolveOpenClawStateSqlitePath(env), other);
      }
      const recorded = kind === "not-directory" ? path.join(other, "state.sqlite") : other;
      withDaemonRuntimePinStore(env, true, (db) =>
        db.prepare("UPDATE daemon_runtime_pin_migration SET source_state = ?").run(recorded),
      );
      const completed = receipt();
      await withGatewayOwnership(async (owner) => {
        expect(readDaemonRuntimePinMigrationPending(env)).toBe(true);
        const result = await migrateDaemonRuntimePins(env);
        expect(result.changes).toEqual([]);
        expect(result.warnings).toEqual([
          expect.stringMatching(/Stop the Gateway.*openclaw doctor --fix.*same state\/config/s),
        ]);
        expect(receipt()).toEqual(completed);
        owner.assertCurrent();
      });
      expect(sourceRows()).toEqual([]);
      expect(targetRows()).toEqual([pin]);
    },
  );

  it("does not write shared state after migration completes", async () => {
    seedSource([]);
    await expectNoChanges();
    closeOpenClawStateDatabaseForTest();
    using writer = new DatabaseSync(resolveOpenClawStateSqlitePath(env));
    writer.exec("BEGIN IMMEDIATE");
    try {
      await expectNoChanges();
      expect(writer.isTransaction).toBe(true);
    } finally {
      writer.exec("ROLLBACK");
    }
  });

  it.each([false, true])(
    "records complete custody without shared state (empty store: %s)",
    async (emptyStore) => {
      if (emptyStore) {
        const pathname = resolveDaemonRuntimePinStorePath(env);
        fs.mkdirSync(path.dirname(pathname), { recursive: true, mode: 0o700 });
        fs.writeFileSync(pathname, "", { mode: 0o600 });
      }
      await expectNoChanges();
      expect(fs.existsSync(resolveDaemonRuntimePinStorePath(env))).toBe(true);
      expect(fs.existsSync(resolveOpenClawStateSqlitePath(env))).toBe(false);
      expect(targetRows()).toEqual([]);
      expect(receipt()).toEqual({
        source_state: resolveOpenClawStateSqlitePath(env),
        phase: "complete",
        updated_at: expect.any(Number),
      });
    },
  );

  it("rolls back first-use schema and intent together before retrying", () => {
    const writeReceipt = (db: DatabaseSync) =>
      db
        .prepare(
          "INSERT INTO daemon_runtime_pin_migration VALUES (1, 'first-use', 'complete', 123)",
        )
        .run();
    expect(() =>
      withDaemonRuntimePinStore(env, true, (db) => {
        writeReceipt(db);
        throw new Error("first-use write failed");
      }),
    ).toThrow("first-use write failed");
    {
      using db = new DatabaseSync(resolveDaemonRuntimePinStorePath(env));
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
      expect(
        db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all(),
      ).toEqual([]);
    }
    const read = vi.fn();
    expect(withDaemonRuntimePinStore(env, false, read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    withDaemonRuntimePinStore(env, true, writeReceipt);
    expect(receipt()).toEqual({ source_state: "first-use", phase: "complete", updated_at: 123 });
  });

  it("preserves the persisted unshipped receipt on a PostgreSQL restart", async () => {
    withDaemonRuntimePinStore(env, true, (db) =>
      db
        .prepare(
          "INSERT INTO daemon_runtime_pin_migration VALUES (1, 'none/unshipped', 'complete', 123)",
        )
        .run(),
    );
    const completed = receipt();
    await withDatabaseEngineSelection(
      {
        effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
        postgres: { connection: "postgres://unused", schemaPrefix: "pin_restart" },
      },
      expectNoChanges,
    );
    expect(receipt()).toEqual(completed);
    expect(fs.existsSync(resolveOpenClawStateSqlitePath(env))).toBe(false);
  });

  it("names the recovery for a damaged local store when shared state uses PostgreSQL", async () => {
    initializeFreshDaemonRuntimePinMigration(env);
    const storePath = resolveDaemonRuntimePinStorePath(env);
    fs.truncateSync(storePath, 100);
    const damaged = fs.readFileSync(storePath);

    const result = await withDatabaseEngineSelection(
      {
        effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
        postgres: { connection: "postgres://unused", schemaPrefix: "pin_damaged" },
      },
      () => migrateDaemonRuntimePins(env),
    );

    expect(result.changes).toEqual([]);
    expect(result.warnings).toEqual([
      expect.stringContaining("control/services.sqlite is damaged. Before you stop the Gateway"),
    ]);
    expect(fs.readFileSync(storePath)).toEqual(damaged);
  });

  it("completes pre-pin released schemas without changing shared state", () => {
    const sourceState = resolveOpenClawStateSqlitePath(env);
    const original = gunzipSync(
      fs.readFileSync("test/fixtures/sqlite/openclaw-state-v2026.7.1-2.sqlite.gz"),
    );
    fs.mkdirSync(path.dirname(sourceState), { recursive: true });
    fs.writeFileSync(sourceState, original);

    initializeFreshDaemonRuntimePinMigration(env);

    expect(receipt()).toMatchObject({ source_state: sourceState, phase: "complete" });
    expect(fs.readFileSync(sourceState)).toEqual(original);
  });

  it("migrates captured source and target without synchronous generation observations", async () => {
    seedSource([pin]);
    const captured = await captureMigration();
    expect(captured.result.warnings).toEqual([]);
    expect(captured.result.changes).toHaveLength(1);
    expect(captured.receipt?.unchanged).toBe(true);
    expect(captured.warnings).toEqual([]);
    expectCustody([], [pin], "complete");
  });

  it("moves raw values and timestamps once, preserving malformed and stale intent", async () => {
    const rows = [
      pin,
      { ...pin, state_key: "daemon-runtime-pin:b", value_json: "{ malformed", updated_at_ms: 2 },
      { ...pin, state_key: "daemon-runtime-pin:c", value_json: '{"version":99}', updated_at_ms: 3 },
    ];
    seedSource([...rows, { ...pin, state_key: "unrelated.intent" }]);
    const result = await migrateDaemonRuntimePins(env);
    expect(result.warnings).toEqual([]);
    expect(result.changes).toHaveLength(1);
    expectCustody([], rows, "complete");
    expect(
      sourceDb(
        (db) =>
          db
            .prepare("SELECT value_json FROM config_machine_state WHERE state_key = ?")
            .get("unrelated.intent")?.value_json,
      ),
    ).toBe(pin.value_json);
    await expectNoChanges();
    expect(targetRows()).toEqual(rows);
  });

  it.each(["value_json", "updated_at_ms"] as const)(
    "retains both sources without partial copies when %s conflicts",
    async (field) => {
      const conflicting = {
        ...pin,
        ...(field === "value_json" ? { value_json: "different" } : { updated_at_ms: 9999 }),
      };
      const preceding = { ...pin, state_key: "daemon-runtime-pin:0" };
      seedSource([preceding, pin]);
      seedTarget(conflicting, null);
      const originalReceipt = receipt();
      const result = await migrateDaemonRuntimePins(env);
      expect(result.changes).toEqual([]);
      expect(result.warnings.join("\n")).toMatch(/migration conflict.*openclaw doctor --fix/s);
      expect(sourceRows()).toEqual([preceding, pin]);
      expect(targetRows()).toEqual([conflicting]);
      expect(receipt()).toEqual(originalReceipt);
    },
  );

  it("keeps pins copied without custody authoritative and retires their source rows", async () => {
    seedSource([pin]);
    copyDaemonRuntimePins(env);
    expectCustody([pin], [pin], "copied");
    const rewritten = { ...pin, value_json: "rewritten", updated_at_ms: 9999 };
    withDaemonRuntimePinStore(env, true, (db) =>
      db
        .prepare("UPDATE daemon_runtime_pins SET value_json = ?, updated_at_ms = ?")
        .run(rewritten.value_json, rewritten.updated_at_ms),
    );

    expect((await migrateDaemonRuntimePins(env)).warnings).toEqual([]);
    expectCustody([], [rewritten], "complete");
  });

  it.each([false, true])(
    "resumes after target commit when source retirement fails (captured=%s)",
    async (captured) => {
      seedSource([pin]);
      sourceDb((db) =>
        db.exec(`CREATE TEMP TRIGGER interrupt_pin_retirement
        BEFORE DELETE ON config_machine_state
        WHEN OLD.state_key LIKE 'daemon-runtime-pin:%'
        BEGIN SELECT RAISE(ABORT, 'interrupted pin retirement'); END`),
      );
      const capture = captured ? await captureMigration() : undefined;
      const interrupted = capture?.result ?? (await migrateDaemonRuntimePins(env));
      if (capture) {
        expect(capture.receipt?.unchanged).toBe(false);
      }
      expect(interrupted.changes).toEqual([]);
      expect(interrupted.warnings.join("\n")).toContain("interrupted pin retirement");
      expectCustody([pin], [pin], "copied");
      closeOpenClawStateDatabaseForTest();
      expect((await migrateDaemonRuntimePins(env)).warnings).toEqual([]);
      expectCustody([], [pin], "complete");
    },
  );

  it.skipIf(process.platform === "win32")(
    "resumes after SIGKILL between target commit and source retirement",
    async () => {
      seedSource([pin]);
      closeOpenClawStateDatabaseForTest();
      const script = `
        import { runOpenClawStateWriteTransaction } from ${JSON.stringify(new URL("../state/openclaw-state-db.ts", import.meta.url).href)};
        import { migrateDaemonRuntimePins } from ${JSON.stringify(new URL("./state-migrations.daemon-runtime-pins.ts", import.meta.url).href)};
        runOpenClawStateWriteTransaction(({ db }) => {
          db.function("interrupt_pin_retirement", () => process.kill(process.pid, "SIGKILL"));
          db.exec(\`CREATE TEMP TRIGGER interrupt_pin_retirement
            BEFORE DELETE ON config_machine_state
            WHEN OLD.state_key LIKE 'daemon-runtime-pin:%'
            BEGIN SELECT interrupt_pin_retirement(); END\`);
        });
        await migrateDaemonRuntimePins(process.env);
      `;
      const result = await runCliProcessChild({
        nodeArgs: ["--import", "./scripts/tsx.mjs", "--input-type=module", "--eval", script],
        env: {
          PATH: process.env.PATH,
          HOME: env.HOME,
          OPENCLAW_STATE_DIR: env.OPENCLAW_STATE_DIR,
          NODE_DISABLE_COMPILE_CACHE: "1",
        },
      });
      expect(result.signal, result.stderr).toBe("SIGKILL");
      expect(sourceRows()).toEqual([pin]);
      expect(targetRows()).toEqual([pin]);
      expect(receipt()).toMatchObject({ phase: "copied" });

      expect((await migrateDaemonRuntimePins(env)).warnings).toEqual([]);
      expect(sourceRows()).toEqual([]);
      expect(targetRows()).toEqual([pin]);
      expect(receipt()).toMatchObject({ phase: "complete" });
    },
  );

  it.each([false, true])(
    "retains an incomplete copy belonging to another source (source rows=%s)",
    async (hasRows) => {
      seedSource(hasRows ? [pin] : []);
      seedTarget(
        pin,
        path.join(path.dirname(resolveOpenClawStateSqlitePath(env)), "other-source.sqlite"),
      );
      const originalReceipt = receipt();
      const result = await migrateDaemonRuntimePins(env);
      expect(result.changes).toEqual([]);
      expect(result.warnings.join("\n")).toMatch(/source|receipt/i);
      expect(sourceRows()).toEqual(hasRows ? [pin] : []);
      expect(targetRows()).toEqual([pin]);
      expect(receipt()).toEqual(originalReceipt);
    },
  );
});
