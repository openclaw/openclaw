import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../../agents/sandbox/shared.js";
import type { GatewayRequestHandler } from "../../gateway/server-methods/types.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import {
  withOpenClawStateDatabaseReadOnly,
  withOpenClawStateDatabaseReadSnapshot,
} from "../../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { postgresStateReadSnapshot } from "../../state/openclaw-state-postgres-snapshot-context.js";
import { discoverDatabases } from "../../state/state-upgrade-databases.js";
import {
  loadBundledPluginFacade,
  resolveBundledPluginPublicModulePath,
} from "../../test-utils/bundled-plugin-public-surface.js";
import { getPostgresPool } from "../postgres-sync/pool.js";
import { createPluginRuntimeProcessEntrypoint } from "../runtime-process-manifest.js";
import { resolveRuntimeWorkerUrl } from "../runtime-worker-url.js";
import { withEngineStoreAdmission, installDatabaseProcessRole } from "./admission-scope.js";
import { createConformanceWorker, conformanceWorkerResult } from "./conformance.test-support.js";
import { installDatabaseEngineSelection, withDatabaseEngineSelection } from "./context.js";
import { resetDatabaseEngineSelectionForTest } from "./context.test-support.js";
import {
  createPostgresEngineTestFixture,
  openPostgresEngineTestStore,
} from "./engine-store.test-support.js";
import { runOwnedReadSnapshotSync } from "./owned-read-snapshot.js";
import { postgresReaderStatus } from "./postgres-reader-status.js";
import {
  markReceiptFailure,
  replayReceiptPending,
  requiredReplayPosition,
} from "./postgres-reader.js";
import { withPostgresConnection, withPostgresReadConnection } from "./postgres-store-metadata.js";
import { resolveDatabaseFamilyEngines } from "./registry.js";
import { openEngineWorkerStore, runEngineStoreOperation } from "./worker-store.js";
import { isPostgresWriterOperation, withPostgresWriter } from "./writer-operation.js";

const writer: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const reader: unknown = getEnvironmentData("openclaw.test.state.conformance.reader");
const dirs = useAutoCleanupTempDirTracker(afterAll);
const prefix = `split_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

function backendUrl(
  pluginId: string,
  name: "logbookStore" | "teamReportsStore" | "workboardSqlite",
) {
  const entry = resolveBundledPluginPublicModulePath({ pluginId, artifactBasename: "index.js" });
  return resolveRuntimeWorkerUrl(
    createPluginRuntimeProcessEntrypoint(name, pathToFileURL(entry).href),
  );
}

describe.skipIf(reader === undefined && process.env.OPENCLAW_TEST_POSTGRES_STREAMING_SPLIT !== "1")(
  "physical streaming endpoint split",
  () => {
    let primary: Client;
    let standby: Client;
    let root: string;
    function input() {
      assert(typeof writer === "string" && writer, "Missing streaming conformance writer");
      assert(typeof reader === "string" && reader, "Missing streaming conformance reader");
      return {
        connection: writer,
        schemaPrefix: prefix,
        reader: { connection: reader, maxLagMs: 60_000, timeoutMs: 5_000 },
      };
    }

    beforeAll(async () => {
      const pg = input();
      primary = new Client({ connectionString: pg.connection });
      standby = new Client({ connectionString: pg.reader.connection });
      await primary.connect();
      await standby.connect();
      for (const [client, recovery] of [
        [primary, false],
        [standby, true],
      ] as const) {
        expect((await client.query("SELECT pg_is_in_recovery() AS recovery")).rows).toEqual([
          { recovery },
        ]);
      }
      root = dirs.make("pg-streaming-split-");
      vi.stubEnv("OPENCLAW_STATE_DIR", root);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
      installDatabaseEngineSelection({
        effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
        postgres: pg,
      });
    });

    afterAll(async () => {
      try {
        await closeOpenClawAgentDatabasesAsync();
        await closeOpenClawStateDatabaseAsync();
        if (root) {
          const { rows } = await primary.query<{ nspname: string }>(
            "SELECT nspname FROM pg_namespace WHERE starts_with(nspname, $1)",
            [`${prefix}_`],
          );
          for (const { nspname } of rows) {
            await primary.query(`DROP SCHEMA ${primary.escapeIdentifier(nspname)} CASCADE`);
          }
        }
      } finally {
        await Promise.all([primary?.end(), standby?.end()]);
        resetDatabaseEngineSelectionForTest();
        vi.unstubAllEnvs();
      }
    });

    it("keeps RETURNING and reads inside a write transaction on the writer; ordinary and snapshot state reads go to the standby", async () => {
      withEngineStoreAdmission(() => {
        const database = openOpenClawStateDatabase();
        const write = (value: string) =>
          database.db
            .prepare(
              "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, 1) RETURNING pg_is_in_recovery()::int AS replica",
            )
            .get(value, JSON.stringify(value));
        const prepared = database.db.prepare("SELECT pg_is_in_recovery()::int AS replica");
        expect(write("committed")).toEqual({ replica: 0 });
        expect(
          database.db.prepare("SELECT 1; SELECT pg_is_in_recovery()::int AS replica").get(),
        ).toEqual({ replica: 1 });
        database.db.exec("BEGIN READ ONLY");
        try {
          expect(database.db.isTransaction).toBe(true);
          expect
            .soft(() => database.db.prepare("SELECT pg_try_advisory_xact_lock(49286)").get())
            .toThrow(/writer|snapshot/);
          expect(prepared.get()).toEqual({ replica: 1 });
        } finally {
          database.db.exec("ROLLBACK");
        }
        expect(() =>
          runOpenClawStateWriteTransaction(
            ({ db }) => {
              expect(prepared.get()).toEqual({ replica: 0 });
              expect(write("rolled-back")).toEqual({ replica: 0 });
              expect(
                db
                  .prepare(
                    "SELECT pg_is_in_recovery()::int AS replica, state_key FROM config_machine_state WHERE state_key = 'rolled-back'",
                  )
                  .get(),
              ).toEqual({ replica: 0, state_key: "rolled-back" });
              throw new Error("rollback fixture");
            },
            { database },
          ),
        ).toThrow("rollback fixture");
      });
      const read = () =>
        withEngineStoreAdmission(() =>
          withOpenClawStateDatabaseReadOnly(({ db }) => {
            const rows = () =>
              db
                .prepare(
                  "SELECT pg_is_in_recovery()::int AS replica, state_key FROM config_machine_state WHERE state_key IN ('committed', 'rolled-back')",
                )
                .all();
            return [rows(), runOwnedReadSnapshotSync(db, rows)];
          }),
        );
      const expected = [{ replica: 1, state_key: "committed" }];
      expect(read()).toEqual([expected, expected]);
    });

    it("keeps a newer failed write receipt pending when an older worker publishes late", async () => {
      const pg = input();
      getPostgresPool();
      await primary.query(
        `CREATE SCHEMA "${prefix}_receipts"; CREATE TABLE "${prefix}_receipts".items (id int PRIMARY KEY)`,
      );
      const read = () =>
        withPostgresReadConnection(
          pg,
          async (db) =>
            (await db.query(`SELECT id FROM "${prefix}_receipts".items ORDER BY id`)).rows,
        );
      expect(await read()).toEqual([]);
      const gate = new Int32Array(new SharedArrayBuffer(4));
      const start = (id: 1 | 2) => {
        const worker = createConformanceWorker(
          resolveRuntimeWorkerUrl({
            currentModuleUrl: import.meta.url,
            sourceWorkerName: "postgres-receipt.worker.test-support",
            distWorkerPath: "infra/database-engine/postgres-receipt.worker.test-support.js",
          }),
          { postgres: pg, gate: gate.buffer, id },
          pg,
        );
        const done = conformanceWorkerResult<{ committed: number }>(worker, "writer receipt");
        const signal = Promise.race([once(worker, "message").then(([value]) => value), done]);
        return { worker, done, signal };
      };
      const later = start(2);
      let earlier: ReturnType<typeof start> | undefined;
      try {
        expect(await later.signal).toBe("ready");
        earlier = start(1);
        expect(await earlier.signal).toBe("sampled");
        later.worker.postMessage("commit", []);
        expect(await later.done).toEqual({ committed: 2 });
        expect(() => requiredReplayPosition()).toThrow(/replay-pending/);
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        expect(await earlier.done).toEqual({ committed: 1 });
        expect(() => requiredReplayPosition()).toThrow(/replay-pending/);
        expect(await read()).toEqual([{ id: 1 }, { id: 2 }]);
        expect(replayReceiptPending()).toBe(false);
      } finally {
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        await Promise.allSettled([
          later.worker.terminate(),
          earlier?.worker.terminate(),
          later.done,
          earlier?.done,
        ]);
      }
    });

    it("pins an exported state snapshot to its exporting reader instance", async () => {
      if (getEnvironmentData("openclaw.test.state.conformance.multipleReaders")) {
        const identity = async (client: Client) =>
          (
            await client.query(
              "SELECT pg_is_in_recovery() AS replica,inet_server_addr() AS server,current_setting('port') AS port,extract(epoch FROM pg_postmaster_start_time())::text AS started",
            )
          ).rows[0];
        const other = new Client({ connectionString: input().reader.connection });
        await other.connect();
        try {
          const first = await identity(standby);
          const second = await identity(other);
          expect(second.replica).toBe(true);
          expect(first).not.toEqual(second);
        } finally {
          await other.end();
        }
      }
      withEngineStoreAdmission(() => openOpenClawStateDatabase());
      await withOpenClawStateDatabaseReadSnapshot(async () => {
        const retained = postgresStateReadSnapshot.getStore();
        assert(retained);
        expect.soft(retained.snapshot).toMatch(/^[0-9a-f-]+@[0-9]+:[0-9]+$/iu);
        const read = () =>
          withEngineStoreAdmission(() =>
            withOpenClawStateDatabaseReadOnly(({ db }) =>
              db.prepare("SELECT pg_is_in_recovery()::int AS reader").get(),
            ),
          );
        expect(read()).toEqual({ reader: 1 });
        const wrong = retained.snapshot.split("@")[0] + "@0:0";
        expect(() => postgresStateReadSnapshot.run({ ...retained, snapshot: wrong }, read)).toThrow(
          /reader.*instance|wrong-instance/i,
        );
      });
    });

    it("persists a Doctor reconciliation warning to an existing writer ledger with the reader offline", async () => {
      installDatabaseProcessRole("cli-oneshot");
      const stateDir = dirs.make("split-update-warning-");
      vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
      const { createUpdateRun, finishUpdateRun } = await import("../update-run-ledger.js");
      const { readBackupEngine } = await import("./physical-store.js");
      const { noteStaleUpdateRuns } = await import("../../commands/doctor-update-run.js");
      const interrupted = await import("../update-run-interruption-worker.js");
      const { runId } = createUpdateRun({ trigger: "cli" });
      finishUpdateRun(runId, { status: "succeeded" });
      await closeOpenClawStateDatabaseAsync();
      const anchor = readBackupEngine(path.join(stateDir, "state", "openclaw.sqlite"));
      assert(anchor.engine === "postgres");
      const ledger = primary.escapeIdentifier(anchor.namespace) + ".update_runs";
      const steps = async () =>
        (await primary.query("SELECT steps_json FROM " + ledger + " WHERE run_id=$1", [runId]))
          .rows[0]?.steps_json;
      expect(await steps()).toBeDefined();
      const pg = input();
      const selection = {
        effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
        postgres: {
          ...pg,
          reader: {
            ...pg.reader,
            connection: "postgresql://localhost/test?host=/nonexistent&sslmode=disable",
          },
        },
      };
      await withDatabaseEngineSelection(selection, () =>
        noteStaleUpdateRuns({ migrateState: false }),
      );
      expect(postgresReaderStatus().reason).toBe("unreachable");
      const detail = "synthetic interrupted update fixture";
      using failure = vi
        .spyOn(interrupted, "readInterruptedUpdateCandidateAsync")
        .mockRejectedValueOnce(new Error(detail));
      await withDatabaseEngineSelection(selection, () => noteStaleUpdateRuns());
      expect(failure).toHaveBeenCalledOnce();
      const saved = JSON.stringify(await steps());
      expect(saved).toContain("warning:update-history-reconciliation");
      expect(saved).not.toContain("missing update_runs");
      expect(saved).toContain(detail);
    });

    it("reports a retired standby statement timeout as a blocked read and recovers", () => {
      withEngineStoreAdmission(() => {
        const { db } = openOpenClawStateDatabase();
        db.exec("BEGIN READ ONLY");
        db.exec("SET LOCAL statement_timeout = '30ms'");
        expect
          .soft(() => db.prepare("SELECT pg_sleep(0.25)").get())
          .toThrow(/reader blocked: read-failed/);
        expect
          .soft(postgresReaderStatus())
          .toMatchObject({ routing: "blocked", reason: "read-failed" });
        expect(db.prepare("SELECT pg_is_in_recovery()::int AS replica").get()).toEqual({
          replica: 1,
        });
      });
    });

    it("imports a writer-owned snapshot only while its primary exporter is present", async () => {
      const read = () =>
        withEngineStoreAdmission(() =>
          withOpenClawStateDatabaseReadOnly(({ db }) =>
            db.prepare("SELECT pg_is_in_recovery()::int AS replica").get(),
          ),
        );
      withEngineStoreAdmission(() => openOpenClawStateDatabase());
      await withPostgresWriter(() =>
        withOpenClawStateDatabaseReadSnapshot(async () => {
          const retained = postgresStateReadSnapshot.getStore();
          assert(retained);
          expect(retained.snapshot).toMatch(/^[0-9a-f-]+@writer:[0-9]+:[0-9]+$/iu);
          expect(read()).toEqual({ replica: 0 });
          const snapshot = retained.snapshot.split("@")[0] + "@writer:0:0";
          expect(() => postgresStateReadSnapshot.run({ ...retained, snapshot }, read)).toThrow(
            /different instance/i,
          );
        }),
      );
      expect(read()).toEqual({ replica: 1 });
    });

    it("opens an explicitly read-only store without a writer and never silently replaces a missing reader", async () => {
      const pg = input();
      const absent = "postgresql://localhost/test?host=/nonexistent&sslmode=disable";
      const schema = {
        id: "reader_fixture",
        version: 1,
        sqlite: "",
        postgres: "CREATE TABLE items (id bigint PRIMARY KEY)",
      };
      using fixture = createPostgresEngineTestFixture({
        directory: dirs.make("split-reader-"),
        connection: pg.connection,
        reader: pg.reader,
        schemaPrefix: prefix,
        schema,
      });
      const fixtureWriter = withEngineStoreAdmission(() => fixture.open());
      const { anchor } = fixtureWriter;
      const fetch = (connection: string, readConnection: string) =>
        withEngineStoreAdmission(() => {
          const db = openPostgresEngineTestStore({
            anchor,
            schema,
            input: {
              ...pg,
              connection,
              readOnly: true,
              reader: { ...pg.reader, connection: readConnection },
            },
          });
          try {
            const buffer = getPostgresPool().replayPosition;
            assert(buffer);
            const shared = new BigUint64Array(buffer);
            const admitted = Atomics.xor(shared, 2, 1n);
            try {
              expect.soft(() => db.prepare("SELECT 1").get()).toThrow(/wrong-store/);
            } finally {
              Atomics.store(shared, 2, admitted);
            }
            db.exec("BEGIN READ ONLY");
            expect(db.isTransaction).toBe(true);
            db.exec("ROLLBACK");
            db.prepare("START TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
            expect(db.isTransaction).toBe(true);
            expect
              .soft(() => db.prepare("SELECT pg_advisory_lock(49287)").get())
              .toThrow(/writer|snapshot/);
            const result = db.prepare("SELECT pg_is_in_recovery()::int AS replica").get();
            db.exec("ROLLBACK");
            return result;
          } finally {
            db.close();
          }
        });
      expect.soft(() => fetch(pg.connection, absent)).toThrow(/reader|readConnection/i);
      expect.soft(() => fetch(pg.connection, pg.connection)).toThrow(/reader|readConnection/i);
      expect(fetch(absent, pg.reader.connection)).toEqual({ replica: 1 });
      const buffer = getPostgresPool().replayPosition;
      assert(buffer);
      const position = new BigUint64Array(buffer);
      const original = Atomics.xor(position, 2, 1n);
      try {
        expect(() => fetch(absent, pg.reader.connection)).toThrow(/wrong-store/);
        await expect
          .soft(withPostgresReadConnection(pg, async () => 1))
          .rejects.toThrow(/wrong-store/);
      } finally {
        Atomics.store(position, 2, original);
      }
      const receiptBefore = Atomics.load(position, 0);
      await withPostgresConnection(pg, async (client) => {
        await client.query(`INSERT INTO "${fixtureWriter.schema}".items VALUES (17)`);
      });
      expect.soft(Atomics.load(position, 0)).toBeGreaterThan(receiptBefore);
      markReceiptFailure();
      expect.soft(() => fetch(absent, pg.reader.connection)).toThrow(/replay-pending/);
      await expect(withPostgresReadConnection(pg, async () => 1)).resolves.toBe(1);
      expect(replayReceiptPending()).toBe(false);
      expect(fetch(absent, pg.reader.connection)).toEqual({ replica: 1 });
      markReceiptFailure();
      expect(fetch(pg.connection, pg.reader.connection)).toEqual({ replica: 1 });
      expect(replayReceiptPending()).toBe(false);
    });

    it.each([true, false])(
      "keeps reads blocked until the original writer settles a disconnected COMMIT (commit=%s)",
      async (commitParent) => {
        const pg = input();
        const namespace = primary.escapeIdentifier(
          prefix + (commitParent ? "_uncertain_commit" : "_uncertain_abort"),
        );
        const table = namespace + ".items";
        await primary.query(`CREATE SCHEMA ${namespace}; CREATE TABLE ${namespace}.parents (id int PRIMARY KEY);
        INSERT INTO ${namespace}.parents VALUES (1); CREATE TABLE ${table} (id int PRIMARY KEY REFERENCES ${namespace}.parents DEFERRABLE INITIALLY DEFERRED)`);
        const read = () =>
          withPostgresReadConnection(
            pg,
            async (db) => (await db.query("SELECT id FROM " + table)).rows,
          );
        await primary.query("BEGIN");
        try {
          await primary.query("DELETE FROM " + namespace + ".parents");
          await withPostgresConnection(pg, async (owner) => {
            await owner.query("BEGIN");
            const result = await owner.query<{ pid: number }>(
              "INSERT INTO " + table + " VALUES (1) RETURNING pg_backend_pid() AS pid",
            );
            const pid = result.rows[0]!.pid;
            const commit = owner.query("COMMIT").then(
              () => false,
              () => true,
            );
            await expect
              .poll(
                async () =>
                  (
                    await primary.query(
                      "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waiting",
                      [pid],
                    )
                  ).rows[0].waiting,
              )
              .toBe(true);
            await owner.end();
            expect(await commit).toBe(true);
          });
          expect(replayReceiptPending()).toBe(true);
          const probe = () =>
            withEngineStoreAdmission(() => {
              const { db } = openOpenClawStateDatabase();
              return db.prepare("SELECT pg_is_in_recovery()::int AS replica").get();
            });
          expect.soft(probe).toThrow(/replay-pending/);
          await expect.soft(read()).rejects.toThrow(/replay-pending/);
          expect.soft(replayReceiptPending()).toBe(true);
        } finally {
          await primary.query(commitParent ? "ROLLBACK" : "COMMIT");
        }
        await expect.poll(read).toEqual(commitParent ? [{ id: 1 }] : []);
        expect(replayReceiptPending()).toBe(false);
      },
    );

    it("refuses an independent maintenance snapshot from another database on the same replica", async () => {
      const pg = input();
      const other = new URL(pg.reader.connection);
      other.pathname = other.pathname === "/postgres" ? "/template1" : "/postgres";
      const read = vi.fn(async (client: Client) => client.query("SELECT 1"));
      await expect(
        withPostgresReadConnection(
          { ...pg, reader: { ...pg.reader, connection: other.href } },
          read,
        ),
      ).rejects.toThrow(/wrong-store/);
      expect(read).not.toHaveBeenCalled();
    });

    it("returns the committed agent row from the standby", async () => {
      const options = { agentId: "split-proof" };
      withEngineStoreAdmission(() => {
        const { db } = openOpenClawAgentDatabase(options);
        expect(
          db
            .prepare(
              "UPDATE schema_meta SET updated_at = 123 WHERE meta_key = 'primary' RETURNING pg_is_in_recovery()::int AS replica",
            )
            .get(),
        ).toEqual({ replica: 0 });
      });
      const read = () =>
        withEngineStoreAdmission(() =>
          withOpenClawAgentDatabaseReadOnly(
            ({ db }) =>
              db
                .prepare(
                  "SELECT pg_is_in_recovery()::int AS replica, updated_at::int AS stamp FROM schema_meta WHERE meta_key = 'primary'",
                )
                .get(),
            options,
          ),
        );
      expect(read()).toEqual({ found: true, value: { replica: 1, stamp: 123 } });
    });

    it("discovers persisted sandbox workspaces during startup with an offline reader", async () => {
      installDatabaseProcessRole("cli-oneshot");
      const agentId = "keeper";
      const rawSessionKey = "agent:keeper:inventory";
      const env = {
        ...process.env,
        OPENCLAW_STATE_DIR: root,
        OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
      };
      withEngineStoreAdmission(() => {
        const { db } = openOpenClawAgentDatabase({ agentId, env });
        db.prepare(
          "INSERT INTO session_nodes (session_key,current_session_id,entry_json,updated_at) VALUES (?, 'legacy', '{}', 1)",
        ).run(rawSessionKey);
      });
      await closeOpenClawAgentDatabasesAsync();
      const workspace = path.join(root, "workspace");
      const sandbox = {
        mode: "all",
        scope: "session",
        workspaceAccess: "none",
        workspaceRoot: path.join(root, "sandboxes"),
      } as const;
      const { sandboxWorkspaceDir } = resolveSandboxWorkspaceLayoutPaths({
        cfg: sandbox,
        agentId,
        rawSessionKey,
        workspaceDir: workspace,
      });
      fs.mkdirSync(sandboxWorkspaceDir, { recursive: true });
      fs.writeFileSync(
        path.join(sandboxWorkspaceDir, "openclaw-workspace-state.json"),
        '{"version":1}',
      );
      const config = {
        agents: { entries: { keeper: { workspace, sandbox }, fresh: {} } },
        database: {
          engine: "postgres" as const,
          postgres: {
            connection: input().connection,
            schemaPrefix: prefix,
            readConnection: "postgresql://localhost/test?host=/nonexistent&sslmode=disable",
          },
        },
      };
      const discovered = await discoverDatabases(root, config, env);
      expect(discovered.legacySources).toBe(true);
      expect(discovered.targets).toContainEqual(
        expect.objectContaining({ agentId: "fresh", version: 0 }),
      );
    });

    it("recovers outbound work without a standby and leaves passive reads blocked", async () => {
      const { enqueueDelivery, loadUnfinishedDeliveries } =
        await import("../outbound/delivery-queue-storage.js");
      const { recoverPendingDeliveries } = await import("../outbound/delivery-queue-recovery.js");
      const { captureDeliveryQueueStateContext, countPendingDeliveryQueueEntries } =
        await import("../delivery-queue-sqlite.js");
      const { OUTBOUND_DELIVERY_QUEUE_NAME } =
        await import("../outbound/delivery-queue-namespaces.js");
      const stateDir = dirs.make("split-outbound-");
      const pg = input();
      const selection = {
        effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
        postgres: {
          ...pg,
          reader: {
            ...pg.reader,
            connection: "postgresql://localhost/test?host=/nonexistent&sslmode=disable",
          },
        },
      };
      await withDatabaseEngineSelection(selection, async () => {
        const context = captureDeliveryQueueStateContext(stateDir);
        const deliver = vi.fn(async () => {
          expect(isPostgresWriterOperation()).toBe(false);
          return [];
        });
        await enqueueDelivery(
          { channel: "demo-channel-a", to: "fixture", payloads: [{ text: "fixture" }] },
          stateDir,
        );
        const result = await recoverPendingDeliveries(
          { cfg: {}, stateDir, deliver, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
          undefined,
          context,
        );
        expect(result.recovered).toBe(1);
        expect(deliver).toHaveBeenCalledOnce();
        await expect(
          countPendingDeliveryQueueEntries([OUTBOUND_DELIVERY_QUEUE_NAME], stateDir, context),
        ).rejects.toThrow(/reader blocked/i);
        await expect(loadUnfinishedDeliveries(stateDir, context)).rejects.toThrow(
          /reader blocked/i,
        );
      });
    });

    it("keeps every mutating Gateway descriptor on the writer with the reader offline", async () => {
      const { createCoreGatewayMethodDescriptors, listCoreGatewayMethodNames } =
        await import("../../gateway/methods/core-method-policy.js");
      const { runGatewayMethodOperation } = await import("../../gateway/methods/operation.js");
      const { withIndependentPostgresRead } = await import("./writer-operation.js");
      const pg = input();
      const selection = {
        effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
        postgres: {
          ...pg,
          reader: {
            ...pg.reader,
            connection: "postgresql://localhost/test?host=/nonexistent&sslmode=disable",
          },
        },
      };
      await withDatabaseEngineSelection(selection, async () => {
        const database = withEngineStoreAdmission(() =>
          openOpenClawStateDatabase({
            env: { ...process.env, OPENCLAW_STATE_DIR: dirs.make("split-descriptor-") },
          }),
        );
        const probe = withEngineStoreAdmission(() =>
          database.db.prepare("SELECT pg_is_in_recovery()::int AS replica"),
        );
        const dispatch = () => withEngineStoreAdmission(() => probe.get());
        const methods = createCoreGatewayMethodDescriptors(
          Object.fromEntries(listCoreGatewayMethodNames().map((name) => [name, dispatch])),
        );
        const writes = methods.filter(({ operation }) => operation !== "read");
        expect(writes.length).toBeGreaterThan(0);
        for (const { name, operation } of writes) {
          const params = { dismiss: true, action: "update" };
          await runGatewayMethodOperation(operation, params, async () => {
            expect(dispatch(), name).toEqual({ replica: 0 });
            await Promise.resolve();
            expect(dispatch(), name).toEqual({ replica: 0 });
          });
          expect(isPostgresWriterOperation(), name).toBe(false);
        }
        const list = methods.find(({ name }) => name === "cron.list");
        await expect(
          runGatewayMethodOperation(list?.operation, {}, async () => dispatch()),
        ).rejects.toThrow(/reader blocked/i);
        await runGatewayMethodOperation("write", {}, async () => {
          await expect(
            runGatewayMethodOperation(list?.operation, {}, async () => dispatch()),
          ).rejects.toThrow(/reader blocked/i);
          expect(() => withIndependentPostgresRead(dispatch)).toThrow(/reader blocked/i);
          expect(dispatch()).toEqual({ replica: 0 });
        });
      });
    });

    it("checks authorization and handler dispatch for every mutating Gateway RPC offline", async () => {
      const { sendAuthorizationRequest } =
        await import("../../gateway/server-methods.authorization.test-support.js");
      const authorization = await import("../../gateway/server-methods/request-authorization.js");
      const { createGatewayMethodRegistry } = await import("../../gateway/methods/registry.js");
      const { listCoreGatewayMethodNames, createCoreGatewayMethodDescriptors } =
        await import("../../gateway/methods/core-method-policy.js");
      const pg = input();
      const selection = {
        effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
        postgres: {
          ...pg,
          reader: {
            ...pg.reader,
            connection: "postgresql://localhost/test?host=/nonexistent&sslmode=disable",
          },
        },
      };
      await withDatabaseEngineSelection(selection, async () => {
        const db = withEngineStoreAdmission(() =>
          openOpenClawStateDatabase({
            env: { ...process.env, OPENCLAW_STATE_DIR: dirs.make("split-dispatch-") },
          }),
        );
        const query = withEngineStoreAdmission(() =>
          db.db.prepare("SELECT pg_is_in_recovery()::int AS replica"),
        );
        const phases: string[] = [];
        const probe = (phase: string) => {
          expect(
            withEngineStoreAdmission(() => query.get()),
            phase,
          ).toEqual({ replica: 0 });
          phases.push(phase);
        };
        using admission = vi
          .spyOn(authorization, "authorizeGatewayRequestPreDispatch")
          .mockImplementation(async ({ method }) => {
            probe("authorize:" + method);
            return { error: null };
          });
        const handler: GatewayRequestHandler = ({ req, respond }) => {
          probe("handler:" + req.method);
          respond(true, {});
        };
        const methods = createCoreGatewayMethodDescriptors(
          Object.fromEntries(listCoreGatewayMethodNames().map((name) => [name, handler])),
        );
        const methodRegistry = createGatewayMethodRegistry(methods);
        const writes = methods.filter(({ operation }) => operation !== "read");
        for (const { name } of writes) {
          phases.length = 0;
          await sendAuthorizationRequest(
            name,
            { action: "update", dismiss: true },
            { connId: name, methodRegistry },
          );
          expect(phases, name).toEqual(["authorize:" + name, "handler:" + name]);
          expect(isPostgresWriterOperation(), name).toBe(false);
        }
        expect(admission).toHaveBeenCalledTimes(writes.length);
      });
    });

    it("delivers and settles pending session work with an offline reader", async () => {
      const { withSessionDeliveryQueue, enqueueUnclaimedSessionDeliveryFixture } =
        await import("../session-delivery-queue.test-helpers.js");
      const {
        schedulePendingSessionDeliveries,
        startSessionDeliveryRuntime,
        scheduleSessionDelivery,
      } = await import("../session-delivery-queue-runtime.js");
      const { loadPendingSessionDeliveries } = await import("../session-delivery-queue-storage.js");
      const { createGatewaySchedulerClock, createTestGatewayScheduler } =
        await import("../../test-utils/gateway-scheduler-clock.js");
      const pg = input();
      const selection = {
        effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
        postgres: {
          ...pg,
          reader: {
            ...pg.reader,
            connection: "postgresql://localhost/test?host=/nonexistent&sslmode=disable",
          },
        },
      };
      await withDatabaseEngineSelection(selection, () =>
        withSessionDeliveryQueue(async (_dir, queueContext) => {
          const enqueue = (id: string) =>
            enqueueUnclaimedSessionDeliveryFixture(
              {
                kind: "agentTurn",
                sessionKey: "agent:main:main",
                message: "fixture",
                messageId: id,
                expectedMediaUrls: ["https://example.test/fixture.png"],
              },
              queueContext,
            );
          const first = await enqueue("first");
          const clock = createGatewaySchedulerClock(Date.now());
          const scheduler = createTestGatewayScheduler(clock.clock);
          const delivered: string[] = [];
          const stop = startSessionDeliveryRuntime({
            queueContext,
            scheduler,
            log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
            deliver: async (entry) => {
              expect(isPostgresWriterOperation()).toBe(false);
              delivered.push(entry.id);
            },
          });
          try {
            await schedulePendingSessionDeliveries();
            await clock.advanceBy(0);
            expect.soft(delivered).toEqual([first]);
            const second = await enqueue("second");
            expect(await scheduleSessionDelivery(second, queueContext)).toBe(true);
            await clock.advanceBy(1000);
            expect.soft(delivered).toEqual([first, second]);
            await expect(
              withPostgresWriter(() => loadPendingSessionDeliveries(queueContext)),
            ).resolves.toEqual([]);
            await expect(loadPendingSessionDeliveries(queueContext)).rejects.toThrow(
              /reader blocked/i,
            );
          } finally {
            await stop();
            await scheduler.stop();
          }
        }),
      );
    });

    it("resets session inventory and sibling stores with the reader offline", async () => {
      installDatabaseProcessRole("cli-oneshot");
      const { removeAgentSessions } = await import("../../commands/cleanup-utils.js");
      const stateDir = dirs.make("reset-split-");
      const configPath = path.join(stateDir, "openclaw.json");
      const env = {
        ...process.env,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath,
      };
      const agentIds = ["first", "second"];
      const pg = input();
      const readConnection = "postgresql://localhost/test?host=/nonexistent&sslmode=disable";
      const cfg = {
        agents: { entries: { first: {}, second: {} } },
        database: {
          engine: "postgres" as const,
          postgres: { connection: pg.connection, schemaPrefix: prefix, readConnection },
        },
      };
      const selection = {
        effectiveEngines: resolveDatabaseFamilyEngines(cfg),
        postgres: { ...pg, reader: { ...pg.reader, connection: readConnection } },
      };
      const { sessionColdResetStoreBinding, SESSION_RESET_COLD_FILES_SCOPE } =
        await import("../../config/sessions/session-cold-storage-reset-files.js");
      const { resolveSessionColdArchivePath } =
        await import("../../config/sessions/session-cold-storage-codec.js");
      const { readBackupEngine } = await import("./physical-store.js");
      const tables: string[] = [];
      const anchors: string[] = [];
      const retained = Buffer.from("retained archive");
      const hash = createHash("sha256").update(retained).digest();
      const filename = hash.toString("hex") + ".jsonl.zst";
      for (const agentId of agentIds) {
        const { db, path: dbPath } = openOpenClawAgentDatabase({ agentId, env });
        db.prepare(
          "INSERT INTO session_nodes (session_key,current_session_id,entry_json,updated_at) VALUES (?, ?, ?, 1)",
        ).run(
          "agent:" + agentId + ":main",
          agentId,
          JSON.stringify({ sessionId: agentId, updatedAt: 1 }),
        );
        anchors.push(dbPath);
        db.prepare(
          "INSERT INTO cache_entries (scope,key,value_json,blob,updated_at) VALUES (?,?,?,?,1)",
        ).run(SESSION_RESET_COLD_FILES_SCOPE, filename, sessionColdResetStoreBinding({ db }), hash);
        const archive = resolveSessionColdArchivePath(dbPath, filename);
        fs.mkdirSync(path.dirname(archive), { recursive: true });
        fs.writeFileSync(archive, retained);
        const anchor = readBackupEngine(dbPath);
        assert(anchor.engine === "postgres");
        tables.push(primary.escapeIdentifier(anchor.namespace) + ".session_nodes");
      }
      await closeOpenClawAgentDatabasesAsync();
      const shared = path.join(path.dirname(anchors[0]!), "sibling.sqlite");
      fs.linkSync(anchors[1]!, shared);
      const runtime = {
        log: vi.fn(),
        error: vi.fn(),
        exit: (code: number): never => {
          throw new Error("unexpected exit " + code);
        },
      };
      await withDatabaseEngineSelection(selection, () =>
        removeAgentSessions({ stateDir, configPath, env, cfg }, runtime),
      );
      for (const table of tables) {
        expect((await primary.query("SELECT count(*)::int AS n FROM " + table)).rows).toEqual([
          { n: 0 },
        ]);
      }
      expect(fs.readFileSync(resolveSessionColdArchivePath(anchors[0]!, filename))).toEqual(
        retained,
      );
      expect(fs.existsSync(resolveSessionColdArchivePath(anchors[1]!, filename))).toBe(false);
    });

    it("keeps maintenance intent local to one async operation on a reused state connection", async () => {
      installDatabaseProcessRole("cli-oneshot");
      const { db } = openOpenClawStateDatabase();
      const prepared = db.prepare("SELECT pg_is_in_recovery()::int AS replica");
      const read = () => prepared.get();
      const concurrent = withPostgresWriter(async () => {
        await Promise.resolve();
        return read();
      });
      expect(read()).toEqual({ replica: 1 });
      expect(await concurrent).toEqual({ replica: 0 });
      db.exec("BEGIN READ ONLY");
      try {
        expect(() => withPostgresWriter(read)).toThrow(/active reader snapshot/);
      } finally {
        db.exec("ROLLBACK");
      }
      expect(read()).toEqual({ replica: 1 });
    });

    it("does not announce lagging during steady writes to a caught-up physical standby", async () => {
      const pg = input();
      const schema = {
        id: "lag_probe",
        version: 1,
        sqlite: "",
        postgres: "CREATE TABLE items (id bigint PRIMARY KEY)",
      };
      using fixture = createPostgresEngineTestFixture({
        directory: dirs.make("split-activity-"),
        connection: pg.connection,
        reader: { ...pg.reader, maxLagMs: 20 },
        schemaPrefix: prefix,
        schema,
      });
      const db = withEngineStoreAdmission(() => fixture.open());
      const changes = channel("openclaw.postgres.reader");
      const events = vi.fn();
      changes.subscribe(events);
      const idlePosition = async () => {
        const result = await standby.query<{ position: string }>(
          "SELECT pg_last_wal_replay_lsn()::text AS position WHERE pg_last_wal_replay_lsn() = pg_last_wal_receive_lsn() AND clock_timestamp() - pg_last_xact_replay_timestamp() > interval '30 milliseconds'",
        );
        return result.rows[0]?.position;
      };
      try {
        for (let i = 0; i < 4; i++) {
          withEngineStoreAdmission(() => db.prepare("INSERT INTO items VALUES (?)").run(i));
          let observed: unknown;
          await expect
            .poll(
              async () => {
                const before = await idlePosition();
                if (!before) {
                  return false;
                }
                const result = withEngineStoreAdmission(() =>
                  db
                    .prepare(
                      "SELECT pg_is_in_recovery()::int AS replica, count(*)::int AS n FROM items",
                    )
                    .get(),
                );
                const status = postgresReaderStatus();
                if (before !== (await idlePosition())) {
                  return false;
                }
                observed = { result, status };
                return true;
              },
              { timeout: 8000 },
            )
            .toBe(true);
          expect(observed).toMatchObject({
            result: { replica: 1, n: i + 1 },
            status: { reason: "available", lagMs: 0 },
          });
        }
        expect(events.mock.calls.map(([sample]) => sample.reason)).not.toContain("lagging");
      } finally {
        changes.unsubscribe(events);
      }
    });

    async function observeStandbyScans(table: string) {
      const scans = async () => {
        const result = await standby.query<{ scans: string }>(
          "SELECT (seq_scan + COALESCE(idx_scan, 0))::text AS scans FROM pg_stat_user_tables WHERE starts_with(schemaname, $1) AND relname = $2",
          [`${prefix}_`, table],
        );
        return result.rows.length === 1 ? Number(result.rows[0]!.scans) : -1;
      };
      const before = Math.max(0, await scans());
      return async () => expect.poll(scans, { timeout: 8_000 }).toBeGreaterThan(before);
    }

    it("writes a Workboard sessions board and reads it on the standby", async () => {
      type Store = {
        ready(): Promise<void>;
        upsertBoard(board: { id: string; name: string; kind: "sessions" }): Promise<unknown>;
        getSessionsBoard(id: string): Promise<{ name: string }>;
        close(): Promise<void>;
      };
      const { WorkboardStore } = await loadBundledPluginFacade<{
        WorkboardStore: { openSqlite(url: URL): Store };
      }>({ pluginId: "workboard", artifactBasename: "runtime-api.js" });
      const store = WorkboardStore.openSqlite(backendUrl("workboard", "workboardSqlite"));
      const verifyScan = await observeStandbyScans("workboard_boards");
      try {
        await store.ready();
        await store.upsertBoard({ id: "split-proof", name: "Streaming board", kind: "sessions" });
        expect((await store.getSessionsBoard("split-proof")).name).toBe("Streaming board");
      } finally {
        await store.close();
      }
      await verifyScan();
    });

    it("writes a Logbook standup and reads it on the standby", async () => {
      const day = "2026-08-20";
      const text = "Streaming standup";
      type Commands = {
        saveStandup: { input: { day: string; text: string }; output: unknown };
        getStandup: { input: { day: string }; output: { text: string } | null };
      };
      const pg = input();
      const databasePath = path.join(root, "logbook.sqlite");
      const store = await openEngineWorkerStore<Commands>(
        {
          moduleUrl: backendUrl("logbook", "logbookStore"),
          databasePath,
          input: { dataDir: root, postgresInput: pg },
        },
        pg,
      );
      const verifyScan = await observeStandbyScans("standups");
      try {
        await runEngineStoreOperation(
          store,
          pg,
          true,
          (scope) => scope.execute({ type: "saveStandup", input: { day, text } }),
          undefined,
          databasePath,
        );
        const row = await runEngineStoreOperation(
          store,
          pg,
          false,
          (scope) => scope.execute({ type: "getStandup", input: { day } }),
          undefined,
          databasePath,
        );
        expect(row?.text).toBe(text);
      } finally {
        await store.close();
      }
      await verifyScan();
    });

    it("writes a Team Reports run and lists it on the standby", async () => {
      type Store = {
        startRun(run: {
          id: string;
          kind: "manual";
          startedAtMs: number;
          periods: never[];
        }): Promise<unknown>;
        listRuns(): Promise<{ id: string }[]>;
        close(): Promise<void>;
      };
      const { createTeamReportsStore } = await loadBundledPluginFacade<{
        createTeamReportsStore: (options: {
          stateDir: string;
          workerModuleUrl: URL;
        }) => Promise<Store>;
      }>({ pluginId: "team-reports", artifactBasename: "api.js" });
      const store = await createTeamReportsStore({
        stateDir: root,
        workerModuleUrl: backendUrl("team-reports", "teamReportsStore"),
      });
      const verifyScan = await observeStandbyScans("team_reports_runs");
      try {
        await store.startRun({ id: "streaming-run", kind: "manual", startedAtMs: 1, periods: [] });
        expect((await store.listRuns()).map((run) => run.id)).toEqual(["streaming-run"]);
      } finally {
        await store.close();
      }
      await verifyScan();
    });
  },
);
