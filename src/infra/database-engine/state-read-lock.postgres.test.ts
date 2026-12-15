import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { configSnapshotOperations } from "../../config/config-journal-snapshot.worker.js";
import {
  configHealthReadOperations,
  readConfigHealthReceipt,
} from "../../config/io.health-state.kernel.js";
import { writeConfigMachineStateAsync } from "../../state/config-machine-state-async.js";
import { machineStateOperations } from "../../state/config-machine-state.worker.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { readUserBackgroundCommand } from "../../state/user-background.kernel.js";
import {
  ensureUserBackgroundSchema,
  writeUserBackgroundImage,
} from "../../state/user-background.store.js";
import { authProfileCredentialPublication } from "../../state/user-model-account-authority.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import type { WorkerWriteOperationContext } from "../../state/worker-operation-registry.js";
import { readGatewayLockProcessNamespace } from "../gateway-lock-payload.js";
import { acquireGatewayStateOwner } from "../gateway-state-owner.js";
import { retireSqliteDatabaseAdmissionForPath } from "../sqlite-database-admission.js";
import { runSqliteReadSnapshotSync } from "../sqlite-transaction.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { installDatabaseEngineSelection } from "./context.js";
import { resetDatabaseEngineSelectionForTest } from "./context.test-support.js";
import { getPostgresPhysicalFacts } from "./physical-facts.js";
import { resolveDatabaseFamilyEngines } from "./registry.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(!connection)(
  "reads backgrounds while a writer holds the store lock and joins enclosing snapshots",
  async () => {
    const directory = tempDirs.make("state-read-lock-");
    const pathname = path.join(directory, "state.sqlite");
    const options = { path: pathname, env: { ...process.env, OPENCLAW_STATE_DIR: directory } };
    installDatabaseEngineSelection({
      effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
      postgres: { connection: connection!, schemaPrefix: "state_read_lock" },
    });
    const blocker = new pg.Client({ connectionString: connection });
    await blocker.connect();
    let namespace: string | undefined;
    try {
      const { database, first, second, facts } = withEngineStoreAdmission(() => {
        const firstProfile = ensureProfileForEmail("first@example.test", options);
        const secondProfile = ensureProfileForEmail("second@example.test", options);
        const opened = openOpenClawStateDatabase(options);
        const physical = getPostgresPhysicalFacts(opened.db);
        assert(physical, "Expected PostgreSQL state admission");
        opened.db.exec("SET lock_timeout = '100ms'");
        ensureUserBackgroundSchema(options);
        writeUserBackgroundImage(opened.db, {
          profile_id: secondProfile.id,
          asset_id: "target-background",
          image: Buffer.from([255, 216, 255, 217]),
          width: 1,
          height: 1,
        });
        return { database: opened, first: firstProfile, second: secondProfile, facts: physical };
      });
      namespace = facts.namespace;
      const read = () => {
        const reply = readUserBackgroundCommand(database.db, {
          type: "userBackground.snapshot",
          profileId: first.id,
        });
        assert(reply.type === "userBackground.snapshot", "Expected background snapshot");
        return reply;
      };
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock($1::bigint)", [
        createHash("sha256").update(facts.storeId).digest().readBigInt64BE().toString(),
      ]);
      const empty = { status: "ok", asset: null, preference: null };
      expect(withEngineStoreAdmission(read).result).toEqual(empty);
      await blocker.query("ROLLBACK");

      withEngineStoreAdmission(() => {
        runSqliteReadSnapshotSync(database.db, () => {
          expect(read().result).toEqual(empty);
          expect(database.db.isTransaction).toBe(true);
          expect(
            database.db.prepare("SHOW transaction_read_only").get()?.transaction_read_only,
          ).toBe("on");
        });
        expect(() =>
          runOpenClawStateWriteTransaction(
            ({ db }) => {
              db.prepare("UPDATE user_profiles SET merged_into = ? WHERE id = ?").run(
                second.id,
                first.id,
              );
              expect(read().result).toEqual({
                status: "ok",
                asset: {
                  assetId: "target-background",
                  width: 1,
                  height: 1,
                  mime: "image/jpeg",
                  byteLength: 4,
                },
                preference: null,
              });
              expect(db.isTransaction).toBe(true);
              throw new Error("rollback enclosing write");
            },
            { database },
          ),
        ).toThrow("rollback enclosing write");
        expect(read().result).toEqual(empty);
      });
    } finally {
      await blocker.query("ROLLBACK");
      await closeOpenClawStateDatabaseByPathAsync(pathname);
      retireSqliteDatabaseAdmissionForPath(pathname);
      resetDatabaseEngineSelectionForTest();
      try {
        if (namespace) {
          await blocker.query(`DROP SCHEMA "${namespace}" CASCADE`);
        }
      } finally {
        await blocker.end();
      }
    }
  },
);

it.skipIf(!connection)(
  "runs opted-in state handlers beside a shared lock but keeps legacy statements exclusive",
  async () => {
    const directory = tempDirs.make("state-atomic-lock-");
    const pathname = path.join(directory, "state.sqlite");
    const options = { path: pathname, env: { ...process.env, OPENCLAW_STATE_DIR: directory } };
    installDatabaseEngineSelection({
      effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
      postgres: { connection: connection!, schemaPrefix: "state_atomic_lock" },
    });
    const blocker = new pg.Client({ connectionString: connection });
    await blocker.connect();
    let namespace: string | undefined;
    try {
      const { database, facts } = withEngineStoreAdmission(() => {
        const opened = openOpenClawStateDatabase(options);
        const physical = getPostgresPhysicalFacts(opened.db);
        assert(physical, "Expected PostgreSQL state admission");
        opened.db.exec("SET lock_timeout = '100ms'");
        return { database: opened, facts: physical };
      });
      namespace = facts.namespace;
      const context: WorkerWriteOperationContext = {
        open: () => database,
        stateOptions: () => options,
        write: (operation, transactionOptions) =>
          runOpenClawStateWriteTransaction(operation, { ...options, database }, transactionOptions),
        writeAdmitted() {
          throw new Error("Unexpected admitted-write path");
        },
      };
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock_shared($1::bigint)", [
        createHash("sha256").update(facts.storeId).digest().readBigInt64BE().toString(),
      ]);
      withEngineStoreAdmission(() => {
        expect(
          machineStateOperations["machineState.write"](
            { key: "test.atomic", value: { count: 1 } },
            context,
          ),
        ).toBeGreaterThan(0);
        expect(
          configSnapshotOperations["config.health.patch"](
            {
              configPath: pathname,
              patch: { last_observed_suspicious_signature: "observed" },
              expected: null,
              updatedAtMs: 1,
            },
            context,
          ),
        ).toBe(true);
        const prior = configHealthReadOperations["config.health.read"](undefined, database.db);
        const expected = prior.snapshot.basis[pathname];
        assert(expected, "Expected the original config-health basis");
        expect(expected.suspiciousSignature).toBe("observed");
        const initialReceipt = readConfigHealthReceipt(pathname);
        expect(initialReceipt).toBeDefined();
        expect(
          configSnapshotOperations["config.health.patch"](
            {
              configPath: pathname,
              patch: { last_observed_suspicious_signature: "winner" },
              expected,
              updatedAtMs: 2,
            },
            context,
          ),
        ).toBe(true);
        const winningReceipt = readConfigHealthReceipt(pathname);
        expect(winningReceipt).toBeDefined();
        expect(winningReceipt).not.toBe(initialReceipt);
        expect(
          configSnapshotOperations["config.health.patch"](
            {
              configPath: pathname,
              patch: { last_observed_suspicious_signature: "stale" },
              expected,
              updatedAtMs: 3,
            },
            context,
          ),
        ).toBe(false);
        expect(readConfigHealthReceipt(pathname)).toBe(winningReceipt);
        expect(() =>
          runOpenClawStateWriteTransaction(
            () => {
              throw new Error("Legacy statement entered without its exclusive lock");
            },
            { ...options, database },
            { singleStatement: true },
          ),
        ).toThrow(/lock timeout/);
      });
      expect(
        (
          await blocker.query(
            `SELECT value_json FROM "${namespace}".config_machine_state WHERE state_key = $1`,
            ["test.atomic"],
          )
        ).rows,
      ).toEqual([{ value_json: '{"count":1}' }]);
      expect(
        (
          await blocker.query(
            `SELECT last_observed_suspicious_signature, updated_at_ms::integer AS updated_at_ms FROM "${namespace}".config_health_entries WHERE config_path = $1`,
            [pathname],
          )
        ).rows,
      ).toEqual([{ last_observed_suspicious_signature: "winner", updated_at_ms: 2 }]);
    } finally {
      await blocker.query("ROLLBACK");
      await closeOpenClawStateDatabaseByPathAsync(pathname);
      retireSqliteDatabaseAdmissionForPath(pathname);
      resetDatabaseEngineSelectionForTest();
      try {
        if (namespace) {
          await blocker.query(`DROP SCHEMA "${namespace}" CASCADE`);
        }
      } finally {
        await blocker.end();
      }
    }
  },
);

it.skipIf(!connection)(
  "keeps normalized credential writes and authority unpublished behind a shared store lock",
  async () => {
    const directory = tempDirs.make("state-credential-lock-");
    const pathname = path.join(directory, "state.sqlite");
    const options = { path: pathname, env: { ...process.env, OPENCLAW_STATE_DIR: directory } };
    installDatabaseEngineSelection({
      effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
      postgres: { connection: connection!, schemaPrefix: "state_credential_lock" },
    });
    const blocker = new pg.Client({ connectionString: connection });
    await blocker.connect();
    let namespace: string | undefined;
    let owner: ReturnType<typeof acquireGatewayStateOwner> | undefined;
    let write: Promise<number> | undefined;
    let unsubscribe: (() => void) | undefined;
    try {
      const { facts, expectedIdentity } = withEngineStoreAdmission(() => {
        const database = openOpenClawStateDatabase(options);
        const physical = getPostgresPhysicalFacts(database.db);
        assert(physical, "Expected PostgreSQL state admission");
        owner = acquireGatewayStateOwner({
          databasePath: pathname,
          payload: {
            pid: process.pid,
            processNamespace: readGatewayLockProcessNamespace(),
            createdAt: new Date().toISOString(),
            configPath: path.join(directory, "openclaw.json"),
            role: "gateway",
          },
        });
        const { identity } = captureOpenClawStateWorkerContext(options).admission;
        return {
          facts: physical,
          expectedIdentity: `${identity.key}:${identity.birthtime ?? ""}`,
        };
      });
      namespace = facts.namespace;
      const initial = { version: 1, profiles: {} };
      const replacement = { ...initial, order: {} };
      await writeConfigMachineStateAsync("authProfiles.store", initial, options);
      const events: { kind: string; identity: unknown }[] = [];
      const committed: unknown[] = [];
      unsubscribe = authProfileCredentialPublication.subscribeFacts((change) => {
        events.push({
          kind: change.kind,
          identity: change.kind === "committed" ? change.receipt.source.identity : change.identity,
        });
        if (change.kind === "committed") {
          committed.push(change.receipt.facts.get("store"));
        }
      });
      const readRow = async () =>
        (
          await blocker.query(
            `SELECT value_json FROM "${namespace}".config_machine_state WHERE state_key = $1`,
            ["authProfiles.store"],
          )
        ).rows;
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock_shared($1::bigint)", [
        createHash("sha256").update(facts.storeId).digest().readBigInt64BE().toString(),
      ]);
      write = writeConfigMachineStateAsync("  authProfiles.store  ", replacement, options);
      const waitingForLock = vi.waitFor(async () => {
        const waiting = await blocker.query(
          "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ExclusiveLock' AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
        );
        expect(waiting.rows).toHaveLength(1);
      });
      try {
        await Promise.race([
          waitingForLock,
          write.then(() => {
            throw new Error("Credential write completed while the shared store lock was held");
          }),
        ]);
      } finally {
        await waitingForLock.catch(() => {});
      }
      expect(events).toEqual([{ kind: "pending", identity: expectedIdentity }]);
      expect(committed).toEqual([]);
      const lockedRow = await blocker.query(
        `SELECT value_json FROM "${namespace}".config_machine_state WHERE state_key = $1 FOR UPDATE NOWAIT`,
        ["authProfiles.store"],
      );
      expect(lockedRow.rows).toEqual([{ value_json: JSON.stringify(initial) }]);
      await blocker.query("ROLLBACK");
      expect(await write).toBeGreaterThan(0);
      expect(events).toEqual([
        { kind: "pending", identity: expectedIdentity },
        { kind: "committed", identity: expectedIdentity },
        { kind: "settled", identity: expectedIdentity },
      ]);
      expect(committed).toEqual([{ kind: "postimage", value: replacement }]);
      expect(await readRow()).toEqual([{ value_json: JSON.stringify(replacement) }]);
    } finally {
      try {
        await blocker.query("ROLLBACK");
        await write?.catch(() => {});
        unsubscribe?.();
        await closeOpenClawStateDatabaseByPathAsync(pathname);
      } finally {
        owner?.release();
        retireSqliteDatabaseAdmissionForPath(pathname);
        resetDatabaseEngineSelectionForTest();
        try {
          if (namespace) {
            await blocker.query(`DROP SCHEMA "${namespace}" CASCADE`);
          }
        } finally {
          await blocker.end();
        }
      }
    }
  },
);
