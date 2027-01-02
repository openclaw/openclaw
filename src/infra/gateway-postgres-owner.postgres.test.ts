import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { hostname } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getEnvironmentData } from "node:worker_threads";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runWithLocalStateOwner } from "../cli/local-state-owner.js";
import { databaseEngineAdapters } from "./database-engine/adapters.js";
import { withEngineStoreAdmission } from "./database-engine/admission-scope.js";
import {
  getDatabaseEngineInput,
  getDatabaseEngineSelection,
  installDatabaseEngineSelection,
} from "./database-engine/context.js";
import { resetDatabaseEngineSelectionForTest } from "./database-engine/context.test-support.js";
import { resolveDatabaseFamilyEngines } from "./database-engine/registry.js";
import type { DatabaseEngineInput, PostgresOwnerLock } from "./database-engine/types.js";
import { acquireGatewayLock } from "./gateway-lock.js";
import { acquireConfiguredGatewayPostgresOwner } from "./gateway-postgres-owner.js";
import {
  captureGatewayStateOwner,
  captureStateDatabaseAccess,
  tryBorrowGatewayStateOwner,
} from "./gateway-state-owner.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const cleanup: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) {
    await step();
  }
  resetDatabaseEngineSelectionForTest();
  vi.unstubAllEnvs();
});

async function query<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []) {
  const admin = new pg.Client({ connectionString: connection });
  await admin.connect();
  try {
    return (await admin.query<T>(sql, values)).rows;
  } finally {
    await admin.end();
  }
}

function install(
  postgres: Pick<NonNullable<DatabaseEngineInput>, "connection" | "ownership" | "reader">,
) {
  const schemaPrefix = `gpo_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  installDatabaseEngineSelection({
    effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
    postgres: { ...postgres, schemaPrefix },
  });
  return schemaPrefix;
}

function installSplitOwner() {
  const reader: unknown = getEnvironmentData("openclaw.test.state.conformance.reader");
  return install({
    connection: connection!,
    ownership: "installation",
    reader: {
      connection: typeof reader === "string" ? reader : connection!,
      maxLagMs: 1_000,
      timeoutMs: 1_000,
    },
  });
}

async function acquireOnHost(role: "maintenance" | "gateway" = "maintenance") {
  const stateDir = tempDirs.make("gateway-pg-owner-host-");
  const lock = await acquireGatewayLock({
    env: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: path.join(stateDir, "c.json") },
    lockDir: path.join(stateDir, "locks"),
    ...(role === "maintenance" ? { databaseAccess: "none" as const } : {}),
    allowInTests: true,
    timeoutMs: 0,
  });
  if (!lock) {
    throw new Error("Gateway ownership was not acquired");
  }
  cleanup.push(lock.release);
  return { lock, databasePath: path.join(stateDir, "state", "openclaw.sqlite") };
}

function ownerBackends(schemaPrefix: string) {
  const key = createHash("sha256")
    .update(`openclaw.gateway-owner:${schemaPrefix}`)
    .digest()
    .readBigUInt64BE();
  return query<PostgresOwnerLock>(
    `SELECT a.pid, current_database() AS database,
            ((l.classid::bigint << 32) | l.objid::bigint)::text AS key,
            (extract(epoch FROM a.backend_start) * 1000000)::bigint::text AS "backendStartMicros"
       FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
        AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND l.classid = $1 AND l.objid = $2`,
    [String(key >> 32n), String(key & 0xffffffffn)],
  );
}

it("bounds connection startup and closes the failed attempt", async () => {
  const closed: Promise<void>[] = [];
  const silent = net.createServer((socket) => {
    socket.resume();
    closed.push(
      new Promise((resolve) => {
        socket.once("close", () => resolve());
      }),
    );
  });
  await new Promise<void>((resolve) => {
    silent.listen(0, "127.0.0.1", resolve);
  });
  cleanup.push(
    () =>
      new Promise((resolve) => {
        silent.close(resolve);
      }),
  );
  const address = silent.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a TCP listener");
  }
  install({
    connection: `postgres://owner@127.0.0.1:${address.port}/silent`,
    ownership: "installation",
  });

  await expect(
    acquireConfiguredGatewayPostgresOwner({ onContention() {}, onLost() {}, timeoutMs: 200 }),
  ).rejects.toThrow(/timeout/i);
  expect(closed).toHaveLength(1);
  await closed[0];
});

describe.skipIf(!connection)("Gateway ownership with ownership installation", () => {
  it("refuses a second Gateway and names the holder even with a DSN label", async () => {
    const dsn = new URL(connection!);
    dsn.searchParams.set("application_name", "gw-east");
    const schemaPrefix = install({ connection: dsn.href, ownership: "installation" });
    const first = await acquireOnHost();

    const refused = acquireOnHost();
    await expect(refused).rejects.toThrow(
      new RegExp(
        `busy at PostgreSQL schema prefix ${schemaPrefix}\\. Gateway pid ${process.pid} on host ${hostname()
          .slice(0, 20)
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
      ),
    );
    await expect(refused).rejects.not.toThrow(/openclaw\.sqlite/);

    await first.lock.release();
    await first.lock.release();
    await acquireOnHost();
  });

  it("admits fresh and idle writers only for the captured installation owner", async () => {
    const schemaPrefix = installSplitOwner();
    const unbound = getDatabaseEngineInput("state");
    const acquire = async () => {
      const owner = await acquireConfiguredGatewayPostgresOwner({ onContention() {}, onLost() {} });
      if (!owner) {
        throw new Error("Expected installation owner");
      }
      cleanup.push(owner.release);
      return owner;
    };
    const first = await acquire();
    const admitted = getDatabaseEngineSelection()?.postgres;
    const holder = (await ownerBackends(schemaPrefix))[0];
    expect(holder).toBeDefined();
    expect(admitted?.ownerLock).toEqual(holder);
    if (!admitted?.ownerLock) {
      throw new Error("Missing admitted lock");
    }
    const lock = admitted.ownerLock;
    using anchor = new DatabaseSync(":memory:");
    const work = vi.fn();
    const checkout = (input: DatabaseEngineInput, reusePostgresConnection = false) =>
      withEngineStoreAdmission(() => {
        const db = databaseEngineAdapters.postgres.openConnection({
          anchor,
          input,
          namespace: schemaPrefix,
          storeId: schemaPrefix,
          schema: { id: "fixture", version: 1, sqlite: "" },
          openSqlite() {},
          reusePostgresConnection,
        });
        try {
          work();
          return db.prepare("SELECT pg_backend_pid() AS pid").get()?.pid;
        } finally {
          db.close();
        }
      });

    const pid = checkout(admitted, true);
    expect(pid).toEqual(expect.any(Number));
    expect(pid).not.toBe(lock.pid);
    expect(checkout(admitted, true)).toBe(pid);
    expect(checkout(admitted)).not.toBe(pid);
    work.mockClear();
    expect(() => checkout(unbound)).toThrow(/owner lock/i);
    for (const mismatch of [
      { key: String(BigInt(lock.key) ^ 1n) },
      { database: `${lock.database}_other` },
      { pid: Number(pid) },
      { backendStartMicros: String(BigInt(lock.backendStartMicros) + 1n) },
    ]) {
      expect(() => checkout({ ...admitted, ownerLock: { ...lock, ...mismatch } })).toThrow(
        /owner lock/i,
      );
    }
    const releasing = first.release();
    expect(getDatabaseEngineInput("state")?.ownerLock).toBeUndefined();
    await releasing;
    expect(() => checkout(admitted)).toThrow(/owner lock/i);
    await acquire();
    expect(() => checkout(admitted, true)).toThrow(/owner lock/i);
    expect(work).not.toHaveBeenCalled();
    expect(checkout(getDatabaseEngineInput("state"))).toEqual(expect.any(Number));
  });

  it("retires the former Gateway's state owner when its session is terminated", async () => {
    const schemaPrefix = installSplitOwner();
    const former = await acquireOnHost("gateway");
    const owner = captureGatewayStateOwner(former.databasePath);
    const queued = (await captureStateDatabaseAccess(former.databasePath)).processOwner;
    expect(owner?.signal.aborted).toBe(false);
    queued?.assertCurrent();

    const backends = await ownerBackends(schemaPrefix);
    expect(backends).toHaveLength(1);
    expect(getDatabaseEngineInput("state")?.ownerLock).toEqual(backends[0]);
    await query("SELECT pg_terminate_backend($1)", [backends[0]?.pid]);

    await vi.waitFor(() => expect(owner?.signal.aborted).toBe(true));
    expect(getDatabaseEngineSelection()?.postgres?.ownerLock).toBeUndefined();
    expect(String(owner?.signal.reason)).toMatch(/PostgreSQL Gateway ownership was lost/);
    expect(() => queued?.assertCurrent()).toThrow(/PostgreSQL Gateway ownership was lost/);
    expect(() => former.lock.assertCurrent()).toThrow(/PostgreSQL Gateway ownership was lost/);
    expect(() => captureGatewayStateOwner(former.databasePath)).toThrow(
      /PostgreSQL Gateway ownership was lost/,
    );
    await expect(
      captureStateDatabaseAccess(former.databasePath).then((access) => access.prepareAccess()),
    ).rejects.toThrow(/PostgreSQL Gateway ownership was lost/);

    await acquireOnHost("gateway");
    expect(await ownerBackends(schemaPrefix)).toHaveLength(1);
  });

  it("reports loss when the network goes silent, from the next heartbeat", async () => {
    const target = new URL(connection!);
    const host = target.searchParams.get("host") ?? target.hostname;
    const port = Number(target.port || 5432);
    const upstream = host.startsWith("/")
      ? { path: path.join(host, `.s.PGSQL.${port}`) }
      : { port, host };
    let silent = false;
    const proxy = net.createServer((inbound) => {
      const outbound = net.connect(upstream);
      inbound.on("data", (chunk) => {
        if (!silent) {
          outbound.write(chunk);
        }
      });
      outbound.on("data", (chunk) => {
        if (!silent) {
          inbound.write(chunk);
        }
      });
      inbound.on("error", () => outbound.destroy());
      outbound.on("error", () => inbound.destroy());
      cleanup.push(async () => {
        inbound.destroy();
        outbound.destroy();
      });
    });
    await new Promise<void>((resolve) => {
      proxy.listen(0, "127.0.0.1", resolve);
    });
    cleanup.push(
      () =>
        new Promise((resolve) => {
          proxy.close(resolve);
        }),
    );
    const address = proxy.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected a TCP listener");
    }
    target.searchParams.delete("host");
    target.host = `127.0.0.1:${address.port}`;
    install({ connection: target.toString(), ownership: "installation" });
    const onLost = vi.fn();

    const owner = await acquireConfiguredGatewayPostgresOwner({
      onContention() {},
      onLost,
      heartbeatMs: 100,
      timeoutMs: 2_000,
    });
    cleanup.push(async () => owner?.release());
    silent = true;

    await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1), { timeout: 6_000 });
    expect(String(onLost.mock.calls[0]?.[0])).toMatch(/heartbeat failed: Query read timeout/);
  });

  it("refuses a cold CLI owner whose configured engine is resolved after its lock", async () => {
    const schemaPrefix = install({ connection: connection!, ownership: "installation" });
    const gateway = await acquireOnHost("gateway");
    resetDatabaseEngineSelectionForTest();
    const stateDir = tempDirs.make("gateway-pg-owner-cli-");
    const configPath = path.join(stateDir, "openclaw.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        database: {
          engine: "postgres",
          postgres: { connection, schemaPrefix, ownership: "installation" },
        },
      }),
    );
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    const runLocal = vi.fn(async () => "ran");
    const runCli = () =>
      runWithLocalStateOwner({
        method: "config.set",
        params: {},
        target: "config",
        databaseEngine: "configured",
        runLocal,
      });

    await expect(runCli()).rejects.toThrow(
      new RegExp(`busy at PostgreSQL schema prefix ${schemaPrefix}`),
    );
    expect(runLocal).not.toHaveBeenCalled();
    expect(await ownerBackends(schemaPrefix)).toHaveLength(1);

    await gateway.lock.release();
    runLocal.mockImplementation(async () => {
      expect(await ownerBackends(schemaPrefix)).toHaveLength(1);
      return "ran";
    });
    await expect(runCli()).resolves.toBe("ran");
    await vi.waitFor(async () => expect(await ownerBackends(schemaPrefix)).toHaveLength(0));
  });

  it("keeps PostgreSQL custody while a retained lease keeps the process owner", async () => {
    const schemaPrefix = install({ connection: connection!, ownership: "installation" });
    const former = await acquireOnHost("gateway");
    const retained = tryBorrowGatewayStateOwner(former.databasePath);

    await former.lock.release();
    retained?.assertCurrent();
    expect(await ownerBackends(schemaPrefix)).toHaveLength(1);
    await expect(acquireOnHost("gateway")).rejects.toThrow(/busy at PostgreSQL schema prefix/);

    retained?.release();
    await vi.waitFor(async () => expect(await ownerBackends(schemaPrefix)).toHaveLength(0));
    await acquireOnHost("gateway");
  });

  it("leaves the default mode on per-state-dir file ownership", async () => {
    const schemaPrefix = install({ connection: connection! });

    await acquireOnHost();
    await acquireOnHost();

    expect(await ownerBackends(schemaPrefix)).toHaveLength(0);
  });
});
