// @module-tag postgres-backup
import "../test-utils/prepare-compiled-subprocesses.js";
import "../infra/database-engine/backup-worker.test-support.js";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { getEnvironmentData } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createConfigIO } from "../config/io.factory.js";
import { sha256FileSync } from "../infra/crypto-digest.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { openEngineStore } from "../infra/database-engine/open.js";
import { readBackupEngine } from "../infra/database-engine/physical-store.js";
import { materializeDatabasePort } from "../infra/database-engine/port.worker.js";
import * as postgresStore from "../infra/database-engine/postgres-store-metadata.js";
import { statePortProvider } from "../infra/database-engine/state-port.js";
import * as gatewayLock from "../infra/gateway-lock.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { retireSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import { quoteSqliteIdentifier as quote } from "../infra/sqlite-schema-sql.js";
import * as leaseProcess from "../infra/state-lease-process-owner.js";
import { encodeRun } from "../infra/update-run-codec.js";
import { createUpdateRunRecordFixture } from "../infra/update-run-record.test-support.js";
import * as backupCore from "../snapshot/database-backup-core.worker.js";
import { PostgresRecoveryDatabaseMismatchError } from "../snapshot/database-backup-errors.js";
import * as backup from "../snapshot/database-backup.js";
import {
  clonePostgresUpgradeInWorker,
  retirePostgresUpgradeInWorker,
} from "../snapshot/database-backup.operations.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { inspectStateSqlite, stateEngineSchema } from "../state/openclaw-state-db-engine.js";
import * as upgradeInventory from "../state/state-upgrade-databases.js";
import { readStateUpgradeRestoreManifest } from "../state/state-upgrade-restore-manifest.js";
import { publishStateUpgradeRestore } from "../state/state-upgrade-restore.js";
import { withEnvAsync } from "../test-utils/env.js";
import { checkRelease } from "./check-release.js";
import {
  discardPreparedPostgresRecovery,
  PreparedPostgresRecoveryRetainedError,
  discardUpdatePostgresRecovery,
  prepareUpdatePostgresRecovery,
  recordPreparedPostgresRecoveryPublication,
} from "./postgres-recovery.js";
import { MANIFEST_RESTORE_SOURCE } from "./rollback-source.js";

const configured = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const directories = useAutoCleanupTempDirTracker(afterEach);

describe.skipIf(!connection)("prepared PostgreSQL update cutover", () => {
  const admin = new Client({ connectionString: connection });
  const roles = new Set<string>();
  const clients = new Set<Client>();
  beforeAll(() => admin.connect());
  afterAll(() => admin.end());
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const client of clients) {
      await client.end();
    }
    clients.clear();
    for (const role of roles) {
      const namespaces = await admin.query<{ nspname: string }>(
        "SELECT nspname FROM pg_namespace WHERE nspowner = $1::regrole",
        [role],
      );
      for (const { nspname } of namespaces.rows) {
        await admin.query(`DROP SCHEMA "${nspname.replaceAll('"', '""')}" CASCADE`);
      }
      await admin.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
    }
    roles.clear();
  });

  async function fixture(sourceVersion: number | "native" = 41, signal?: AbortSignal) {
    const root = directories.make("postgres-cutover-");
    const releaseRoot = path.join(root, "releases", "candidate", "openclaw");
    fs.mkdirSync(releaseRoot, { recursive: true });
    fs.mkdirSync(path.join(root, "state"));
    const sourcePath = path.join(root, "state", "openclaw.sqlite");
    const seedPath = path.join(root, "seed.sqlite");
    const id = randomUUID().replaceAll("-", "");
    const storeId = randomUUID();
    let namespace = `cutover_${id}`;
    const role = `cutover_role_${id}`;
    const password = randomUUID();
    await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER PASSWORD '${password}'`);
    roles.add(role);
    const database = (
      await admin.query<{ database: string }>("SELECT current_database() AS database")
    ).rows[0]!.database;
    await admin.query(`GRANT CREATE ON DATABASE "${database.replaceAll('"', '""')}" TO "${role}"`);
    const url = new URL(connection!);
    url.searchParams.delete("user");
    url.searchParams.delete("password");
    url.username = role;
    url.password = password;
    const client = new Client({ connectionString: url.toString() });
    clients.add(client);
    await client.connect();
    expect(
      (await client.query("SELECT current_setting('is_superuser') AS superuser")).rows[0]
        ?.superuser,
    ).toBe("off");
    if (sourceVersion === "native") {
      withEngineStoreAdmission(() => {
        using handle = openNodeSqliteDatabase(sourcePath);
        openEngineStore({
          anchor: handle,
          schema: stateEngineSchema,
          input: { connection: url.href, schemaPrefix: "cutover" },
          inspectSqlite: () => inspectStateSqlite(handle),
          prepareAnchor() {},
          openSqlite() {
            throw new Error("Expected native PostgreSQL state");
          },
        }).close();
      });
      const anchor = readBackupEngine(sourcePath);
      if (anchor.engine !== "postgres") {
        throw new Error("Missing native PostgreSQL anchor");
      }
      namespace = anchor.namespace;
      await client.query(
        `INSERT INTO ${quote(namespace)}.config_machine_state(state_key,value_json,updated_at_ms) VALUES ('proof.ack',$1,1)`,
        [JSON.stringify("before-capture")],
      );
    } else {
      const descriptor = await statePortProvider.loadDescriptor(undefined, sourceVersion);
      {
        using source = openNodeSqliteDatabase(seedPath);
        source.exec(descriptor.sqlite);
        for (const fragment of descriptor.fragments ?? []) {
          source.exec(fragment.sqlite);
        }
        source.exec(`PRAGMA user_version = ${sourceVersion}`);
        source
          .prepare("INSERT INTO schema_meta VALUES ('primary', 'global', ?, NULL, ?, 1, 1)")
          .run(sourceVersion, sourceVersion === 41 ? "2026.12.5" : "2026.12.14");
        source
          .prepare(
            "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)",
          )
          .run("proof.ack", '"before-capture"', 1);
        await materializeDatabasePort({
          source: { engine: "sqlite", db: source },
          destination: { engine: "postgres", db: client, namespace },
          descriptor,
          storeId,
          assertCurrent() {},
        });
      }
      {
        using anchor = openNodeSqliteDatabase(sourcePath);
        anchor.exec(
          "CREATE TABLE openclaw_engine_anchor (store_id TEXT NOT NULL, engine TEXT NOT NULL, schema TEXT NOT NULL)",
        );
        anchor
          .prepare("INSERT INTO openclaw_engine_anchor VALUES (?, 'postgres', ?)")
          .run(storeId, namespace);
      }
    }
    const config = {
      database: { engine: "postgres" as const, postgres: { connection: url.toString() } },
    };
    const configPath = path.join(root, "openclaw.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        database: {
          engine: "postgres",
          postgres: { connection: { source: "env", provider: "default", id: "CUTOVER_TEST_DSN" } },
        },
      }),
    );
    const env = {
      ...process.env,
      OPENCLAW_HOME: root,
      OPENCLAW_STATE_DIR: root,
      OPENCLAW_CONFIG_PATH: configPath,
      CUTOVER_TEST_DSN: url.toString(),
    };
    const runId = randomUUID();
    const generation = "cutover-proof";
    const preimage = `${sourcePath}.pre-${generation}`;
    const write = async (value: string) => {
      await client.query(
        `UPDATE "${namespace}".config_machine_state SET value_json = $1, updated_at_ms = updated_at_ms + 1 WHERE state_key = 'proof.ack'`,
        [JSON.stringify(value)],
      );
    };
    const value = async (anchorPath: string) => {
      const anchor = readBackupEngine(anchorPath);
      if (anchor.engine !== "postgres") {
        throw new Error("Expected PostgreSQL recovery anchor");
      }
      return (
        await client.query<{ value_json: string }>(
          `SELECT value_json FROM "${anchor.namespace}".config_machine_state WHERE state_key = 'proof.ack'`,
        )
      ).rows[0]?.value_json;
    };
    const writeHistory = async (phase: "validating" | "activating" | "verifying") => {
      const row = encodeRun(
        createUpdateRunRecordFixture(runId, {
          phase,
          status: "running",
          finishedAtMs: null,
          steps: [{ step: phase, status: "in_progress", startedAtMs: 1 }],
        }),
        { env },
      );
      const columns = Object.keys(row);
      await client.query(
        `INSERT INTO "${namespace}".update_runs (${columns.map(quote).join(",")}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(",")}) ON CONFLICT (run_id) DO UPDATE SET ${columns
          .filter((column) => column !== "run_id")
          .map((column) => `${quote(column)} = EXCLUDED.${quote(column)}`)
          .join(",")}`,
        Object.values(row),
      );
    };
    const history = async (anchorPath: string) => {
      const anchor = readBackupEngine(anchorPath);
      if (anchor.engine !== "postgres") {
        throw new Error("Expected PostgreSQL recovery anchor");
      }
      return (
        await client.query(
          `SELECT row_to_json(t) AS value FROM "${anchor.namespace}".update_runs t WHERE run_id = $1`,
          [runId],
        )
      ).rows[0]?.value;
    };
    const ownedPaths = new Set([sourcePath]);
    const scope = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      signal,
      assertOwnerCurrent() {},
      assertDatabaseAccess(file) {
        if (!ownedPaths.has(file)) {
          throw new Error("Fixture does not own this source");
        }
      },
    });
    const prepare = () =>
      prepareUpdatePostgresRecovery({
        releaseRoot,
        runId,
        sourcePaths: [sourcePath],
        env,
        signal: new AbortController().signal,
      });
    const publish = (extra: Array<{ path: string; engine: "postgres" | "file" }> = []) =>
      scope.run(() =>
        publishStateUpgradeRestore(
          {
            file: path.join(path.dirname(releaseRoot), ".restore"),
            stateDir: root,
            runId,
            generation,
            existing: undefined,
          },
          {
            targets: [{ path: sourcePath, engine: "postgres" }, ...extra],
            config,
            allowPreparedPostgres: true,
          },
        ),
      );
    return {
      root,
      sourcePath,
      releaseRoot,
      client,
      namespace,
      prepare,
      publish,
      write,
      value,
      writeHistory,
      history,
      config,
      preimage,
      generation,
      env,
      runId,
      scope,
      ownedPaths,
    };
  }

  it.each(["completed", "changed during capture", "replaced"] as const)(
    "final cutover: retains the %s clone until its original namespace marker matches",
    async (phase) => {
      const f = await fixture();
      const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
      let privateAnchor: string | undefined;
      let original: { namespace: string; marker: string } | undefined;
      const invalidateMarker = async (anchorPath: string) => {
        const image = readBackupEngine(anchorPath);
        if (
          image.engine !== "postgres" ||
          image.namespace === f.namespace ||
          !/^restore_[a-f0-9]{32}$/u.test(image.namespace)
        ) {
          throw new Error("Expected a disposable fixture clone");
        }
        const { rows } = await f.client.query<{ marker: string | null }>(
          "SELECT obj_description(oid, 'pg_namespace') AS marker FROM pg_namespace WHERE nspname=$1 AND nspowner=current_user::regrole",
          [image.namespace],
        );
        const marker = rows[0]?.marker;
        if (!marker || !/^openclaw:update-clone:[a-f0-9]{64}$/u.test(marker)) {
          throw new Error("Expected the fixture owner's marked clone");
        }
        const changed = phase === "completed" ? "NULL" : "'fixture marker'";
        await f.client.query(`COMMENT ON SCHEMA ${quote(image.namespace)} IS ${changed}`);
        return { namespace: image.namespace, marker };
      };
      let cleanup: Promise<unknown>;
      if (phase === "changed during capture") {
        const clone = backup.clonePostgresUpgrade;
        vi.spyOn(backup, "clonePostgresUpgrade").mockImplementationOnce(async (...args) => {
          const result = await clone(...args);
          privateAnchor = args[1];
          original = await invalidateMarker(privateAnchor);
          await f.write("changed before capture finished");
          return result;
        });
        cleanup = f.prepare();
      } else if (phase === "completed") {
        expect(await f.prepare()).toEqual({ prepared: 1, changed: 0 });
        {
          using db = openNodeSqliteDatabase(path.join(root, "receipts.sqlite"), { readOnly: true });
          const row = db
            .prepare("SELECT anchor_name FROM prepared_postgres_recovery WHERE source_path=?")
            .get(f.sourcePath);
          privateAnchor = path.join(root, String(row!.anchor_name));
        }
        original = await invalidateMarker(privateAnchor);
        cleanup = discardUpdatePostgresRecovery({ ...f, preserveReceipt: true });
      } else {
        const image = await backup.clonePostgresUpgrade(
          f.sourcePath,
          f.preimage,
          f.config,
          undefined,
          undefined,
          undefined,
          { releaseRoot: f.releaseRoot, runId: f.runId, kind: "startup" },
        );
        await recordPreparedPostgresRecoveryPublication({
          ...f,
          reused: false,
          databaseIdentity: image.databaseIdentity,
        });
        privateAnchor = path.join(root, `retained-${sha256FileSync(f.preimage)}.sqlite`);
        original = await invalidateMarker(privateAnchor);
        await f.write("new startup publication");
        cleanup = f.publish();
      }
      await expect(cleanup).rejects.toThrow(/does not belong to this clone/u);
      if (!privateAnchor || !original) {
        throw new Error("Fixture clone was not inspected");
      }
      const receipt = path.join(root, "receipts.sqlite");
      const table =
        phase === "replaced" ? "replaced_postgres_recovery" : "prepared_postgres_recovery";
      const name = path.basename(privateAnchor);
      const retired = () => {
        using db = openNodeSqliteDatabase(receipt, { readOnly: true });
        return db.prepare(`SELECT retired FROM ${table} WHERE anchor_name=?`).get(name)?.retired;
      };
      expect(retired()).toBe(0);
      expect(await f.value(privateAnchor)).toBe('"before-capture"');
      const source = {
        completed: '"before-capture"',
        "changed during capture": '"changed before capture finished"',
        replaced: '"new startup publication"',
      }[phase];
      expect(await f.value(f.sourcePath)).toBe(source);
      await f.client.query(
        `COMMENT ON SCHEMA ${quote(original.namespace)} IS ${f.client.escapeLiteral(original.marker)}`,
      );
      await discardUpdatePostgresRecovery({ ...f, preserveReceipt: true });
      expect(retired()).toBe(1);
      expect(
        (await f.client.query("SELECT to_regnamespace($1) AS ns", [original.namespace])).rows[0]
          ?.ns,
      ).toBeNull();
      expect(await f.value(f.sourcePath)).toBe(source);
      if (phase === "replaced") {
        expect(await f.value(f.preimage)).toBe('"new startup publication"');
      }
    },
    90_000,
  );

  it("final cutover: checks a required image's endpoint before reading its family at startup", async () => {
    const f = await fixture();
    await f.prepare();
    const family = vi
      .spyOn(backup, "readPostgresBackupFamily")
      .mockRejectedValueOnce(new Error("pause after manifest publication"));
    await expect(f.publish()).rejects.toThrow("pause after manifest publication");
    family.mockRestore();
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const receipt = path.join(root, "receipts.sqlite");
    const identity = (() => {
      using db = openNodeSqliteDatabase(receipt);
      const saved = db.prepare("SELECT database_identity FROM published_postgres_recovery").get();
      db.prepare("UPDATE published_postgres_recovery SET database_identity=?").run("0".repeat(64));
      return String(saved!.database_identity);
    })();
    const file = path.join(path.dirname(f.releaseRoot), ".restore");
    const existing = readStateUpgradeRestoreManifest(file);
    if (!existing) {
      throw new Error("Missing fixture restore manifest");
    }
    const retry = () =>
      f.scope.run(() =>
        publishStateUpgradeRestore(
          { file, stateDir: f.root, runId: f.runId, generation: f.generation, existing },
          { targets: [{ path: f.sourcePath, engine: "postgres" }], config: f.config },
        ),
      );
    const metadata = vi.spyOn(postgresStore, "readPostgresStoreMetadata");
    const before = sha256FileSync(receipt);
    await expect(retry()).rejects.toMatchObject({
      name: "PreparedPostgresRecoveryUnavailableError",
      cause: expect.any(PostgresRecoveryDatabaseMismatchError),
    });
    expect(metadata).not.toHaveBeenCalled();
    expect(sha256FileSync(receipt)).toBe(before);
    expect(await f.value(f.preimage)).toBe('"before-capture"');
    {
      using db = openNodeSqliteDatabase(receipt);
      db.prepare("UPDATE published_postgres_recovery SET database_identity=?").run(identity);
    }
    await retry();
    expect(metadata).toHaveBeenCalled();
    expect(fs.existsSync(root)).toBe(false);
    expect(await f.value(f.preimage)).toBe('"before-capture"');
  }, 90_000);

  it.each(["prepared", "startup"] as const)(
    "review-17 recovers the %s clone when the materializing worker stops after commit before returning",
    async (kind) => {
      const f = await fixture();
      const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
      const receipt = path.join(root, "receipts.sqlite");
      if (kind === "startup") {
        await f.prepare();
      }
      const clone = backupCore.clonePostgresSchema;
      let namespace: string | undefined;
      let privatePath: string | undefined;
      const cloneAndStop = vi
        .spyOn(backupCore, "clonePostgresSchema")
        .mockImplementationOnce(async (params) => {
          using db = openNodeSqliteDatabase(receipt, { readOnly: true });
          const row = db
            .prepare("SELECT * FROM creating_postgres_recovery WHERE kind = ?")
            .get(kind);
          expect(row).toMatchObject({
            run_id: f.runId,
            source_path: f.sourcePath,
            kind,
            namespace: expect.stringMatching(/^restore_[a-f0-9]{32}$/u),
            store_id: params.anchor.storeId,
            database_identity: expect.stringMatching(/^[a-f0-9]{64}$/u),
          });
          namespace = String(row!.namespace);
          privatePath = path.join(root, String(row!.anchor_name));
          expect(readBackupEngine(privatePath)).toMatchObject({
            namespace,
            storeId: params.anchor.storeId,
          });
          expect(sha256FileSync(privatePath)).toBe(row!.anchor_sha256);
          expect(
            (await f.client.query("SELECT to_regnamespace($1) AS ns", [namespace])).rows[0]?.ns,
          ).toBeNull();
          if (kind === "prepared") {
            await expect(discardUpdatePostgresRecovery({ ...f, env: f.env })).rejects.toThrow(
              /writer has not settled/u,
            );
            expect(fs.existsSync(privatePath)).toBe(true);
          }
          await clone(params);
          expect(await f.value(privatePath)).toBe('"before-capture"');
          throw new Error("worker stopped before clone reply");
        });
      const target = f.preimage + ".tmp-10001";
      const operation =
        kind === "prepared"
          ? f.prepare()
          : backup.clonePostgresUpgrade(
              f.sourcePath,
              target,
              f.config,
              undefined,
              undefined,
              undefined,
              { releaseRoot: f.releaseRoot, runId: f.runId, kind },
            );
      await expect(operation).rejects.toThrow("worker stopped before clone reply");
      expect(cloneAndStop).toHaveBeenCalledOnce();
      expect(fs.existsSync(target)).toBe(false);
      expect(fs.existsSync(privatePath!)).toBe(true);
      const options = {
        releaseRoot: f.releaseRoot,
        runId: f.runId,
        env: f.env,
        preserveReceipt: true,
      };
      const identity = (() => {
        using db = openNodeSqliteDatabase(receipt);
        const savedIdentity = db
          .prepare("SELECT database_identity FROM creating_postgres_recovery")
          .get()!.database_identity;
        db.prepare("UPDATE creating_postgres_recovery SET database_identity = ?").run(
          "0".repeat(64),
        );
        return String(savedIdentity);
      })();
      await expect(discardUpdatePostgresRecovery(options)).rejects.toThrow(/different database/u);
      expect(await f.value(privatePath!)).toBe('"before-capture"');
      {
        using db = openNodeSqliteDatabase(receipt);
        db.prepare("UPDATE creating_postgres_recovery SET database_identity = ?").run(identity);
      }
      await discardUpdatePostgresRecovery(options);
      expect(
        (await f.client.query("SELECT to_regnamespace($1) AS ns", [namespace])).rows[0]?.ns,
      ).toBeNull();
      expect(await f.value(f.sourcePath)).toBe('"before-capture"');
      using db = openNodeSqliteDatabase(receipt, { readOnly: true });
      expect(db.prepare("SELECT retired FROM creating_postgres_recovery").all()).toEqual([
        { retired: 1 },
      ]);
    },
    90_000,
  );

  it("review-17 reconciles a real committed clone when its COMMIT result is lost", async () => {
    const f = await fixture();
    const clone = backupCore.clonePostgresSchema;
    let committed = false;
    vi.spyOn(backupCore, "clonePostgresSchema").mockImplementationOnce((params) => {
      const client = new Proxy(params.client, {
        get(target, key) {
          if (key === "query") {
            return (...args: unknown[]) => {
              const result = Reflect.apply(target.query.bind(target), target, args);
              if (args[0] !== "COMMIT") {
                return result;
              }
              return Promise.resolve(result).then(() => {
                committed = true;
                throw new Error("Lost confirmed COMMIT result");
              });
            };
          }
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return clone({ ...params, client });
    });
    const target = f.preimage + ".tmp-10001";
    await expect(
      backup.clonePostgresUpgrade(f.sourcePath, target, f.config, undefined, undefined, undefined, {
        releaseRoot: f.releaseRoot,
        runId: f.runId,
        kind: "startup",
      }),
    ).rejects.toThrow("Lost confirmed COMMIT result");
    expect(committed).toBe(true);
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const { namespace, privateAnchor } = (() => {
      using db = openNodeSqliteDatabase(path.join(root, "receipts.sqlite"), { readOnly: true });
      const row = db
        .prepare("SELECT namespace, anchor_name, stage FROM creating_postgres_recovery")
        .get();
      expect(row?.stage).toBe("creating");
      return {
        namespace: String(row!.namespace),
        privateAnchor: path.join(root, String(row!.anchor_name)),
      };
    })();
    expect(fs.existsSync(target)).toBe(false);
    expect(await f.value(privateAnchor)).toBe('"before-capture"');
    await discardPreparedPostgresRecovery(f);
    expect(
      (await f.client.query("SELECT to_regnamespace($1) AS ns", [namespace])).rows[0]?.ns,
    ).toBeNull();
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
    expect(fs.existsSync(root)).toBe(false);
  }, 90_000);

  it("review-18 retains a creating receipt when a committed clone becomes unreachable", async () => {
    const f = await fixture();
    const clone = backupCore.clonePostgresSchema;
    vi.spyOn(backupCore, "clonePostgresSchema").mockImplementationOnce(async (params) => {
      await clone(params);
      throw new Error("lost clone completion");
    });
    await expect(
      backup.clonePostgresUpgrade(
        f.sourcePath,
        f.preimage + ".tmp-lost",
        f.config,
        undefined,
        undefined,
        undefined,
        { releaseRoot: f.releaseRoot, runId: f.runId, kind: "startup" },
      ),
    ).rejects.toThrow("lost clone completion");
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const receipt = path.join(root, "receipts.sqlite");
    const row = (() => {
      using db = openNodeSqliteDatabase(receipt, { readOnly: true });
      return db
        .prepare("SELECT namespace, anchor_name, stage, retired FROM creating_postgres_recovery")
        .get()!;
    })();
    expect(row.stage).toBe("creating");
    const anchor = path.join(root, String(row.anchor_name));
    const digest = sha256FileSync(anchor);
    const moved = String(row.namespace) + "_moved";
    await f.client.query(`ALTER SCHEMA ${quote(String(row.namespace))} RENAME TO ${quote(moved)}`);
    await expect(discardPreparedPostgresRecovery(f)).rejects.toThrow(/absent|unknown|uncertain/iu);
    expect(sha256FileSync(anchor)).toBe(digest);
    using db = openNodeSqliteDatabase(receipt, { readOnly: true });
    expect(db.prepare("SELECT retired FROM creating_postgres_recovery").get()).toEqual({
      retired: 0,
    });
    expect(
      (
        await f.client.query(
          `SELECT value_json FROM ${quote(moved)}.config_machine_state WHERE state_key = 'proof.ack'`,
        )
      ).rows[0]?.value_json,
    ).toBe('"before-capture"');
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
  }, 90_000);

  it("review-19 rolls back retirement when custody is lost while DROP completes", async () => {
    const f = await fixture();
    const anchor = path.join(f.root, "lost-custody-retirement.sqlite");
    const copied = await backup.clonePostgresUpgrade(f.sourcePath, anchor, f.config);
    const descriptor = Object.getOwnPropertyDescriptor(Client.prototype, "query");
    if (typeof descriptor?.value !== "function") {
      throw new Error("PostgreSQL client query implementation is unavailable");
    }
    const original = descriptor.value;
    let dropped = false;
    const error = new Error("owner lost while DROP waited");
    vi.spyOn(Client.prototype, "query").mockImplementation(function (
      this: Client,
      ...args: unknown[]
    ): unknown {
      const result = Reflect.apply(original, this, args);
      if (args[0] === `DROP SCHEMA ${quote(copied.namespace)} CASCADE`) {
        return Promise.resolve(result).then((value) => {
          dropped = true;
          return value;
        });
      }
      return result;
    });
    await expect(
      retirePostgresUpgradeInWorker({
        anchorPath: anchor,
        config: f.config,
        activeAnchors: [f.sourcePath],
        databaseIdentity: copied.databaseIdentity,
        assertCurrent() {
          if (dropped) {
            throw error;
          }
        },
      }),
    ).rejects.toThrow(error);
    expect(dropped).toBe(true);
    expect(await f.value(anchor)).toBe('"before-capture"');
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
  }, 90_000);

  it("review-18 makes PostgreSQL retirement durable before acknowledging it", async () => {
    const f = await fixture();
    const anchor = path.join(f.root, "durable-retirement.sqlite");
    const copied = await backup.clonePostgresUpgrade(f.sourcePath, anchor, f.config);
    const retirementConnection = new URL(f.config.database.postgres.connection);
    retirementConnection.searchParams.set("options", "-c synchronous_commit=off");
    const config = {
      database: {
        ...f.config.database,
        postgres: { connection: retirementConnection.toString() },
      },
    };
    const queryDescriptor = Object.getOwnPropertyDescriptor(Client.prototype, "query");
    if (typeof queryDescriptor?.value !== "function") {
      throw new Error("PostgreSQL client query implementation is unavailable");
    }
    const original = queryDescriptor.value;
    const statements: string[] = [];
    let setting: string | undefined;
    vi.spyOn(Client.prototype, "query").mockImplementation(function (
      this: Client,
      ...args: unknown[]
    ): unknown {
      const sql = args[0];
      if (typeof sql === "string") {
        statements.push(sql);
      }
      if (sql === `DROP SCHEMA ${quote(copied.namespace)} CASCADE`) {
        return Promise.resolve(Reflect.apply(original, this, ["SHOW synchronous_commit"])).then(
          (result) => {
            if (
              !isRecord(result) ||
              !Array.isArray(result.rows) ||
              !isRecord(result.rows[0]) ||
              typeof result.rows[0].synchronous_commit !== "string"
            ) {
              throw new Error("Expected PostgreSQL synchronous_commit probe result");
            }
            setting = result.rows[0].synchronous_commit;
            return Reflect.apply(original, this, args);
          },
        );
      }
      return Reflect.apply(original, this, args);
    });
    await retirePostgresUpgradeInWorker({
      anchorPath: anchor,
      config,
      activeAnchors: [f.sourcePath],
      databaseIdentity: copied.databaseIdentity,
      assertCurrent() {},
    });
    expect(setting).toBe("on");
    const drop = statements.indexOf(`DROP SCHEMA ${quote(copied.namespace)} CASCADE`);
    expect(drop).toBeGreaterThan(statements.indexOf("BEGIN"));
    expect(statements.indexOf("BEGIN")).toBeGreaterThanOrEqual(0);
    expect(statements.indexOf("COMMIT", drop)).toBeGreaterThan(drop);
    expect(
      (await f.client.query("SELECT to_regnamespace($1) AS ns", [copied.namespace])).rows[0]?.ns,
    ).toBeNull();
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
  }, 90_000);

  it("review-18 retains a capture when the worker verifies a different database identity", async () => {
    const f = await fixture();
    await f.prepare();
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const receipt = path.join(root, "receipts.sqlite");
    const row = (() => {
      using db = openNodeSqliteDatabase(receipt);
      db.prepare("UPDATE prepared_postgres_recovery SET database_identity = ?").run("0".repeat(64));
      return db.prepare("SELECT anchor_name FROM prepared_postgres_recovery").get()!;
    })();
    const anchor = path.join(root, String(row.anchor_name));
    const bytes = sha256FileSync(receipt);
    await expect(discardPreparedPostgresRecovery(f)).rejects.toBeInstanceOf(
      PreparedPostgresRecoveryRetainedError,
    );
    expect(sha256FileSync(receipt)).toBe(bytes);
    expect(await f.value(anchor)).toBe('"before-capture"');
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
  }, 90_000);

  it("final cutover: candidate-projected config leaves the stopped recovery copy available", async () => {
    const f = await fixture();
    const configPath = f.env.OPENCLAW_CONFIG_PATH;
    const authored = JSON.parse(fs.readFileSync(configPath, "utf8"));
    authored.agents = { defaults: { heartbeat: { every: "4h" } } };
    const original = JSON.stringify(authored);
    fs.writeFileSync(configPath, original);
    const snapshot = await createConfigIO({
      env: f.env,
      observe: false,
      pluginValidation: "core-only",
    }).readConfigFileSnapshot();
    expect(snapshot.valid).toBe(false);
    expect(snapshot.readError).toBeUndefined();
    const inventory = vi.spyOn(upgradeInventory, "preflightStateUpgrade").mockResolvedValue({
      targets: [
        { path: f.sourcePath, kind: "state", version: 41, minReader: 41, engine: "postgres" },
      ],
      metadataRows: [],
      registeredAgents: [],
    });
    const candidate = await withEnvAsync(
      {
        OPENCLAW_HOME: f.env.OPENCLAW_HOME,
        OPENCLAW_STATE_DIR: f.env.OPENCLAW_STATE_DIR,
        OPENCLAW_CONFIG_PATH: configPath,
        CUTOVER_TEST_DSN: f.env.CUTOVER_TEST_DSN,
      },
      checkRelease,
    );
    expect(candidate).toMatchObject({ ok: true, postgresRecoverySources: [f.sourcePath] });
    expect(inventory).toHaveBeenCalledOnce();
    const clone = vi.spyOn(backup, "clonePostgresUpgrade");
    expect(await f.prepare()).toEqual({ prepared: 0, changed: 0 });
    expect(clone).not.toHaveBeenCalled();
    await f.publish();
    expect(clone).toHaveBeenCalledTimes(1);
    expect(await f.value(f.preimage)).toBe('"before-capture"');
    expect(fs.readFileSync(configPath, "utf8")).toBe(original);
  }, 90_000);

  it("review-18 records known no-capture accounting when configured families become mixed", async () => {
    const f = await fixture();
    const configPath = path.join(f.root, "openclaw.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    config.database.families = { workboard: { engine: "sqlite" } };
    fs.writeFileSync(configPath, JSON.stringify(config));
    const clone = vi.spyOn(backup, "clonePostgresUpgrade");
    expect(await f.prepare()).toEqual({ prepared: 0, changed: 0 });
    expect(clone).not.toHaveBeenCalled();
    const receipt = path.join(path.dirname(f.releaseRoot), ".postgres-recovery", "receipts.sqlite");
    expect(fs.existsSync(receipt)).toBe(true);
    using db = openNodeSqliteDatabase(receipt, { readOnly: true });
    expect(db.prepare("SELECT run_id FROM recovery_run").get()).toEqual({ run_id: f.runId });
    expect(db.prepare("SELECT * FROM creating_postgres_recovery").all()).toEqual([]);
    await expect(
      discardUpdatePostgresRecovery({ ...f, preserveReceipt: true }),
    ).resolves.toBeUndefined();
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
  }, 90_000);

  it("review-18 retains an ambiguous absent clone intent even on the recorded database", async () => {
    const f = await fixture();
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    vi.spyOn(backupCore, "clonePostgresSchema").mockRejectedValueOnce(
      new Error("stopped before CREATE"),
    );
    await expect(f.prepare()).rejects.toThrow("stopped before CREATE");
    {
      using db = openNodeSqliteDatabase(path.join(root, "receipts.sqlite"), { readOnly: true });
      const row = db.prepare("SELECT namespace, retired FROM creating_postgres_recovery").get();
      expect(row?.retired).toBe(0);
      expect(
        (await f.client.query("SELECT to_regnamespace($1) AS ns", [row!.namespace])).rows[0]?.ns,
      ).toBeNull();
    }
    await expect(discardPreparedPostgresRecovery({ ...f, preserveReceipt: true })).rejects.toThrow(
      /absent.*confirmed retirement/u,
    );
    using db = openNodeSqliteDatabase(path.join(root, "receipts.sqlite"), { readOnly: true });
    expect(db.prepare("SELECT retired FROM creating_postgres_recovery").get()).toEqual({
      retired: 0,
    });
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
  }, 90_000);

  it("review-17 never drops a colliding same-store namespace after CREATE fails", async () => {
    const f = await fixture();
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const clone = backupCore.clonePostgresSchema;
    let collision: string | undefined;
    vi.spyOn(backupCore, "clonePostgresSchema").mockImplementationOnce(async (params) => {
      using db = openNodeSqliteDatabase(path.join(root, "receipts.sqlite"), { readOnly: true });
      collision = String(
        db.prepare("SELECT namespace FROM creating_postgres_recovery").get()!.namespace,
      );
      await f.client.query(`CREATE SCHEMA ${quote(collision)};
        CREATE TABLE ${quote(collision)}.openclaw_schema_meta AS SELECT * FROM ${quote(f.namespace)}.openclaw_schema_meta;
        CREATE TABLE ${quote(collision)}.witness AS SELECT 'keep'::text AS value`);
      return clone(params);
    });
    await expect(f.prepare()).rejects.toThrow(/already exists/u);
    const witness = () => f.client.query(`SELECT value FROM ${quote(collision!)}.witness`);
    expect((await witness()).rows).toEqual([{ value: "keep" }]);
    await expect(discardUpdatePostgresRecovery({ ...f, env: f.env })).rejects.toThrow(
      /does not belong/u,
    );
    expect((await witness()).rows).toEqual([{ value: "keep" }]);
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
    expect(fs.existsSync(root)).toBe(true);
  }, 90_000);

  it("review-17 refuses a startup clone before CREATE if the durable intent cannot be written", async () => {
    const f = await fixture();
    await f.prepare();
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const receipt = path.join(root, "receipts.sqlite");
    {
      using db = openNodeSqliteDatabase(receipt);
      db.exec(`CREATE TRIGGER refuse_intent BEFORE INSERT ON creating_postgres_recovery
        BEGIN SELECT RAISE(ABORT, 'intent unavailable'); END`);
    }
    const namespaces = async () =>
      (
        await f.client.query(
          "SELECT nspname FROM pg_namespace WHERE nspowner = current_user::regrole ORDER BY nspname",
        )
      ).rows;
    const before = await namespaces();
    const files = fs.readdirSync(root).toSorted();
    const clone = vi.spyOn(backupCore, "clonePostgresSchema");
    const target = f.preimage + ".tmp-10001";
    await expect(
      backup.clonePostgresUpgrade(f.sourcePath, target, f.config, undefined, undefined, undefined, {
        releaseRoot: f.releaseRoot,
        runId: f.runId,
        kind: "startup",
      }),
    ).rejects.toThrow("intent unavailable");
    expect(clone).not.toHaveBeenCalled();
    expect(await namespaces()).toEqual(before);
    expect(fs.readdirSync(root).toSorted()).toEqual(files);
    expect(fs.existsSync(target)).toBe(false);
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
  }, 90_000);

  it("review-13 records a committed clone anchor before reporting post-commit cancellation", async () => {
    const f = await fixture();
    const target = path.join(f.root, "committed-clone.sqlite");
    let cancelled = false;
    let completedNamespace: string | undefined;
    const clone = backupCore.clonePostgresSchema;
    vi.spyOn(backupCore, "clonePostgresSchema").mockImplementationOnce(async (...args) => {
      const result = await clone(...args);
      completedNamespace = result.namespace;
      cancelled = true;
      return result;
    });
    const copied = await clonePostgresUpgradeInWorker({
      sourcePath: f.sourcePath,
      anchorPath: target,
      config: f.config,
      assertCurrent() {
        if (cancelled) {
          throw new Error("cancelled after clone commit");
        }
      },
    });
    expect(cancelled).toBe(true);
    expect(completedNamespace).toBe(copied.namespace);
    expect(readBackupEngine(target)).toMatchObject({
      engine: "postgres",
      namespace: copied.namespace,
    });
    expect(await f.value(target)).toBe('"before-capture"');
    await backup.retirePostgresUpgrade(target, f.config, [f.sourcePath], copied.databaseIdentity);
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
  });

  it("review-13 refuses retirement after cancellation on the admitted connection", async () => {
    const f = await fixture();
    const target = path.join(f.root, "retirement-image.sqlite");
    const clone = await backup.clonePostgresUpgrade(f.sourcePath, target, f.config);
    let checks = 0;
    await expect(
      retirePostgresUpgradeInWorker({
        anchorPath: target,
        config: f.config,
        activeAnchors: [f.sourcePath],
        databaseIdentity: clone.databaseIdentity,
        assertCurrent() {
          if (++checks === 2) {
            throw new Error("retirement cancelled before DROP");
          }
        },
      }),
    ).rejects.toThrow("retirement cancelled before DROP");
    expect(checks).toBe(2);
    expect(await f.value(target)).toBe('"before-capture"');
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
    await backup.retirePostgresUpgrade(target, f.config, [f.sourcePath], clone.databaseIdentity);
  });

  it.each([
    "agent claims released",
    "agent claims NULL",
    "agent claims unregistered",
    "agent claims tampered binding",
    "agent claims pid reuse",
    "agent claims partial",
    "agent claims replaced",
    "agent claims changed peer",
    "agent claims custody loss",
    "released",
    "replacement",
    "other lease",
    "payload",
    "missing lock",
    "moving lock",
    "malformed row",
    "tampered image",
    "lost custody",
    "still live",
    "unknown",
    "malformed proof",
    "renewed before clone",
    "renewed after clone",
    "post-copy app write",
    "post-copy agent drift",
    "post-copy image tamper",
    "post-copy lost run",
    "post-copy lost write",
    "post-copy lost commit",
    "post-copy final drift",
    "renewal with changed payload",
    "renewal with changed creation",
    "renewal with changed owner",
    "renewal with other lease write",
    "renewal with app write",
    "renewal with different ttl",
    "renewal with mismatched update time",
    "renewal with backward time",
    "renewal with missing lock",
    "renewal with moving lock",
  ] as const)(
    "reuses the exact prepared image only after the authenticated outgoing Gateway releases its lease: %s",
    async (scenario) => {
      const custody = new AbortController();
      const agents =
        scenario.startsWith("agent claims") ||
        scenario === "renewed after clone" ||
        scenario === "post-copy agent drift";
      const losesCustody = scenario === "lost custody" || scenario === "agent claims custody loss";
      const f = await fixture(42, losesCustody ? custody.signal : undefined);
      const table = quote(f.namespace) + ".state_leases";
      const oid = async (ns: string) =>
        (await f.client.query("SELECT oid FROM pg_namespace WHERE nspname=$1", [ns])).rows[0]?.oid;
      const leases = async (ns: string) =>
        (
          await f.client.query(
            "SELECT scope,lease_key,owner FROM " +
              quote(ns) +
              ".state_leases ORDER BY scope,lease_key",
          )
        ).rows;
      await f.client.query(
        "INSERT INTO " +
          table +
          " (scope,lease_key,owner,created_at,updated_at) VALUES ('other','key','retained',1,1)",
      );
      const child = fork(
        new URL("./postgres-recovery-owner.process.test-support.ts", import.meta.url),
        scenario.startsWith("agent claims")
          ? ["open-agents", "second-writer"]
          : agents
            ? ["open-agents"]
            : [],
        {
          env: f.env,
          execArgv: ["--import", "./scripts/tsx.mjs"],
          stdio: ["ignore", "ignore", "inherit", "ipc"],
        },
      );
      const exit = once(child, "exit");
      try {
        await Promise.race([
          once(child, "message"),
          exit.then(([code]) => {
            throw new Error("Gateway owner exited before capture: " + code);
          }),
        ]);
        const owner = await gatewayLock.readActiveGatewayLockIdentity({
          env: f.env,
          requireInspection: true,
        });
        expect(owner?.pid).toBe(child.pid);
        expect(owner?.ownerId).toBeTruthy();
        expect(await leases(f.namespace)).toContainEqual({
          scope: "gateway-owner",
          lease_key: "global",
          owner: owner!.ownerId,
        });
        if (scenario === "missing lock" || scenario === "renewal with missing lock") {
          vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity").mockResolvedValue(undefined);
        }
        if (scenario === "moving lock" || scenario === "renewal with moving lock") {
          const first = { ...owner!, role: "gateway" as const };
          vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity")
            .mockResolvedValueOnce(first)
            .mockResolvedValue({ ...first, ownerId: randomUUID() });
        }
        if (scenario === "malformed row") {
          await f.client.query(
            "UPDATE " + table + " SET payload_json='{}' WHERE scope='gateway-owner'",
          );
        }
        const agentTable = quote(f.namespace) + ".agent_database_leases";
        if (agents) {
          const { rows } = await f.client.query(
            "SELECT agent_id,lease_id,provenance,opened_at FROM " +
              agentTable +
              " ORDER BY agent_id,lease_id",
          );
          expect(rows.map((row) => row.agent_id)).toEqual(
            scenario.startsWith("agent claims") ? ["main", "main", "second"] : ["main", "second"],
          );
          expect(new Set(rows.map((row) => row.lease_id)).size).toBe(rows.length);
          for (const row of rows) {
            expect(row.provenance).toMatch(/^process-v1:/);
            expect(Number(row.opened_at)).toBeGreaterThan(0);
          }
          await f.client.query(
            "INSERT INTO " +
              agentTable +
              " (lease_id,agent_id,path,owner_pid,owner_start_time,opened_at) VALUES ('peer','peer','peer',1,1,1)",
          );
          if (scenario === "agent claims NULL") {
            await f.client.query(
              "UPDATE " + agentTable + " SET provenance=NULL WHERE lease_id=$1",
              [rows[1].lease_id],
            );
          }
          if (scenario === "agent claims pid reuse") {
            await f.client.query(
              "UPDATE " +
                agentTable +
                " SET owner_start_time=owner_start_time+1 WHERE agent_id='main'",
            );
          }
          if (scenario === "agent claims unregistered") {
            await f.client.query(
              "DELETE FROM " + quote(f.namespace) + ".agent_databases WHERE agent_id='main'",
            );
          }
        }
        await f.write("last-acknowledged");
        let checkedBoundary = false;
        if (scenario.startsWith("post-copy ")) {
          const clone = backup.clonePostgresUpgrade;
          vi.spyOn(backup, "clonePostgresUpgrade").mockImplementationOnce(async (...args) => {
            const img = await clone(...args);
            const changed = await f.client.query(
              "UPDATE " +
                table +
                " SET heartbeat_at=heartbeat_at+1,updated_at=updated_at+1,expires_at=expires_at+1 WHERE scope='gateway-owner' AND lease_key='global' AND owner=$1",
              [owner!.ownerId],
            );
            expect(changed.rowCount).toBe(1);
            if (scenario === "post-copy app write") {
              await f.write("later-acknowledged");
              checkedBoundary = true;
            }
            if (scenario === "post-copy agent drift") {
              expect(
                (
                  await f.client.query(
                    "UPDATE " + agentTable + " SET provenance=NULL WHERE agent_id='main'",
                  )
                ).rowCount,
              ).toBe(1);
              checkedBoundary = true;
            }
            return img;
          });
          const refresh = backup.refreshPostgresUpdateRecovery;
          vi.spyOn(backup, "refreshPostgresUpdateRecovery").mockImplementationOnce(
            async (...args) => {
              if (scenario === "post-copy app write" || scenario === "post-copy agent drift") {
                throw new Error("Unexpected online rewrite of changed data");
              }
              const image = readBackupEngine(args[1]);
              if (image.engine !== "postgres") {
                throw new Error("Missing private clone");
              }
              const tuples = async (ns: string) =>
                (
                  await f.client.query(
                    "SELECT row_to_json(t)::text AS tuple FROM " +
                      quote(ns) +
                      ".state_leases t ORDER BY scope,lease_key",
                  )
                ).rows;
              const old = await tuples(image.namespace),
                live = await tuples(f.namespace);
              if (scenario === "post-copy image tamper") {
                await f.client.query(
                  "UPDATE " +
                    quote(image.namespace) +
                    ".config_machine_state SET value_json='false' WHERE state_key='proof.ack'",
                );
              }
              if (scenario === "post-copy lost run") {
                const rec = args[6];
                if (!rec?.onlineRenewal) {
                  throw new Error("Missing online control");
                }
                args[6] = { ...rec, onlineRenewal: { ...rec.onlineRenewal, runId: randomUUID() } };
              }
              const abort = new AbortController();
              args[5] = args[5] ? AbortSignal.any([args[5], abort.signal]) : abort.signal;
              const descriptor = Object.getOwnPropertyDescriptor(Client.prototype, "query");
              if (typeof descriptor?.value !== "function") {
                throw new Error("PostgreSQL client query implementation is unavailable");
              }
              const query = descriptor.value;
              let wrote = false;
              const hook = vi.spyOn(Client.prototype, "query").mockImplementation(function (
                this: Client,
                ...params: unknown[]
              ): unknown {
                const result = Reflect.apply(query, this, params);
                const sql = params[0];
                if (typeof sql === "string") {
                  if (sql.startsWith("UPDATE " + quote(image.namespace) + ".")) {
                    wrote = true;
                  }
                  if (
                    (scenario === "post-copy lost write" &&
                      sql.startsWith(
                        "SELECT row_to_json(t)::text AS tuple FROM " + quote(f.namespace) + ".",
                      )) ||
                    (scenario === "post-copy lost commit" &&
                      wrote &&
                      sql.includes("inet_server_addr()"))
                  ) {
                    return Promise.resolve(result).then((v) => {
                      abort.abort(new Error("Lost online image custody"));
                      return v;
                    });
                  }
                }
                return result;
              });
              let result: string | false = false;
              try {
                result = await refresh(...args);
              } catch (error) {
                if (
                  !abort.signal.aborted &&
                  scenario !== "post-copy lost run" &&
                  scenario !== "post-copy image tamper"
                ) {
                  throw error;
                }
              } finally {
                hook.mockRestore();
              }
              if (scenario === "post-copy final drift") {
                expect(result).not.toBe(false);
                await f.write("later-acknowledged");
              } else {
                expect(result).toBe(false);
                expect(await tuples(image.namespace)).toEqual(old);
                expect(wrote).toBe(scenario === "post-copy lost commit");
                expect(abort.signal.aborted).toBe(
                  scenario === "post-copy lost commit" || scenario === "post-copy lost write",
                );
              }
              expect(await tuples(f.namespace)).toEqual(live);
              checkedBoundary = true;
              return result;
            },
          );
        }
        let verifiedOnlineRow = false;
        if (scenario === "renewed after clone") {
          const refresh = backup.refreshPostgresUpdateRecovery;
          vi.spyOn(backup, "refreshPostgresUpdateRecovery").mockImplementationOnce(
            async (...args) => {
              const image = readBackupEngine(args[1]);
              if (image.engine !== "postgres") {
                throw new Error("Missing private PostgreSQL clone");
              }
              const row = async (ns: string) =>
                (
                  await f.client.query(
                    "SELECT row_to_json(t)::text AS tuple FROM " +
                      quote(ns) +
                      ".state_leases t WHERE scope='gateway-owner' AND lease_key='global'",
                  )
                ).rows[0].tuple;
              const current = await row(f.namespace);
              expect(await row(image.namespace)).not.toBe(current);
              const result = await refresh(...args);
              expect(result).not.toBe(false);
              expect(await row(image.namespace)).toBe(current);
              expect(await row(f.namespace)).toBe(current);
              verifiedOnlineRow = true;
              return result;
            },
          );
        }
        if (scenario === "renewed before clone" || scenario === "renewed after clone") {
          const heartbeat = async () =>
            Number(
              (
                await f.client.query(
                  "SELECT heartbeat_at FROM " +
                    table +
                    " WHERE scope='gateway-owner' AND lease_key='global' AND owner=$1",
                  [owner!.ownerId],
                )
              ).rows[0]?.heartbeat_at,
            );
          const clone = backup.clonePostgresUpgrade;
          vi.spyOn(backup, "clonePostgresUpgrade").mockImplementationOnce(async (...args) => {
            const before = await heartbeat();
            expect(Number.isSafeInteger(before)).toBe(true);
            const waitForRenewal = () =>
              vi.waitFor(
                async () => {
                  expect(await heartbeat()).toBeGreaterThan(before);
                },
                { timeout: 30_000, interval: 150 },
              );
            if (scenario === "renewed before clone") {
              await waitForRenewal();
              return clone(...args);
            }
            const image = await clone(...args);
            await waitForRenewal();
            return image;
          });
        }
        if (scenario.startsWith("renewal with ")) {
          const clone = backup.clonePostgresUpgrade;
          vi.spyOn(backup, "clonePostgresUpgrade").mockImplementationOnce(async (...args) => {
            const advance = scenario === "renewal with backward time" ? -1 : 1;
            const expiryAdvance = advance + Number(scenario === "renewal with different ttl");
            const updatedAdvance =
              advance - Number(scenario === "renewal with mismatched update time");
            const extra =
              scenario === "renewal with changed payload"
                ? ", payload_json = payload_json || ' '"
                : scenario === "renewal with changed creation"
                  ? ", created_at = created_at - 1"
                  : scenario === "renewal with changed owner"
                    ? ", owner = 'replacement'"
                    : "";
            const updated = await f.client.query(
              "UPDATE " +
                table +
                " SET heartbeat_at = heartbeat_at + $2, expires_at = expires_at + $3, updated_at = heartbeat_at + $4" +
                extra +
                " WHERE scope='gateway-owner' AND lease_key='global' AND owner=$1",
              [owner!.ownerId, advance, expiryAdvance, updatedAdvance],
            );
            expect(updated.rowCount).toBe(1);
            if (scenario === "renewal with other lease write") {
              await f.client.query("UPDATE " + table + " SET updated_at=2 WHERE scope='other'");
            } else if (scenario === "renewal with app write") {
              await f.write("concurrent-ack");
            }
            return clone(...args);
          });
        }
        const prepareResult = await f.prepare();
        if (scenario === "renewed after clone") {
          expect(verifiedOnlineRow).toBe(true);
        }
        if (scenario.startsWith("post-copy ")) {
          expect(checkedBoundary).toBe(true);
          if (scenario === "post-copy app write" || scenario === "post-copy agent drift") {
            expect(backup.refreshPostgresUpdateRecovery).not.toHaveBeenCalled();
          }
        }
        if (scenario.startsWith("renewal with ") || scenario.startsWith("post-copy ")) {
          expect(prepareResult).toEqual({ prepared: 0, changed: 1 });
          using db = openNodeSqliteDatabase(
            path.join(path.dirname(f.releaseRoot), ".postgres-recovery", "receipts.sqlite"),
            { readOnly: true },
          );
          expect(
            db.prepare("SELECT run_id FROM prepared_postgres_recovery WHERE run_id=?").all(f.runId),
          ).toEqual([]);
          expect(await f.value(f.sourcePath)).toBe(
            scenario === "renewal with app write"
              ? '"concurrent-ack"'
              : scenario === "post-copy app write" || scenario === "post-copy final drift"
                ? '"later-acknowledged"'
                : '"last-acknowledged"',
          );
          child.send("stop");
          expect((await exit)[0]).toBe(0);
          return;
        }
        expect(prepareResult).toEqual({ prepared: 1, changed: 0 });
        const dir = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
        const image = (() => {
          using db = openNodeSqliteDatabase(path.join(dir, "receipts.sqlite"), { readOnly: true });
          return db
            .prepare(
              "SELECT anchor_name,anchor_sha256 FROM prepared_postgres_recovery WHERE run_id=? AND source_path=?",
            )
            .get(f.runId, f.sourcePath)!;
        })();
        const anchor = readBackupEngine(path.join(dir, String(image.anchor_name)));
        if (anchor.engine !== "postgres") {
          throw new Error("Expected PostgreSQL anchor");
        }
        const capturedOid = await oid(anchor.namespace);
        const capturedAgents = quote(anchor.namespace) + ".agent_database_leases";
        if (agents) {
          using db = openNodeSqliteDatabase(path.join(dir, "receipts.sqlite"), { readOnly: true });
          const receipt = db
            .prepare("SELECT owner_release FROM prepared_postgres_recovery WHERE run_id=?")
            .get(f.runId);
          const proof = JSON.parse(String(receipt?.owner_release));
          if (
            ["agent claims NULL", "agent claims pid reuse", "agent claims unregistered"].includes(
              scenario,
            )
          ) {
            expect(proof.agentRelease).toBeUndefined();
          } else {
            const { rows } = await f.client.query<{ lease_id: string; path: string; raw: string }>(
              "SELECT lease_id,path,row_to_json(t)::text AS raw FROM " +
                capturedAgents +
                " t WHERE owner_pid=$1 ORDER BY lease_id",
              [child.pid],
            );
            const expected = rows.map((row) => {
              const agent = readBackupEngine(row.path);
              if (agent.engine !== "postgres") {
                throw new Error("Expected PostgreSQL agent anchor");
              }
              const stat = fs.lstatSync(row.path, { bigint: true });
              return {
                leaseId: row.lease_id,
                digest: createHash("sha256").update(row.raw).digest("hex"),
                fileIdentity: `${stat.dev}:${stat.ino}`,
                storeId: agent.storeId,
                namespace: agent.namespace,
              };
            });
            expect(expected).toHaveLength(scenario.startsWith("agent claims") ? 3 : 2);
            expect(proof.agentRelease?.claims).toHaveLength(expected.length);
            expect(proof.agentRelease.claims).toEqual(expect.arrayContaining(expected));
          }
        }
        if (scenario === "agent claims tampered binding") {
          using db = openNodeSqliteDatabase(path.join(dir, "receipts.sqlite"));
          const row = db
            .prepare("SELECT owner_release FROM prepared_postgres_recovery WHERE run_id=?")
            .get(f.runId);
          const proof = JSON.parse(String(row?.owner_release));
          proof.agentRelease.claims[0].storeId = randomUUID();
          expect(
            db
              .prepare("UPDATE prepared_postgres_recovery SET owner_release=? WHERE run_id=?")
              .run(JSON.stringify(proof), f.runId).changes,
          ).toBe(1);
        }

        if (scenario === "still live") {
          const released = once(child, "message");
          child.send("release-and-hold");
          expect((await released)[0]).toBe("released");
        } else {
          child.send("stop");
          expect((await exit)[0]).toBe(0);
        }
        if (scenario === "unknown") {
          vi.spyOn(leaseProcess, "readStateLeaseProcessOwnerStatus").mockReturnValue("unknown");
        }
        if (scenario === "malformed proof") {
          using db = openNodeSqliteDatabase(path.join(dir, "receipts.sqlite"));
          db.prepare("UPDATE prepared_postgres_recovery SET owner_release='{}' WHERE run_id=?").run(
            f.runId,
          );
        }
        const unrelated = [{ scope: "other", lease_key: "key", owner: "retained" }];
        expect(await leases(f.namespace)).toEqual(unrelated);
        if (scenario === "replacement") {
          await f.client.query(
            "INSERT INTO " +
              table +
              " (scope,lease_key,owner,created_at,updated_at) VALUES ('gateway-owner','global','replacement',2,2)",
          );
        }
        if (scenario === "other lease") {
          await f.client.query("UPDATE " + table + " SET owner='changed' WHERE scope='other'");
        }
        if (scenario === "payload") {
          await f.write("later-acknowledged");
        }
        if (scenario === "tampered image") {
          await f.client.query(
            "UPDATE " +
              quote(anchor.namespace) +
              ".config_machine_state SET value_json='false' WHERE state_key='proof.ack'",
          );
        }
        if (scenario === "agent claims partial" || scenario === "agent claims replaced") {
          await f.client.query(
            "INSERT INTO " +
              agentTable +
              " SELECT * FROM " +
              capturedAgents +
              " WHERE agent_id='main' ORDER BY lease_id LIMIT 1",
          );
          if (scenario === "agent claims replaced") {
            await f.client.query(
              "UPDATE " + agentTable + " SET opened_at=opened_at+1 WHERE agent_id='main'",
            );
          }
        }
        if (scenario === "agent claims changed peer") {
          await f.client.query(
            "UPDATE " + agentTable + " SET opened_at=opened_at+1 WHERE lease_id='peer'",
          );
        }
        const liveLeases = await leases(f.namespace);
        if (losesCustody) {
          const descriptor = Object.getOwnPropertyDescriptor(Client.prototype, "query");
          if (typeof descriptor?.value !== "function") {
            throw new Error("PostgreSQL client query implementation is unavailable");
          }
          const original = descriptor.value;
          let deleted = false;
          const beforeImage = await backup.fingerprintPostgresBackup(
            path.join(dir, String(image.anchor_name)),
            f.config,
          );
          vi.spyOn(Client.prototype, "query").mockImplementation(function (
            this: Client,
            ...args: unknown[]
          ): unknown {
            const result = Reflect.apply(original, this, args);
            if (
              typeof args[0] === "string" &&
              (agents
                ? args[0].startsWith(
                    "DELETE FROM " +
                      quote(anchor.namespace) +
                      "." +
                      quote("agent_database_leases") +
                      " t WHERE",
                  )
                : args[0].startsWith(
                    "DELETE FROM " +
                      quote(anchor.namespace) +
                      "." +
                      quote("state_leases") +
                      " WHERE",
                  ))
            ) {
              return Promise.resolve(result).then((value) => {
                deleted = true;
                custody.abort(new Error("Lost stopped custody"));
                return value;
              });
            }
            return result;
          });
          await expect(f.publish()).rejects.toThrow("Lost stopped custody");
          expect(deleted).toBe(true);
          expect(
            await backup.fingerprintPostgresBackup(
              path.join(dir, String(image.anchor_name)),
              f.config,
            ),
          ).toBe(beforeImage);
          expect(await leases(anchor.namespace)).toContainEqual({
            scope: "gateway-owner",
            lease_key: "global",
            owner: owner!.ownerId,
          });
          expect(fs.existsSync(f.preimage)).toBe(false);
        } else {
          await f.publish();
          const restored = readBackupEngine(f.preimage);
          if (restored.engine !== "postgres") {
            throw new Error("Expected PostgreSQL recovery");
          }
          if (
            scenario === "released" ||
            scenario === "renewed before clone" ||
            scenario === "renewed after clone" ||
            scenario === "agent claims released"
          ) {
            expect(restored).toEqual(anchor);
            expect(await oid(restored.namespace)).toBe(capturedOid);
            expect(sha256FileSync(f.preimage)).toBe(image.anchor_sha256);
          } else {
            expect(restored.namespace).not.toBe(anchor.namespace);
          }
          if (agents) {
            const read = (ns: string) =>
              f.client
                .query("SELECT * FROM " + quote(ns) + ".agent_database_leases ORDER BY lease_id")
                .then((r) => r.rows);
            expect(await read(restored.namespace)).toEqual(await read(f.namespace));
            expect(await read(f.namespace)).toContainEqual(
              expect.objectContaining({ lease_id: "peer" }),
            );
          }
          expect(await leases(restored.namespace)).toEqual(liveLeases);
          expect(await f.value(f.preimage)).toBe(
            scenario === "payload" ? '"later-acknowledged"' : '"last-acknowledged"',
          );
        }
        expect(await leases(f.namespace)).toEqual(liveLeases);
        if (scenario === "still live") {
          child.send("finish");
          expect((await exit)[0]).toBe(0);
        }
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill();
          await exit;
        }
      }
    },
    90000,
  );

  it("prepares a reusable image of natively initialized PostgreSQL state", async () => {
    const f = await fixture("native");
    const metadata = async (ns: string) =>
      (
        await f.client.query<{ value: Record<string, unknown> }>(
          `SELECT to_jsonb(m) AS value FROM ${quote(ns)}.openclaw_schema_meta m`,
        )
      ).rows[0]!.value;
    const original = await metadata(f.namespace);
    expect(original).toMatchObject({
      store: "state",
      fingerprint: expect.any(String),
      ddl_hash: expect.any(String),
      server_major: expect.any(Number),
    });
    expect(await f.prepare()).toEqual({ prepared: 1, changed: 0 });
    const dir = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    using db = openNodeSqliteDatabase(path.join(dir, "receipts.sqlite"), { readOnly: true });
    const rows = db
      .prepare(
        "SELECT anchor_name,source_generation,image_generation FROM prepared_postgres_recovery WHERE run_id=? AND source_path=? AND retired=0",
      )
      .all(f.runId, f.sourcePath);
    expect(rows).toHaveLength(1);
    const file = path.join(dir, String(rows[0]!.anchor_name));
    const image = readBackupEngine(file);
    if (image.engine !== "postgres") {
      throw new Error("Missing PostgreSQL recovery image");
    }
    expect(image.namespace).not.toBe(f.namespace);
    expect(await metadata(image.namespace)).toEqual({
      store: original.store,
      version: original.version,
      store_id: original.store_id,
    });
    expect(await metadata(f.namespace)).toEqual(original);
    expect(await f.value(file)).toBe('"before-capture"');
    const sourceScan = () => backup.fingerprintPostgresUpdate(f.sourcePath, f.config);
    const imageScan = () => backup.fingerprintPostgresUpdate(file, f.config, undefined, true);
    const before = await sourceScan(),
      captured = await imageScan();
    expect(before.generation).toBe(rows[0]!.source_generation);
    expect(captured.imageGeneration).toBe(rows[0]!.image_generation);
    expect(captured.contents).toBe(before.contents);
    const src = `${quote(f.namespace)}.openclaw_schema_meta`;
    for (const cache of ["fingerprint", "ddl_hash", "server_major"] as const) {
      await f.client.query(`UPDATE ${src} SET ${quote(cache)}=$1`, [
        cache === "server_major" ? 0 : "0".repeat(64),
      ]);
      const changed = await sourceScan();
      expect(changed.generation).not.toBe(before.generation);
      expect(changed.contents).not.toBe(captured.contents);
      await f.client.query(`UPDATE ${src} SET ${quote(cache)}=$1`, [original[cache]]);
    }
    await f.client.query(`ALTER TABLE ${src} ADD COLUMN unrecognized text`);
    expect((await sourceScan()).contents).not.toBe(captured.contents);
    await f.client.query(
      `ALTER TABLE ${quote(image.namespace)}.openclaw_schema_meta ADD COLUMN min_reader bigint`,
    );
    await f.client.query(
      `UPDATE ${quote(image.namespace)}.openclaw_schema_meta SET min_reader=version-1`,
    );
    const differentFloor = await imageScan();
    expect(differentFloor.contents).not.toBe(before.contents);
    expect(differentFloor.imageGeneration).not.toBe(captured.imageGeneration);
  });

  it.each(["unchanged", "after capture", "during capture", "history only"] as const)(
    "preserves committed PostgreSQL writes through cutover and frozen rollback: %s",
    async (change) => {
      const f = await fixture(change === "history only" ? 42 : 41);
      const clone = backup.clonePostgresUpgrade;
      const copying = vi.spyOn(backup, "clonePostgresUpgrade");
      if (change === "during capture") {
        copying.mockImplementationOnce(async (...args) => {
          const result = await clone(...args);
          await f.write("acknowledged-during-capture");
          return result;
        });
      }
      await f.writeHistory("validating");
      const prepared = await f.prepare();
      expect(prepared).toEqual(
        change === "during capture" ? { prepared: 0, changed: 1 } : { prepared: 1, changed: 0 },
      );
      if (change === "after capture") {
        await f.write("acknowledged-after-capture");
      }
      if (change === "history only") {
        const genericBefore = await backup.fingerprintPostgresBackup(f.sourcePath, f.config);
        const updateBefore = await backup.fingerprintPostgresUpdate(f.sourcePath, f.config);
        await f.writeHistory("activating");
        expect(await backup.fingerprintPostgresBackup(f.sourcePath, f.config)).not.toBe(
          genericBefore,
        );
        expect(await backup.fingerprintPostgresUpdate(f.sourcePath, f.config)).toEqual(
          updateBefore,
        );
        expect(updateBefore.refreshMetadata).toBe(true);
      } else if (change !== "unchanged") {
        await f.writeHistory("activating");
      }
      const expected = await f.value(f.sourcePath);
      const expectedHistory = await f.history(f.sourcePath);
      await f.publish();
      expect(copying).toHaveBeenCalledTimes(
        change === "unchanged" || change === "history only" ? 1 : 2,
      );
      expect(await f.history(f.preimage)).toEqual(expectedHistory);
      expect(await f.value(f.preimage)).toBe(expected);
      expect(await f.value(f.sourcePath)).toBe(expected);
      expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".postgres-recovery"))).toBe(
        false,
      );
      await f.write("failed-trial-only-write");
      await f.writeHistory("verifying");
      retireSqliteDatabaseAdmissionForPath(f.sourcePath);
      runInNewContext(
        `${MANIFEST_RESTORE_SOURCE}\nconst files = readRestoreManifest(trial, false); if (!files) throw new Error("Missing recovery manifest"); restoreManifestFiles(files);`,
        {
          fs,
          path,
          stateDir: f.root,
          trial: { target: f.releaseRoot, runId: f.runId },
          linked: (target: string) => target,
        },
      );
      expect(await f.value(f.sourcePath)).toBe(expected);
      expect(await f.history(f.sourcePath)).toEqual(expectedHistory);
    },
    90_000,
  );

  it("refuses migration without fresh image accounting and recovers after storage is writable", async () => {
    const f = await fixture(41);
    const retirement = vi.spyOn(backup, "retirePostgresUpgrade");
    await f.prepare();
    await f.write("acknowledged-before-receipt-refusal");
    const expected = await f.value(f.sourcePath);
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const receipt = path.join(root, "receipts.sqlite");
    {
      using db = openNodeSqliteDatabase(receipt);
      db.exec(`CREATE TRIGGER reject_fresh_publication BEFORE INSERT ON published_postgres_recovery
        BEGIN SELECT RAISE(ABORT, 'fresh publication accounting unavailable'); END`);
    }
    await expect(f.publish()).rejects.toThrow("fresh publication accounting unavailable");
    expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".restore"))).toBe(false);
    expect(await f.value(f.preimage)).toBe(expected);
    expect(await f.value(f.sourcePath)).toBe(expected);
    expect(retirement).not.toHaveBeenCalled();
    {
      using db = openNodeSqliteDatabase(receipt);
      expect(db.prepare("SELECT * FROM published_postgres_recovery").all()).toEqual([]);
      expect(
        db.prepare("SELECT source_path, retired FROM replaced_postgres_recovery").all(),
      ).toEqual([{ source_path: f.sourcePath, retired: 0 }]);
      db.exec("DROP TRIGGER reject_fresh_publication");
    }
    await f.publish();
    expect(await f.value(f.preimage)).toBe(expected);
    await f.write("failed-trial-only-write");
    retireSqliteDatabaseAdmissionForPath(f.sourcePath);
    runInNewContext(
      `${MANIFEST_RESTORE_SOURCE}\nconst files = readRestoreManifest(trial, false); if (!files) throw new Error("Missing recovery manifest"); restoreManifestFiles(files);`,
      {
        fs,
        path,
        stateDir: f.root,
        trial: { target: f.releaseRoot, runId: f.runId },
        linked: (target: string) => target,
      },
    );
    expect(await f.value(f.sourcePath)).toBe(expected);
  }, 90_000);

  it("recaptures and rolls back safely when the optional capture receipt is unwritable", async () => {
    const f = await fixture(42);
    const copying = vi.spyOn(backup, "clonePostgresUpgrade");
    const retirement = vi.spyOn(backup, "retirePostgresUpgrade");
    await f.writeHistory("validating");
    expect(await f.prepare()).toEqual({ prepared: 1, changed: 0 });
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const receipt = path.join(root, "receipts.sqlite");
    {
      using db = openNodeSqliteDatabase(receipt);
      db.exec(`CREATE TRIGGER reject_refresh BEFORE UPDATE ON prepared_postgres_recovery
               BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END`);
    }
    const evidence = fs.readFileSync(receipt);
    const privateAnchor = path.join(
      root,
      fs.readdirSync(root).find((name) => /^[a-f0-9]{64}\.sqlite$/u.test(name))!,
    );
    const privateBytes = fs.readFileSync(privateAnchor);
    await f.writeHistory("activating");
    const expected = await f.value(f.sourcePath);
    const expectedHistory = await f.history(f.sourcePath);
    const manifest = path.join(path.dirname(f.releaseRoot), ".restore");
    const rename = fs.renameSync;
    let publicationBeforeManifest: unknown;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === manifest) {
        using db = openNodeSqliteDatabase(receipt, { readOnly: true });
        publicationBeforeManifest = db
          .prepare(
            "SELECT run_id, source_path, database_identity, anchor_path, anchor_sha256 FROM published_postgres_recovery",
          )
          .all();
      }
      return rename(from, to);
    });
    await expect(f.publish()).rejects.toThrow("receipt unavailable");
    expect(readStateUpgradeRestoreManifest(manifest)?.files).toContainEqual({
      live: f.sourcePath,
      preimage: f.preimage,
    });
    expect(copying).toHaveBeenCalledTimes(2);
    const fresh = await copying.mock.results[1]!.value;
    expect(fresh.databaseIdentity).toMatch(/^[a-f0-9]{64}$/u);
    expect(publicationBeforeManifest).toEqual([
      {
        run_id: f.runId,
        source_path: f.sourcePath,
        database_identity: fresh.databaseIdentity,
        anchor_path: f.preimage,
        anchor_sha256: sha256FileSync(f.preimage),
      },
    ]);
    expect(retirement.mock.calls.map(([anchor]) => anchor)).toEqual([privateAnchor]);
    expect(fs.readFileSync(privateAnchor)).toEqual(privateBytes);
    expect(fs.existsSync(root)).toBe(true);
    const accounted = fs.readFileSync(receipt);
    expect(accounted).not.toEqual(evidence);
    expect(await f.value(f.preimage)).toBe(expected);
    expect(await f.history(f.preimage)).toEqual(expectedHistory);
    await f.write("failed-trial-only-write");
    await f.writeHistory("verifying");
    retireSqliteDatabaseAdmissionForPath(f.sourcePath);
    runInNewContext(
      `${MANIFEST_RESTORE_SOURCE}\nconst files = readRestoreManifest(trial, false); if (!files) throw new Error("Missing recovery manifest"); restoreManifestFiles(files);`,
      {
        fs,
        path,
        stateDir: f.root,
        trial: { target: f.releaseRoot, runId: f.runId },
        linked: (target: string) => target,
      },
    );
    expect(await f.value(f.sourcePath)).toBe(expected);
    expect(await f.history(f.sourcePath)).toEqual(expectedHistory);
    expect(fs.readFileSync(receipt)).toEqual(accounted);
    expect(fs.readFileSync(privateAnchor)).toEqual(privateBytes);
  }, 90_000);

  it("recaptures a prepared image changed after its fingerprint scan", async () => {
    const f = await fixture(41);
    const scan = backup.fingerprintPostgresUpdate;
    const copying = vi.spyOn(backup, "clonePostgresUpgrade");
    let changed = false;
    vi.spyOn(backup, "fingerprintPostgresUpdate").mockImplementation(async (...args) => {
      const result = await scan(...args);
      if (args[0] !== f.sourcePath && !changed) {
        const image = readBackupEngine(args[0]);
        if (image.engine !== "postgres") {
          throw new Error("Expected prepared image");
        }
        await f.client.query(`UPDATE ${quote(image.namespace)}.config_machine_state
          SET value_json = '"never-acknowledged"' WHERE state_key = 'proof.ack'`);
        changed = true;
      }
      return result;
    });
    expect(await f.prepare()).toEqual({ prepared: 1, changed: 0 });
    expect(changed).toBe(true);
    await f.publish();
    expect(copying).toHaveBeenCalledTimes(2);
    expect(await f.value(f.preimage)).toBe('"before-capture"');
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
  }, 90_000);

  it.each(["unchanged", "source", "image"] as const)(
    "final cutover: honors %s table permissions when selecting the recovery image",
    async (drift) => {
      const f = await fixture(42);
      expect(await f.prepare()).toEqual({ prepared: 1, changed: 0 });
      const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
      const imagePath = path.join(
        root,
        fs.readdirSync(root).find((name) => /^[a-f0-9]{64}\.sqlite$/u.test(name))!,
      );
      const image = readBackupEngine(imagePath);
      if (image.engine !== "postgres") {
        throw new Error("Expected prepared PostgreSQL image");
      }
      const table = (namespace: string) => `${quote(namespace)}.config_machine_state`;
      const ownerTruncate = async (namespace: string) =>
        (
          await f.client.query<{ present: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM pg_class c
               CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
               WHERE c.oid = $1::regclass AND a.grantee = c.relowner
                 AND a.privilege_type = 'TRUNCATE') AS present`,
            [table(namespace)],
          )
        ).rows[0]!.present;
      expect(await ownerTruncate(f.namespace)).toBe(true);
      expect(await ownerTruncate(image.namespace)).toBe(true);
      if (drift !== "unchanged") {
        const changed = drift === "source" ? f.namespace : image.namespace;
        await f.client.query(`REVOKE TRUNCATE ON TABLE ${table(changed)} FROM CURRENT_USER`);
        expect(await ownerTruncate(changed)).toBe(false);
      }
      const source = await backup.fingerprintPostgresUpdate(f.sourcePath, f.config);
      const captured = await backup.fingerprintPostgresUpdate(imagePath, f.config, undefined, true);
      const independent = await backup.fingerprintPostgresBackup(imagePath, f.config);

      const copying = vi.spyOn(backup, "clonePostgresUpgrade");
      await f.publish();
      const published = readBackupEngine(f.preimage);
      if (published.engine !== "postgres") {
        throw new Error("Expected published PostgreSQL image");
      }
      expect(copying).toHaveBeenCalledTimes(drift === "unchanged" ? 0 : 1);
      expect(published.namespace === image.namespace).toBe(drift === "unchanged");
      expect(await ownerTruncate(published.namespace)).toBe(drift !== "source");
      expect(await ownerTruncate(f.namespace)).toBe(drift !== "source");
      expect(captured.contents === source.contents).toBe(drift === "unchanged");
      expect(independent).toBe(captured.imageGeneration);
    },
    90_000,
  );

  it("rejects a non-metadata image write committed before metadata refresh starts", async () => {
    const f = await fixture(42);
    await f.writeHistory("validating");
    await f.prepare();
    await f.writeHistory("activating");
    const refresh = backup.refreshPostgresUpdateRecovery;
    const copying = vi.spyOn(backup, "clonePostgresUpgrade");
    vi.spyOn(backup, "refreshPostgresUpdateRecovery").mockImplementationOnce(async (...args) => {
      const image = readBackupEngine(args[1]);
      if (image.engine !== "postgres") {
        throw new Error("Expected prepared image");
      }
      await f.client.query(`UPDATE ${quote(image.namespace)}.config_machine_state
        SET value_json = '"never-acknowledged"' WHERE state_key = 'proof.ack'`);
      return refresh(...args);
    });
    await f.publish();
    expect(copying).toHaveBeenCalledTimes(1);
    expect(await f.value(f.preimage)).toBe('"before-capture"');
    expect(await f.history(f.preimage)).toEqual(await f.history(f.sourcePath));
  }, 90_000);

  it("retires an adopted image through its receipt after retry recaptures the changed store", async () => {
    const f = await fixture(41);
    const second = path.join(f.root, "state", "second.sqlite");
    f.ownedPaths.add(second);
    await backup.clonePostgresUpgrade(f.sourcePath, second, f.config);
    await f.prepare();
    const privateRoot = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const privateAnchor = path.join(
      privateRoot,
      fs.readdirSync(privateRoot).find((file) => /^[a-f0-9]{64}\.sqlite$/u.test(file))!,
    );
    const captured = readBackupEngine(privateAnchor);
    const capturedDigest = sha256FileSync(privateAnchor);
    if (captured.engine !== "postgres") {
      throw new Error("Expected prepared image");
    }
    const copying = vi
      .spyOn(backup, "clonePostgresUpgrade")
      .mockRejectedValueOnce(new Error("second store unavailable"));
    await expect(f.publish([{ path: second, engine: "postgres" }])).rejects.toThrow(
      "second store unavailable",
    );
    expect(readBackupEngine(f.preimage)).toEqual(captured);
    await f.write("acknowledged-before-retry");
    const retirement = vi.spyOn(backup, "retirePostgresUpgrade");
    await f.publish([{ path: second, engine: "postgres" }]);
    expect(copying).toHaveBeenCalledTimes(3);
    expect(retirement).toHaveBeenCalledExactlyOnceWith(
      privateAnchor,
      f.config,
      expect.any(Array),
      expect.stringMatching(/^[a-f0-9]{64}$/u),
      undefined,
      { run_id: f.runId, anchor_sha256: capturedDigest },
    );
    expect(
      (await f.client.query("SELECT to_regnamespace($1) AS value", [captured.namespace])).rows[0]
        ?.value,
    ).toBeNull();
    expect(fs.existsSync(privateRoot)).toBe(false);
    expect(await f.value(f.preimage)).toBe('"acknowledged-before-retry"');
    expect(await f.value(`${second}.pre-${f.generation}`)).toBe('"before-capture"');
  }, 90_000);

  it.each([false, true])(
    "retires replaced fresh publications after successful retry (retirement interruption: %s)",
    async (interruptRetirement) => {
      const f = await fixture(41);
      const second = path.join(f.root, "state", "second.sqlite");
      f.ownedPaths.add(second);
      const clone = backup.clonePostgresUpgrade;
      await clone(f.sourcePath, second, f.config);
      await f.prepare();
      const privateRoot = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
      const privateAnchor = path.join(
        privateRoot,
        fs.readdirSync(privateRoot).find((file) => /^[a-f0-9]{64}\.sqlite$/u.test(file))!,
      );
      const original = readBackupEngine(privateAnchor);
      if (original.engine !== "postgres") {
        throw new Error("Expected online capture");
      }
      const obsolete = [original.namespace];
      const copying = vi.spyOn(backup, "clonePostgresUpgrade");
      for (const attempt of [1, 2]) {
        await f.write(`acknowledged-before-failure-${attempt}`);
        copying
          .mockImplementationOnce(clone)
          .mockRejectedValueOnce(new Error("second store unavailable"));
        await expect(f.publish([{ path: second, engine: "postgres" }])).rejects.toThrow(
          "second store unavailable",
        );
        const previous = readBackupEngine(f.preimage);
        if (previous.engine !== "postgres") {
          throw new Error("Expected recaptured image");
        }
        expect(obsolete).not.toContain(previous.namespace);
        obsolete.push(previous.namespace);
        expect(await f.value(f.preimage)).toBe(
          JSON.stringify(`acknowledged-before-failure-${attempt}`),
        );
      }
      const retirement = vi.spyOn(backup, "retirePostgresUpgrade");
      if (interruptRetirement) {
        retirement.mockRejectedValueOnce(new Error("retirement temporarily unavailable"));
      }
      await f.write("acknowledged-before-success");
      const publishing = f.publish([{ path: second, engine: "postgres" }]);
      if (interruptRetirement) {
        await expect(publishing).rejects.toThrow("retirement temporarily unavailable");
        expect(
          readStateUpgradeRestoreManifest(path.join(path.dirname(f.releaseRoot), ".restore"))
            ?.files,
        ).toContainEqual({ live: f.sourcePath, preimage: f.preimage });
        for (const namespace of obsolete) {
          expect(
            (await f.client.query("SELECT to_regnamespace($1) AS value", [namespace])).rows[0]
              ?.value,
          ).not.toBeNull();
        }
      } else {
        await publishing;
      }
      expect(copying).toHaveBeenCalledTimes(6);
      if (interruptRetirement) {
        expect(fs.existsSync(privateRoot)).toBe(true);
        await discardUpdatePostgresRecovery({
          releaseRoot: f.releaseRoot,
          runId: f.runId,
          env: f.env,
          requireRestoreManifest: true,
        });
      }
      expect(fs.existsSync(privateRoot)).toBe(false);
      for (const namespace of obsolete) {
        expect(
          (await f.client.query("SELECT to_regnamespace($1) AS value", [namespace])).rows[0]?.value,
        ).toBeNull();
      }
      expect(retirement).toHaveBeenCalledTimes(interruptRetirement ? 4 : 3);
      for (const call of retirement.mock.calls) {
        expect(call[3]).toMatch(/^[a-f0-9]{64}$/u);
      }
      expect(await f.value(f.preimage)).toBe('"acknowledged-before-success"');
      expect(await f.value(`${second}.pre-${f.generation}`)).toBe('"before-capture"');
      await f.write("failed-trial-write");
      retireSqliteDatabaseAdmissionForPath(f.sourcePath);
      runInNewContext(
        `${MANIFEST_RESTORE_SOURCE}\nconst files = readRestoreManifest(trial, false); if (!files) throw new Error("Missing recovery manifest"); restoreManifestFiles(files);`,
        {
          fs,
          path,
          stateDir: f.root,
          trial: { target: f.releaseRoot, runId: f.runId },
          linked: (target: string) => target,
        },
      );
      expect(await f.value(f.sourcePath)).toBe('"acknowledged-before-success"');
    },
    90_000,
  );

  it.each(["missing", "unreadable"] as const)(
    "preserves recovery evidence and requires readable accounting before retry when the receipt is %s",
    async (change) => {
      const f = await fixture(41);
      const second = path.join(f.root, "state", "second.sqlite");
      f.ownedPaths.add(second);
      await backup.clonePostgresUpgrade(f.sourcePath, second, f.config);
      await f.prepare();
      const privateRoot = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
      const privateAnchor = path.join(
        privateRoot,
        fs.readdirSync(privateRoot).find((name) => /^[a-f0-9]{64}\.sqlite$/u.test(name))!,
      );
      const image = readBackupEngine(privateAnchor);
      if (image.engine !== "postgres") {
        throw new Error("Expected prepared image");
      }
      const oldBytes = fs.readFileSync(privateAnchor);
      const copying = vi
        .spyOn(backup, "clonePostgresUpgrade")
        .mockRejectedValueOnce(new Error("second store unavailable"));
      await expect(f.publish([{ path: second, engine: "postgres" }])).rejects.toThrow(
        "second store unavailable",
      );
      expect(readBackupEngine(f.preimage)).toEqual(image);
      const receipt = path.join(privateRoot, "receipts.sqlite");
      const originalReceipt = fs.readFileSync(receipt);
      if (change === "missing") {
        fs.unlinkSync(receipt);
      } else {
        fs.writeFileSync(receipt, "unreadable receipt");
      }
      await f.write("acknowledged-before-retry");
      const retiring = vi.spyOn(backup, "retirePostgresUpgrade");
      if (change === "unreadable") {
        await expect(f.publish([{ path: second, engine: "postgres" }])).rejects.toThrow(
          "file is not a database",
        );
        expect(copying).toHaveBeenCalledTimes(1);
        expect(retiring).not.toHaveBeenCalled();
        expect(fs.readFileSync(receipt, "utf8")).toBe("unreadable receipt");
        expect(fs.readFileSync(f.preimage)).toEqual(oldBytes);
        expect(fs.readFileSync(privateAnchor)).toEqual(oldBytes);
        expect(await f.value(f.preimage)).toBe('"before-capture"');
        expect(await f.value(f.sourcePath)).toBe('"acknowledged-before-retry"');
        expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".restore"))).toBe(false);
        fs.writeFileSync(receipt, originalReceipt);
      }
      await f.publish([{ path: second, engine: "postgres" }]);
      expect(copying).toHaveBeenCalledTimes(3);
      if (change === "unreadable") {
        expect(retiring.mock.calls.map(([anchor]) => anchor)).toEqual([privateAnchor]);
        expect(fs.existsSync(privateRoot)).toBe(false);
        expect(
          (await f.client.query("SELECT to_regnamespace($1) AS value", [image.namespace])).rows[0]
            ?.value,
        ).toBeNull();
      } else {
        expect(retiring).not.toHaveBeenCalled();
      }
      if (change === "missing") {
        expect(fs.readFileSync(privateAnchor)).toEqual(oldBytes);
        expect(
          (await f.client.query("SELECT to_regnamespace($1) AS value", [image.namespace])).rows[0]
            ?.value,
        ).not.toBeNull();
        expect(await f.value(privateAnchor)).toBe('"before-capture"');
      }
      expect(await f.value(f.preimage)).toBe('"acknowledged-before-retry"');
      expect(
        readStateUpgradeRestoreManifest(path.join(path.dirname(f.releaseRoot), ".restore"))?.files,
      ).toContainEqual({ live: f.sourcePath, preimage: f.preimage });
      await f.write("failed-trial-only-write");
      retireSqliteDatabaseAdmissionForPath(f.sourcePath);
      runInNewContext(
        `${MANIFEST_RESTORE_SOURCE}\nconst files = readRestoreManifest(trial, false); if (!files) throw new Error("Missing recovery manifest"); restoreManifestFiles(files);`,
        {
          fs,
          path,
          stateDir: f.root,
          trial: { target: f.releaseRoot, runId: f.runId },
          linked: (target: string) => target,
        },
      );
      expect(await f.value(f.sourcePath)).toBe('"acknowledged-before-retry"');
      if (change === "missing") {
        expect(await f.value(privateAnchor)).toBe('"before-capture"');
      }
    },
    90_000,
  );

  it("retires a replaced fresh publication when online capture produced no receipt row", async () => {
    const f = await fixture(41);
    const second = path.join(f.root, "state", "second.sqlite");
    f.ownedPaths.add(second);
    const clone = backup.clonePostgresUpgrade;
    await clone(f.sourcePath, second, f.config);
    const copying = vi.spyOn(backup, "clonePostgresUpgrade");
    let changed = false;
    copying.mockImplementationOnce(async (...args) => {
      const result = await clone(...args);
      await f.write("acknowledged-during-online-copy");
      changed = true;
      return result;
    });
    const prepared = await f.prepare();
    expect(changed).toBe(true);
    expect(prepared).toEqual({ prepared: 0, changed: 1 });
    copying
      .mockImplementationOnce(clone)
      .mockRejectedValueOnce(new Error("second store unavailable"));
    await expect(f.publish([{ path: second, engine: "postgres" }])).rejects.toThrow(
      "second store unavailable",
    );
    const old = readBackupEngine(f.preimage);
    if (old.engine !== "postgres") {
      throw new Error("Missing first recovery copy");
    }
    expect(await f.value(f.preimage)).toBe('"acknowledged-during-online-copy"');
    await f.write("acknowledged-before-retry");
    await f.publish([{ path: second, engine: "postgres" }]);
    expect(await f.value(f.preimage)).toBe('"acknowledged-before-retry"');
    expect(
      (await f.client.query("SELECT to_regnamespace($1) AS value", [old.namespace])).rows[0]?.value,
    ).toBeNull();
    expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".postgres-recovery"))).toBe(false);
    await f.write("failed-trial-only-write");
    retireSqliteDatabaseAdmissionForPath(f.sourcePath);
    runInNewContext(
      `${MANIFEST_RESTORE_SOURCE}\nconst files = readRestoreManifest(trial, false); if (!files) throw new Error("Missing recovery manifest"); restoreManifestFiles(files);`,
      {
        fs,
        path,
        stateDir: f.root,
        trial: { target: f.releaseRoot, runId: f.runId },
        linked: (target: string) => target,
      },
    );
    expect(await f.value(f.sourcePath)).toBe('"acknowledged-before-retry"');
  }, 90_000);

  it("refuses an unrecorded replacement and retries after accounting becomes writable", async () => {
    const f = await fixture(41);
    const second = path.join(f.root, "state", "second.sqlite");
    f.ownedPaths.add(second);
    const clone = backup.clonePostgresUpgrade;
    await clone(f.sourcePath, second, f.config);
    await f.prepare();
    await f.write("acknowledged-before-first-copy");
    const copying = vi.spyOn(backup, "clonePostgresUpgrade");
    copying
      .mockImplementationOnce(clone)
      .mockRejectedValueOnce(new Error("second store unavailable"));
    await expect(f.publish([{ path: second, engine: "postgres" }])).rejects.toThrow(
      "second store unavailable",
    );
    const old = readBackupEngine(f.preimage);
    if (old.engine !== "postgres") {
      throw new Error("Missing first recovery copy");
    }
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    {
      using db = openNodeSqliteDatabase(path.join(root, "receipts.sqlite"));
      db.exec(`CREATE TRIGGER reject_replacement BEFORE INSERT ON replaced_postgres_recovery
        BEGIN SELECT RAISE(ABORT, 'replacement receipt unavailable'); END`);
    }
    let priorPublication: unknown;
    {
      using db = openNodeSqliteDatabase(path.join(root, "receipts.sqlite"), { readOnly: true });
      priorPublication = db.prepare("SELECT * FROM published_postgres_recovery").all();
    }
    await f.write("acknowledged-before-retry");
    const copiesBeforeRetry = copying.mock.calls.length;
    await expect(f.publish([{ path: second, engine: "postgres" }])).rejects.toThrow(
      "replacement receipt unavailable",
    );
    expect(copying).toHaveBeenCalledTimes(copiesBeforeRetry);
    expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".restore"))).toBe(false);
    expect(readBackupEngine(f.preimage)).toEqual(old);
    expect(await f.value(f.preimage)).toBe('"acknowledged-before-first-copy"');
    expect(await f.value(f.sourcePath)).toBe('"acknowledged-before-retry"');
    const retained = fs
      .readdirSync(root)
      .filter((name) => /^retained-[a-f0-9]{64}\.sqlite$/u.test(name));
    expect(retained).toHaveLength(1);
    expect(readBackupEngine(path.join(root, retained[0]!))).toEqual(old);
    expect(await f.value(path.join(root, retained[0]!))).toBe('"acknowledged-before-first-copy"');
    await expect(
      discardUpdatePostgresRecovery({
        releaseRoot: f.releaseRoot,
        runId: f.runId,
        env: f.env,
        requireRestoreManifest: true,
      }),
    ).rejects.toThrow(/manifest|retained|inspection|incomplete/iu);
    expect(await f.value(f.preimage)).toBe('"acknowledged-before-first-copy"');
    {
      using db = openNodeSqliteDatabase(path.join(root, "receipts.sqlite"));
      expect(db.prepare("SELECT * FROM published_postgres_recovery").all()).toEqual(
        priorPublication,
      );
      expect(db.prepare("SELECT * FROM replaced_postgres_recovery").all()).toEqual([]);
      db.exec("DROP TRIGGER reject_replacement");
    }
    await f.publish([{ path: second, engine: "postgres" }]);
    expect(await f.value(f.preimage)).toBe('"acknowledged-before-retry"');
    expect(
      (await f.client.query("SELECT to_regnamespace($1) AS value", [old.namespace])).rows[0]?.value,
    ).toBeNull();
    expect(fs.existsSync(root)).toBe(false);
    await f.write("failed-trial-only-write");
    retireSqliteDatabaseAdmissionForPath(f.sourcePath);
    runInNewContext(
      `${MANIFEST_RESTORE_SOURCE}\nconst files = readRestoreManifest(trial, false); if (!files) throw new Error("Missing recovery manifest"); restoreManifestFiles(files);`,
      {
        fs,
        path,
        stateDir: f.root,
        trial: { target: f.releaseRoot, runId: f.runId },
        linked: (target: string) => target,
      },
    );
    expect(await f.value(f.sourcePath)).toBe('"acknowledged-before-retry"');
  }, 90_000);

  it("does not reuse an intermediate copy after source rows change back", async () => {
    const f = await fixture(41);
    const clone = backup.clonePostgresUpgrade;
    const copying = vi.spyOn(backup, "clonePostgresUpgrade");
    copying.mockImplementationOnce(async (...args) => {
      await f.write("intermediate-value");
      const result = await clone(...args);
      await f.client.query(
        `UPDATE "${f.namespace}".config_machine_state SET value_json = '"before-capture"', updated_at_ms = 1 WHERE state_key = 'proof.ack'`,
      );
      return result;
    });
    expect(await f.prepare()).toEqual({ prepared: 0, changed: 1 });
    await f.publish();
    expect(copying).toHaveBeenCalledTimes(2);
    expect(await f.value(f.preimage)).toBe('"before-capture"');
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
  }, 90_000);

  it.each(["missing", "live anchor", "private symlink", "manifest entry"] as const)(
    "retains the last private image when its published preimage is unsafe: %s",
    async (damage) => {
      const f = await fixture(41);
      await f.prepare();
      const privateRoot = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
      const remove = fs.rmSync;
      const interrupted = vi.fn();
      const failingRemove = vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
        if (String(file) === privateRoot) {
          interrupted();
          throw new Error("private cleanup interrupted");
        }
        return remove(file, options);
      });
      try {
        await expect(f.publish()).rejects.toThrow("private cleanup interrupted");
      } finally {
        failingRemove.mockRestore();
      }
      expect(interrupted).toHaveBeenCalledOnce();
      expect(
        readStateUpgradeRestoreManifest(path.join(path.dirname(f.releaseRoot), ".restore"))?.files,
      ).toContainEqual({ live: f.sourcePath, preimage: f.preimage });
      const anchor = path.join(
        privateRoot,
        fs.readdirSync(privateRoot).find((file) => /^[a-f0-9]{64}\.sqlite$/u.test(file))!,
      );
      const expected = await f.value(anchor);
      await f.write("migrated-trial-write");
      if (damage === "manifest entry") {
        const manifestPath = path.join(path.dirname(f.releaseRoot), ".restore");
        const manifest = readStateUpgradeRestoreManifest(manifestPath)!;
        fs.writeFileSync(
          manifestPath,
          JSON.stringify({
            ...manifest,
            files: manifest.files.filter((file) => file.live !== f.sourcePath),
          }),
        );
      } else {
        fs.unlinkSync(f.preimage);
      }
      if (damage === "live anchor") {
        fs.copyFileSync(f.sourcePath, f.preimage);
      } else if (damage === "private symlink") {
        fs.symlinkSync(anchor, f.preimage);
      }
      await expect(
        discardUpdatePostgresRecovery({
          releaseRoot: f.releaseRoot,
          runId: f.runId,
          env: f.env,
          requireRestoreManifest: true,
        }),
      ).rejects.toThrow(/missing|unknown|invalid|changed|independent/u);
      expect(await f.value(anchor)).toBe(expected);
      expect(await f.value(f.sourcePath)).toBe('"migrated-trial-write"');
      expect(fs.existsSync(path.join(privateRoot, "receipts.sqlite"))).toBe(true);
    },
    90_000,
  );

  it("retains local evidence when a capture namespace is unexpectedly absent", async () => {
    const f = await fixture(41);
    await f.prepare();
    const privateRoot = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const anchor = path.join(
      privateRoot,
      fs.readdirSync(privateRoot).find((file) => /^[a-f0-9]{64}\.sqlite$/u.test(file))!,
    );
    const captured = readBackupEngine(anchor);
    if (captured.engine !== "postgres") {
      throw new Error("Expected capture");
    }
    await f.client.query(`DROP SCHEMA ${quote(captured.namespace)} CASCADE`);
    await expect(
      discardUpdatePostgresRecovery({ releaseRoot: f.releaseRoot, runId: f.runId, env: f.env }),
    ).rejects.toThrow(/absent|missing|identity|retirement/u);
    expect(fs.existsSync(anchor)).toBe(true);
    expect(fs.existsSync(path.join(privateRoot, "receipts.sqlite"))).toBe(true);
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
  }, 90_000);

  it("rejects metadata refresh and full verification on an unexpected database identity", async () => {
    const f = await fixture(42);
    await f.writeHistory("validating");
    await f.prepare();
    const privateRoot = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const anchor = path.join(
      privateRoot,
      fs.readdirSync(privateRoot).find((file) => /^[a-f0-9]{64}\.sqlite$/u.test(file))!,
    );
    const before = await f.history(anchor);
    await f.writeHistory("activating");
    const wrongIdentity = "0".repeat(64);
    await expect(
      backup.refreshPostgresUpdateRecovery(
        f.sourcePath,
        anchor,
        f.config,
        wrongIdentity,
        await backup.fingerprintPostgresBackup(anchor, f.config),
      ),
    ).rejects.toThrow(/database|identity|connection/u);
    expect(await f.history(anchor)).toEqual(before);
    await expect(
      backup.fingerprintPostgresBackup(anchor, f.config, undefined, undefined, wrongIdentity),
    ).rejects.toThrow(/database|identity|connection/u);
  }, 90_000);

  it("retains the capture when cleanup connects to a different PostgreSQL database", async () => {
    const f = await fixture(41);
    await f.prepare();
    const privateRoot = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const anchor = path.join(
      privateRoot,
      fs.readdirSync(privateRoot).find((file) => /^[a-f0-9]{64}\.sqlite$/u.test(file))!,
    );
    const expected = await f.value(anchor);
    const other = `cutover_other_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE DATABASE "${other}"`);
    const changed = new URL(f.env.CUTOVER_TEST_DSN);
    changed.pathname = `/${other}`;
    try {
      await expect(
        discardUpdatePostgresRecovery({
          releaseRoot: f.releaseRoot,
          runId: f.runId,
          env: { ...f.env, CUTOVER_TEST_DSN: changed.toString() },
        }),
      ).rejects.toThrow(/database|connection/u);
      expect(await f.value(anchor)).toBe(expected);
      expect(fs.existsSync(path.join(privateRoot, "receipts.sqlite"))).toBe(true);
    } finally {
      await admin.query(`DROP DATABASE "${other}"`);
    }
    await discardUpdatePostgresRecovery({ releaseRoot: f.releaseRoot, runId: f.runId, env: f.env });
    expect(fs.existsSync(privateRoot)).toBe(false);
  }, 90_000);

  it.each(["extra index", "changed constraint"] as const)(
    "rejects a copied catalog change with identical rows and allocations: %s",
    async (change) => {
      const f = await fixture(41);
      let catalogChanged = false;
      const clone = backup.clonePostgresUpgrade;
      const copying = vi.spyOn(backup, "clonePostgresUpgrade");
      copying.mockImplementationOnce(async (...args) => {
        const result = await clone(...args);
        if (change === "extra index") {
          await f.client.query(
            `CREATE INDEX cutover_intermediate_index ON "${result.namespace}".config_machine_state (updated_at_ms)`,
          );
          const witness = await f.client.query("SELECT to_regclass($1) IS NOT NULL AS present", [
            `${quote(result.namespace)}.cutover_intermediate_index`,
          ]);
          expect(witness.rows[0]?.present).toBe(true);
        } else {
          const readChecks = () =>
            f.client.query<{ table: string; name: string; definition: string }>(
              `SELECT c.relname AS "table", k.conname AS name, pg_get_constraintdef(k.oid) AS definition
               FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = $1 AND k.contype = 'c'
               ORDER BY c.relname COLLATE "C", k.conname COLLATE "C"`,
              [result.namespace],
            );
          const checks = await readChecks();
          const check = checks.rows[0];
          expect(check).toBeDefined();
          expect(check!.definition).not.toBe("CHECK (true)");
          const table = `${quote(result.namespace)}.${quote(check!.table)}`;
          await f.client.query(`ALTER TABLE ${table} DROP CONSTRAINT ${quote(check!.name)}`);
          await f.client.query(
            `ALTER TABLE ${table} ADD CONSTRAINT ${quote(check!.name)} CHECK (true)`,
          );
          const modified = await readChecks();
          expect(modified.rows).toHaveLength(checks.rows.length);
          expect(
            modified.rows.find((row) => row.table === check!.table && row.name === check!.name)
              ?.definition,
          ).toBe("CHECK (true)");
        }
        catalogChanged = true;
        return result;
      });
      const prepared = await f.prepare();
      expect(catalogChanged).toBe(true);
      expect(prepared).toEqual({ prepared: 0, changed: 1 });
      await f.publish();
      expect(copying).toHaveBeenCalledTimes(2);
      expect(await f.value(f.preimage)).toBe('"before-capture"');
    },
    90_000,
  );

  it.each(["committed", "rolled-back"] as const)(
    "protects adopted images when %s cleanup retries failed private cleanup",
    async (phase) => {
      const f = await fixture(41);
      await f.prepare();
      const privateRoot = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
      const remove = fs.rmSync;
      const interrupted = vi.fn();
      const failingRemove = vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
        if (String(file) === privateRoot) {
          interrupted();
          throw new Error("private cleanup interrupted");
        }
        return remove(file, options);
      });
      try {
        await expect(f.publish()).rejects.toThrow("private cleanup interrupted");
      } finally {
        failingRemove.mockRestore();
      }
      expect(interrupted).toHaveBeenCalledOnce();
      expect(fs.existsSync(privateRoot)).toBe(true);
      expect(
        readStateUpgradeRestoreManifest(path.join(path.dirname(f.releaseRoot), ".restore")),
      ).toMatchObject({
        runId: f.runId,
        files: expect.arrayContaining([{ live: f.sourcePath, preimage: f.preimage }]),
      });
      const expected = await f.value(f.preimage);
      expect(expected).toBe('"before-capture"');
      if (phase === "rolled-back") {
        await f.write("failed-trial-write");
        retireSqliteDatabaseAdmissionForPath(f.sourcePath);
        runInNewContext(
          `${MANIFEST_RESTORE_SOURCE}\nconst files = readRestoreManifest(trial, false); if (!files) throw new Error("Missing recovery manifest"); restoreManifestFiles(files);`,
          {
            fs,
            path,
            stateDir: f.root,
            trial: { target: f.releaseRoot, runId: f.runId },
            linked: (target: string) => target,
          },
        );
      }
      await discardUpdatePostgresRecovery({
        releaseRoot: f.releaseRoot,
        runId: f.runId,
        env: f.env,
        requireRestoreManifest: true,
      });
      if (phase === "committed") {
        expect(await f.value(f.preimage)).toBe(expected);
      } else {
        expect(fs.existsSync(f.preimage)).toBe(false);
      }
      expect(await f.value(f.sourcePath)).toBe(expected);
      expect(fs.existsSync(privateRoot)).toBe(false);
    },
    90_000,
  );

  it("protects published preimages after a migrated store leaves the retry plan", async () => {
    const f = await fixture(41);
    await f.prepare();
    const privateRoot = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const remove = fs.rmSync;
    const interrupted = vi.fn();
    const failingRemove = vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
      if (String(file) === privateRoot) {
        interrupted();
        throw new Error("private cleanup interrupted");
      }
      return remove(file, options);
    });
    try {
      await expect(f.publish()).rejects.toThrow("private cleanup interrupted");
    } finally {
      failingRemove.mockRestore();
    }
    expect(interrupted).toHaveBeenCalledOnce();
    expect(fs.existsSync(privateRoot)).toBe(true);
    const expected = await f.value(f.preimage);
    expect(expected).toBe('"before-capture"');
    await f.write("migrated-trial-write");
    const file = path.join(path.dirname(f.releaseRoot), ".restore");
    const existing = readStateUpgradeRestoreManifest(file);
    expect(existing?.runId).toBe(f.runId);
    await f.scope.run(() =>
      publishStateUpgradeRestore(
        {
          file,
          stateDir: f.root,
          runId: f.runId,
          generation: f.generation,
          existing,
        },
        { targets: [], config: f.config, allowPreparedPostgres: true },
      ),
    );
    expect(await f.value(f.preimage)).toBe(expected);
    expect(await f.value(f.sourcePath)).toBe('"migrated-trial-write"');
    expect(fs.existsSync(privateRoot)).toBe(false);
    retireSqliteDatabaseAdmissionForPath(f.sourcePath);
    runInNewContext(
      `${MANIFEST_RESTORE_SOURCE}\nconst files = readRestoreManifest(trial, false); if (!files) throw new Error("Missing recovery manifest"); restoreManifestFiles(files);`,
      {
        fs,
        path,
        stateDir: f.root,
        trial: { target: f.releaseRoot, runId: f.runId },
        linked: (target: string) => target,
      },
    );
    expect(await f.value(f.sourcePath)).toBe(expected);
  }, 90_000);

  it.each(["missing", "different run", "malformed"] as const)(
    "retains terminal images when their restore manifest is %s",
    async (state) => {
      const f = await fixture(41);
      await f.prepare();
      const privateRoot = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
      const anchor = path.join(
        privateRoot,
        fs.readdirSync(privateRoot).find((file) => /^[a-f0-9]{64}\.sqlite$/u.test(file))!,
      );
      const expected = await f.value(anchor);
      const manifest = path.join(path.dirname(f.releaseRoot), ".restore");
      if (state === "different run") {
        fs.writeFileSync(manifest, JSON.stringify({ v: 1, runId: randomUUID(), files: [] }));
      } else if (state === "malformed") {
        fs.writeFileSync(manifest, "{invalid");
      }
      await expect(
        discardUpdatePostgresRecovery({
          releaseRoot: f.releaseRoot,
          runId: f.runId,
          env: f.env,
          requireRestoreManifest: true,
        }),
      ).rejects.toThrow(/disposition is unknown|Invalid update restore manifest/u);
      expect(await f.value(anchor)).toBe(expected);
      expect(await f.value(f.sourcePath)).toBe(expected);
      expect(fs.existsSync(privateRoot)).toBe(true);
    },
    90_000,
  );

  it.each([
    { changeHistory: false, independentDamagedAnchor: false },
    { changeHistory: true, independentDamagedAnchor: false },
    { changeHistory: false, independentDamagedAnchor: true },
    { changeHistory: true, independentDamagedAnchor: true },
  ])(
    "preserves a verified anchor on retry: $changeHistory/$independentDamagedAnchor",
    async ({ changeHistory, independentDamagedAnchor }) => {
      const f = await fixture(changeHistory ? 42 : 41);
      await f.writeHistory("validating");
      const second = path.join(f.root, "state", "second.sqlite");
      f.ownedPaths.add(second);
      const clone = backup.clonePostgresUpgrade;
      await clone(f.sourcePath, second, f.config);
      await f.prepare();
      if (changeHistory) {
        await f.writeHistory("activating");
      }
      const copying = vi
        .spyOn(backup, "clonePostgresUpgrade")
        .mockRejectedValueOnce(new Error("second store unavailable"));
      const retire = vi.spyOn(backup, "retirePostgresUpgrade");
      await expect(f.publish([{ path: second, engine: "postgres" }])).rejects.toThrow(
        "second store unavailable",
      );
      const expected = await f.value(f.preimage);
      const originalAnchor = readBackupEngine(f.preimage);
      const originalBytes = fs.readFileSync(f.preimage);
      if (independentDamagedAnchor) {
        const detached = `${f.preimage}.detached`;
        fs.copyFileSync(f.preimage, detached);
        fs.renameSync(detached, f.preimage);
        using db = openNodeSqliteDatabase(f.preimage);
        db.exec("PRAGMA application_id = 196154");
      }
      expect(readBackupEngine(f.preimage)).toEqual(originalAnchor);
      expect(fs.readFileSync(f.preimage).equals(originalBytes)).toBe(!independentDamagedAnchor);
      expect(await f.history(f.preimage)).toEqual(await f.history(f.sourcePath));
      if (changeHistory) {
        await f.writeHistory("verifying");
      }
      expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".restore"))).toBe(false);
      await f.publish([{ path: second, engine: "postgres" }]);
      expect(copying).toHaveBeenCalledTimes(2);
      expect(readBackupEngine(f.preimage)).toEqual(originalAnchor);
      expect(fs.readFileSync(f.preimage)).toEqual(originalBytes);
      expect(
        fs
          .readdirSync(path.dirname(f.preimage))
          .filter((name) => name.startsWith(`${path.basename(f.preimage)}.tmp-`)),
      ).toEqual([]);
      expect(await f.history(f.preimage)).toEqual(await f.history(f.sourcePath));
      expect(retire.mock.calls.map(([anchor]) => anchor)).not.toContain(f.preimage);
      expect(await f.value(f.preimage)).toBe(expected);
      expect(await f.value(`${second}.pre-${f.generation}`)).toBe(expected);
      expect(await f.value(f.sourcePath)).toBe(expected);
    },
    90_000,
  );

  it.each(["unsafe shape", "failed insert"] as const)(
    "rolls back the entire private metadata refresh on %s",
    async (failure) => {
      const f = await fixture(42);
      await f.writeHistory("validating");
      const anchorPath = path.join(f.root, "metadata-image.sqlite");
      await backup.clonePostgresUpgrade(f.sourcePath, anchorPath, f.config);
      const oldHistory = await f.history(anchorPath);
      await f.writeHistory("activating");
      const currentHistory = await f.history(f.sourcePath);
      const image = readBackupEngine(anchorPath);
      if (image.engine !== "postgres") {
        throw new Error("Expected PostgreSQL recovery anchor");
      }
      const updateTable = `${quote(image.namespace)}.update_runs`;
      const bootTable = `${quote(image.namespace)}.gateway_boot_lifecycle`;
      const refresh = async () => {
        const { databaseIdentity } = await backup.fingerprintPostgresUpdate(anchorPath, f.config);
        const imageGeneration = await backup.fingerprintPostgresBackup(anchorPath, f.config);
        return backup.refreshPostgresUpdateRecovery(
          f.sourcePath,
          anchorPath,
          f.config,
          databaseIdentity,
          imageGeneration,
        );
      };
      if (failure === "unsafe shape") {
        await f.client.query(
          `CREATE RULE cutover_block_refresh AS ON DELETE TO ${bootTable} DO INSTEAD NOTHING`,
        );
        expect(await refresh()).toBe(false);
      } else {
        await f.client.query(
          `ALTER TABLE ${updateTable} ADD CONSTRAINT cutover_history_phase CHECK (phase = 'validating')`,
        );
        await expect(refresh()).rejects.toThrow("cutover_history_phase");
      }
      expect(await f.history(anchorPath)).toEqual(oldHistory);
      expect(await f.history(f.sourcePath)).toEqual(currentHistory);
      if (failure === "unsafe shape") {
        await f.client.query(`DROP RULE cutover_block_refresh ON ${bootTable}`);
      } else {
        await f.client.query(`ALTER TABLE ${updateTable} DROP CONSTRAINT cutover_history_phase`);
      }
      const refreshed = await refresh();
      expect(refreshed).toMatch(/^[a-f0-9]{64}$/u);
      expect(refreshed).toBe(await backup.fingerprintPostgresBackup(anchorPath, f.config));
      expect(await f.history(anchorPath)).toEqual(currentHistory);
      expect(await f.history(f.sourcePath)).toEqual(currentHistory);
    },
    90_000,
  );

  it("review-10 preserves alternatives when the published server image is absent", async () => {
    const f = await fixture(41);
    await f.prepare();
    await f.write("after-capture");
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const privateAnchor = path.join(
      root,
      fs.readdirSync(root).find((name) => /^[a-f0-9]{64}\.sqlite$/u.test(name))!,
    );
    const retire = vi
      .spyOn(backup, "retirePostgresUpgrade")
      .mockRejectedValueOnce(new Error("retain for retry"));
    await expect(f.publish()).rejects.toThrow("retain for retry");
    retire.mockRestore();
    expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".restore"))).toBe(true);
    expect(await f.value(f.preimage)).toBe('"after-capture"');
    expect(await f.value(f.sourcePath)).toBe('"after-capture"');
    expect(await f.value(privateAnchor)).toBe('"before-capture"');
    const published = readBackupEngine(f.preimage);
    expect(published.engine).toBe("postgres");
    if (published.engine !== "postgres") {
      throw new Error("missing published namespace");
    }
    await f.client.query(`DROP SCHEMA "${published.namespace}" CASCADE`);
    await expect(
      discardUpdatePostgresRecovery({
        releaseRoot: f.releaseRoot,
        runId: f.runId,
        env: f.env,
        requireRestoreManifest: true,
      }),
    ).rejects.toThrow();
    expect(await f.value(privateAnchor)).toBe('"before-capture"');
    expect(fs.existsSync(path.join(root, "receipts.sqlite"))).toBe(true);
  }, 90_000);

  it("review-10 removes only the unfinished local anchor after clone identity refusal", async () => {
    const f = await fixture(41);
    const target = path.join(f.root, "unfinished.sqlite");
    await expect(
      backup.clonePostgresUpgrade(f.sourcePath, target, f.config, undefined, "0".repeat(64)),
    ).rejects.toThrow("different database");
    expect(fs.existsSync(target)).toBe(false);
    expect(await f.value(f.sourcePath)).toBe('"before-capture"');
  }, 90_000);
});
