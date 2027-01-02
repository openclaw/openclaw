import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { getFileLockProcessStartTime, getProcessStartTime } from "../shared/pid-alive.js";
import { stateEngineSchema } from "../state/openclaw-state-db-engine.js";
import { PROCESS_MACHINE_IDENTITY_KEY } from "./current-machine-identity.js";
import { withDatabaseEngineSelection } from "./database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "./database-engine/registry.js";
import { readGatewayLockProcessNamespace } from "./gateway-lock-payload.js";
import { inspectGatewayLockRecovery, recoverGatewayLock } from "./gateway-lock-recovery.js";
import { acquireGatewayLock } from "./gateway-lock.js";
import { decodeGatewayOwnerLease } from "./gateway-owner-lease.read.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const directories = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.unstubAllEnvs();
});

describe.skipIf(!connection)("confirmed PostgreSQL Gateway owner recovery", () => {
  const client = new pg.Client({ connectionString: connection });
  const namespaces: string[] = [];
  const quote = pg.escapeIdentifier;
  let previousMachineIdentity: Parameters<typeof setEnvironmentData>[1];
  beforeAll(() => {
    previousMachineIdentity = getEnvironmentData(PROCESS_MACHINE_IDENTITY_KEY);
    setEnvironmentData(PROCESS_MACHINE_IDENTITY_KEY, {
      platform: process.platform,
      value: "a".repeat(64),
    });
    return client.connect();
  });
  afterAll(async () => {
    try {
      for (const namespace of namespaces) {
        await client.query(`DROP SCHEMA ${quote(namespace)} CASCADE`);
      }
    } finally {
      setEnvironmentData(PROCESS_MACHINE_IDENTITY_KEY, previousMachineIdentity);
      await client.end();
    }
  });

  async function fixture() {
    const root = directories.make("gateway-pg-recovery-");
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
    const storeId = randomUUID(),
      namespace = `lock_recovery_${randomUUID().replaceAll("-", "")}`;
    namespaces.push(namespace);
    const file = path.join(root, "state", "openclaw.sqlite");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    using db = openNodeSqliteDatabase(file);
    db.exec("CREATE TABLE openclaw_engine_anchor (store_id TEXT, engine TEXT, schema TEXT)");
    db.prepare("INSERT INTO openclaw_engine_anchor VALUES (?, 'postgres', ?)").run(
      storeId,
      namespace,
    );
    await client.query(`CREATE SCHEMA ${quote(namespace)};
      CREATE TABLE ${quote(namespace)}.openclaw_schema_meta (store TEXT, version BIGINT, store_id TEXT);
      CREATE TABLE ${quote(namespace)}.state_leases (scope TEXT, lease_key TEXT, owner TEXT, expires_at BIGINT,
        heartbeat_at BIGINT, payload_json TEXT, created_at BIGINT, updated_at BIGINT);
      CREATE TABLE ${quote(namespace)}.retained_history (event_id TEXT, body TEXT)`);
    await client.query(
      `INSERT INTO ${quote(namespace)}.openclaw_schema_meta VALUES ('state', $2, $1)`,
      [storeId, stateEngineSchema.version],
    );
    const payload = JSON.stringify({
      owner: {
        pid: 2147483647,
        host: "stopped-old-pod",
        startedAt: 1,
        processNamespace: { ...readGatewayLockProcessNamespace(), host: "stopped-old-pod" },
      },
      port: 18789,
      mode: "foreground",
      supervisor: null,
    });
    await client.query(
      `INSERT INTO ${quote(namespace)}.state_leases VALUES ('gateway-owner','global','old-owner',2,1,$1,1,1),
      ('unrelated','global','retained-neighbor',2,1,$1,1,1)`,
      [payload],
    );
    await client.query(
      `INSERT INTO ${quote(namespace)}.retained_history VALUES ('original-event','retained bytes')`,
    );
    const selected = {
      effectiveEngines: resolveDatabaseFamilyEngines({
        database: { engine: "sqlite", families: { state: { engine: "postgres" } } },
      }),
      postgres: { connection: connection!, schemaPrefix: "lock_recovery" },
    };
    return {
      root,
      file,
      storeId,
      namespace,
      selected,
      run: <T>(body: () => T) => withDatabaseEngineSelection(selected, body),
      rows: async () =>
        (await client.query(`SELECT * FROM ${quote(namespace)}.state_leases ORDER BY scope`)).rows,
      change: (sql: string, values?: unknown[]) =>
        client.query(sql.replaceAll("$namespace", quote(namespace)), values),
    };
  }

  function offlineSelection(h: Awaited<ReturnType<typeof fixture>>) {
    return {
      ...h.selected,
      postgres: {
        ...h.selected.postgres,
        reader: {
          connection: "postgresql://localhost/test?host=/nonexistent&sslmode=disable",
          maxLagMs: 1,
          timeoutMs: 500,
        },
      },
    };
  }
  it("recovers a confirmed lease with the reader offline but refuses standalone inspection", async () => {
    const h = await fixture();
    const { confirmation } = await h.run(() => inspectGatewayLockRecovery());
    const before = await h.rows();
    await withDatabaseEngineSelection(offlineSelection(h), async () => {
      await expect(inspectGatewayLockRecovery()).rejects.toThrow(/reader/i);
      await expect(recoverGatewayLock({ confirmation })).resolves.toEqual({
        recovered: true,
        removed: 1,
      });
      await expect(inspectGatewayLockRecovery()).rejects.toThrow(/reader/i);
    });
    expect(await h.rows()).toEqual(before.filter((row) => row.scope !== "gateway-owner"));
  });
  it.skipIf(process.platform !== "linux").each([false, true])(
    "recovers only the PostgreSQL Gateway lease attributable to the supplied namespace incarnation (offline reader: %s)",
    async (offline) => {
      const h = await fixture();
      const namespace = readGatewayLockProcessNamespace();
      const initStart = getProcessStartTime(1);
      if (namespace?.platform !== "linux" || initStart === null) {
        throw new Error("Linux PID namespace identity required");
      }
      const proof = { ...namespace, host: "stopped-old-pod", pidNsInitStartTicks: initStart };
      const original = await h.rows();
      const owner = original.find((row) => row.scope === "gateway-owner");
      await h.change(
        "UPDATE $namespace.state_leases SET payload_json=$1 WHERE scope='gateway-owner'",
        [JSON.stringify({ ...JSON.parse(owner.payload_json), pidNsInitStartTicks: initStart })],
      );
      const before = await h.rows();

      await withDatabaseEngineSelection(offline ? offlineSelection(h) : h.selected, async () => {
        await expect(
          recoverGatewayLock({
            terminatedNamespace: { ...proof, pidNsInitStartTicks: initStart + 1 },
          }),
        ).rejects.toThrow("Gateway owner lease does not belong");
        expect(await h.rows()).toEqual(before);

        await expect(recoverGatewayLock({ terminatedNamespace: proof })).resolves.toEqual({
          recovered: true,
          removed: 1,
        });
        expect(await h.rows()).toEqual(before.filter((row) => row.scope !== "gateway-owner"));
        expect((await h.change("SELECT * FROM $namespace.retained_history")).rows).toEqual([
          { event_id: "original-event", body: "retained bytes" },
        ]);
        using anchor = openNodeSqliteDatabase(h.file, { readOnly: true });
        expect(anchor.prepare("SELECT * FROM openclaw_engine_anchor").all()).toEqual([
          { store_id: h.storeId, engine: "postgres", schema: h.namespace },
        ]);
      });
    },
  );

  it.skipIf(process.platform !== "linux" && process.platform !== "darwin").each([
    {
      machine: "same",
      identity: "a".repeat(64),
      sameHost: false,
      state: process.platform === "darwin" ? "dead" : "unknown",
    },
    { machine: "different", identity: "b".repeat(64), sameHost: false, state: "unknown" },
    { machine: "legacy", identity: undefined, sameHost: false, state: "unknown" },
    { machine: "unavailable", identity: null, sameHost: true, state: "dead" },
  ] as const)(
    "recovers the exact owner after reboot with $machine machine evidence",
    async (row) => {
      const h = await fixture();
      const current = readGatewayLockProcessNamespace();
      if (!current || (current.platform !== "linux" && current.platform !== "darwin")) {
        throw new Error("Expected a supported PostgreSQL test host process namespace");
      }
      const host = row.sameHost ? current.host : "host-before-reboot";
      await h.change(
        "UPDATE $namespace.state_leases SET payload_json=$1, heartbeat_at=$2 WHERE scope='gateway-owner'",
        [
          JSON.stringify({
            owner: {
              pid: process.pid,
              startedAt: getFileLockProcessStartTime(process.pid),
              host,
              processNamespace: {
                ...current,
                host,
                identity: "87654321-abcd-0123-abcd-0123456789ab",
              },
              machineIdentity: row.identity,
            },
            port: 18789,
            mode: "foreground",
            supervisor: null,
          }),
          Date.now(),
        ],
      );
      await h.run(async () => {
        const before = await h.rows();
        const admission = acquireGatewayLock({
          env: {
            OPENCLAW_STATE_DIR: h.root,
            OPENCLAW_CONFIG_PATH: path.join(h.root, "openclaw.json"),
          },
          role: "sqlite-maintenance",
          allowInTests: true,
          timeoutMs: 0,
        });
        if (row.state === "dead") {
          const held = await admission;
          expect(held).not.toBeNull();
          await held?.release();
        } else {
          await expect(admission).rejects.toThrow("cannot verify Gateway ownership");
        }
        const inspected = await inspectGatewayLockRecovery();
        expect(inspected.lease?.owner).toBe("old-owner");
        expect(decodeGatewayOwnerLease(inspected.lease ?? undefined)?.state).toBe(row.state);
        expect(await h.rows()).toEqual(before);
        expect(inspected.holders.join("\n")).toContain("PostgreSQL Gateway owner lease");
        await expect(recoverGatewayLock({ confirmation: inspected.confirmation })).resolves.toEqual(
          {
            recovered: true,
            removed: 1,
          },
        );
        expect(await h.rows()).toEqual(before.filter((lease) => lease.scope !== "gateway-owner"));
        expect((await h.change("SELECT * FROM $namespace.retained_history")).rows).toEqual([
          { event_id: "original-event", body: "retained bytes" },
        ]);
        using anchor = openNodeSqliteDatabase(h.file, { readOnly: true });
        expect(anchor.prepare("SELECT * FROM openclaw_engine_anchor").all()).toEqual([
          { store_id: h.storeId, engine: "postgres", schema: h.namespace },
        ]);
        expect(anchor.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([
          { name: "openclaw_engine_anchor" },
        ]);
        const absent = await inspectGatewayLockRecovery();
        await expect(recoverGatewayLock({ confirmation: absent.confirmation })).resolves.toEqual({
          recovered: false,
          removed: 0,
        });
      });
    },
  );

  it("inspects future GLOBAL state but refuses confirmation before a future DELETE trigger can remove work", async () => {
    const h = await fixture();
    await h.change("UPDATE $namespace.openclaw_schema_meta SET version=$1", [
      stateEngineSchema.version + 1,
    ]);
    await h.change(`CREATE FUNCTION $namespace.future_lease_cleanup() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN DELETE FROM $namespace.retained_history; RETURN OLD; END $$;
      CREATE TRIGGER future_lease_cleanup AFTER DELETE ON $namespace.state_leases
      FOR EACH ROW EXECUTE FUNCTION $namespace.future_lease_cleanup()`);
    await h.run(async () => {
      const before = await h.rows();
      const inspected = await inspectGatewayLockRecovery();
      expect(inspected.lease?.owner).toBe("old-owner");
      await expect(recoverGatewayLock({ confirmation: inspected.confirmation })).rejects.toThrow(
        /schema version.*not supported/,
      );
      expect(await h.rows()).toEqual(before);
      expect((await h.change("SELECT * FROM $namespace.retained_history")).rows).toEqual([
        { event_id: "original-event", body: "retained bytes" },
      ]);
    });
  });

  it.each([
    "owner",
    "heartbeat",
    "revision",
    "payload",
    "store-id",
    "namespace",
    "anchor-file",
    "state-version",
    "selection",
  ])("refuses changed %s without altering the owner", async (change) => {
    const h = await fixture();
    await h.run(async () => {
      const inspected = await inspectGatewayLockRecovery();
      if (change === "store-id") {
        await h.change("UPDATE $namespace.openclaw_schema_meta SET store_id=$1", [randomUUID()]);
      } else if (change === "state-version") {
        await h.change("UPDATE $namespace.openclaw_schema_meta SET version=$1", [
          stateEngineSchema.version + 1,
        ]);
      } else if (change === "anchor-file") {
        fs.renameSync(h.file, `${h.file}.old`);
        fs.copyFileSync(`${h.file}.old`, h.file);
      } else if (change === "namespace") {
        using db = openNodeSqliteDatabase(h.file);
        db.prepare("UPDATE openclaw_engine_anchor SET schema=?").run("missing_recovery_namespace");
      } else if (change !== "selection") {
        const fields = {
          owner: "owner='new-owner'",
          heartbeat: "heartbeat_at=3",
          revision: "updated_at=3",
          payload: "payload_json=replace(payload_json,'stopped-old-pod','new-pod')",
        };
        await h.change(
          `UPDATE $namespace.state_leases SET ${fields[change as keyof typeof fields]} WHERE scope='gateway-owner'`,
        );
      }
      const before = await h.rows();
      const recover = () => recoverGatewayLock({ confirmation: inspected.confirmation });
      const changedConnection = new URL(connection!);
      changedConnection.searchParams.set("application_name", "changed-recovery-selection");
      const changed = {
        ...h.selected,
        postgres: {
          ...h.selected.postgres,
          connection: changedConnection.href,
        },
      };
      await expect(
        change === "selection" ? withDatabaseEngineSelection(changed, recover) : recover(),
      ).rejects.toThrow();
      expect(await h.rows()).toEqual(before);
    });
  });

  it.each(["zero-version", "missing-column", "ambiguous", "malformed-owner"])(
    "refuses an unqualified %s store during inspection",
    async (scenario) => {
      const h = await fixture();
      if (scenario === "zero-version") {
        await h.change("UPDATE $namespace.openclaw_schema_meta SET version=0");
      }
      if (scenario === "missing-column") {
        await h.change("ALTER TABLE $namespace.state_leases DROP COLUMN heartbeat_at");
      }
      if (scenario === "ambiguous") {
        await h.change(
          "INSERT INTO $namespace.state_leases SELECT * FROM $namespace.state_leases WHERE scope='gateway-owner'",
        );
      }
      if (scenario === "malformed-owner") {
        await h.change(
          "UPDATE $namespace.state_leases SET payload_json='{}' WHERE scope='gateway-owner'",
        );
      }
      await h.run(() => expect(inspectGatewayLockRecovery()).rejects.toThrow());
    },
  );

  it.each(["writer", "reader"] as const)(
    "refuses an unavailable PostgreSQL %s during lease inspection without fallback",
    async (endpoint) => {
      const h = await fixture();
      const unavailable = new URL(connection!);
      unavailable.port = "1";
      await h.run(async () => {
        const before = await h.rows();
        await expect(
          withDatabaseEngineSelection(
            {
              ...h.selected,
              postgres:
                endpoint === "writer"
                  ? { ...h.selected.postgres, connection: unavailable.href }
                  : {
                      ...h.selected.postgres,
                      reader: { connection: unavailable.href, maxLagMs: 1, timeoutMs: 500 },
                    },
            },
            () => inspectGatewayLockRecovery(),
          ),
        ).rejects.toThrow();
        expect(await h.rows()).toEqual(before);
        using anchor = openNodeSqliteDatabase(h.file, { readOnly: true });
        expect(anchor.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([
          { name: "openclaw_engine_anchor" },
        ]);
      });
    },
  );

  it("refuses a verified live local lease and bounded store-lock contention", async () => {
    const h = await fixture();
    await h.run(async () => {
      const saved = await h.rows();
      const payload = JSON.stringify({
        owner: {
          pid: process.pid,
          host: readGatewayLockProcessNamespace()!.host,
          startedAt: getFileLockProcessStartTime(process.pid),
          processNamespace: readGatewayLockProcessNamespace(),
        },
        port: 18789,
        mode: "foreground",
        supervisor: null,
      });
      await h.change(
        "UPDATE $namespace.state_leases SET payload_json=$1 WHERE scope='gateway-owner'",
        [payload],
      );
      const live = await inspectGatewayLockRecovery();
      await expect(recoverGatewayLock({ confirmation: live.confirmation })).rejects.toThrow(
        "still live",
      );
      await h.change(
        "UPDATE $namespace.state_leases SET payload_json=$1 WHERE scope='gateway-owner'",
        [saved.find((row) => row.scope === "gateway-owner").payload_json],
      );
      const inspected = await inspectGatewayLockRecovery();
      const key = createHash("sha256").update(h.storeId).digest().readBigInt64BE().toString();
      await client.query("SELECT pg_advisory_lock($1::bigint)", [key]);
      try {
        await expect(recoverGatewayLock({ confirmation: inspected.confirmation })).rejects.toThrow(
          "store is busy",
        );
      } finally {
        await client.query("SELECT pg_advisory_unlock($1::bigint)", [key]);
      }
      expect(await h.rows()).toEqual(saved);
    });
  });

  it.each(["lease", "anchor"])(
    "rechecks a changed %s after waiting for its PostgreSQL row lock",
    async (change) => {
      const h = await fixture();
      const blocker = new pg.Client({ connectionString: connection });
      await blocker.connect();
      try {
        await h.run(async () => {
          const inspected = await inspectGatewayLockRecovery();
          await blocker.query("BEGIN");
          await blocker.query(
            `SELECT * FROM ${quote(h.namespace)}.state_leases WHERE scope='gateway-owner' FOR UPDATE`,
          );
          const recovering = recoverGatewayLock({ confirmation: inspected.confirmation });
          void recovering.catch(() => {});
          await vi.waitFor(
            async () => {
              const waiting = await client.query(
                "SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE $1",
                [`%FROM ${quote(h.namespace)}.state_leases AS lease%FOR UPDATE%`],
              );
              expect(waiting.rows).toHaveLength(1);
            },
            { timeout: 5000, interval: 10 },
          );
          if (change === "lease") {
            await blocker.query(
              `UPDATE ${quote(h.namespace)}.state_leases SET updated_at=8 WHERE scope='gateway-owner'`,
            );
          } else {
            using anchor = openNodeSqliteDatabase(h.file);
            anchor.prepare("UPDATE openclaw_engine_anchor SET store_id=?").run(randomUUID());
          }
          await blocker.query("COMMIT");
          const rows = await h.rows();
          await expect(recovering).rejects.toThrow(/changed/);
          expect(await h.rows()).toEqual(rows);
        });
      } finally {
        await blocker.query("ROLLBACK");
        await blocker.end();
      }
    },
  );

  it.each(["commit", "close"])(
    "does not acknowledge recovery after a lost %s acknowledgement",
    async (lost) => {
      const h = await fixture();
      await h.run(async () => {
        const inspected = await inspectGatewayLockRecovery();
        const methods = pg.Client.prototype as unknown as {
          query: (...args: unknown[]) => Promise<pg.QueryResult>;
          end: (...args: unknown[]) => Promise<void>;
        };
        const query = methods.query,
          end = methods.end;
        const writers = new WeakSet<pg.Client>();
        let committed = false;
        const queries = vi.spyOn(methods, "query").mockImplementation(function (
          this: pg.Client,
          ...args
        ) {
          const result = Reflect.apply(query, this, args) as unknown as Promise<pg.QueryResult>;
          if (typeof args[0] === "string" && args[0].startsWith("DELETE FROM ")) {
            writers.add(this);
          }
          if (args[0] !== "COMMIT" || !writers.has(this)) {
            return result;
          }
          return result.then((value) => {
            committed = true;
            if (lost === "commit") {
              throw new Error("synthetic commit acknowledgement lost");
            }
            return value;
          });
        });
        const closing = vi.spyOn(methods, "end").mockImplementation(function (
          this: pg.Client,
          ...args
        ) {
          const result = Reflect.apply(end, this, args) as unknown as Promise<void>;
          return committed && lost === "close" && writers.has(this)
            ? result.then(() => {
                throw new Error("synthetic close acknowledgement lost");
              })
            : result;
        });
        try {
          await expect(
            recoverGatewayLock({ confirmation: inspected.confirmation }),
          ).rejects.toThrow(/acknowledgement lost/);
        } finally {
          queries.mockRestore();
          closing.mockRestore();
        }
        expect(committed).toBe(true);
        expect((await h.rows()).map((row) => row.owner)).toEqual(["retained-neighbor"]);
        expect((await h.change("SELECT body FROM $namespace.retained_history")).rows).toEqual([
          { body: "retained bytes" },
        ]);
      });
    },
  );
});
