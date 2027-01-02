import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveGatewayLockDir } from "../config/paths.js";
import * as pidAlive from "../shared/pid-alive.js";
import { stateNativeProcessEntrypoints } from "../state/native-process-runtime.test-support.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { readProcessInstance } from "./current-process-instance.js";
import * as lockPayload from "./gateway-lock-payload.js";
import {
  classifyGatewayLockProcessNamespace,
  readGatewayLockProcessEvidence,
} from "./gateway-lock-recovery-namespace.js";
import { acquireGatewayLock } from "./gateway-lock.js";
import { readGatewayOwnerLease } from "./gateway-owner-lease.js";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseMaintenanceScopeError,
  StateDatabaseOfflineMaintenanceError,
  withPersistedStateOwnerInspection,
} from "./gateway-state-owner-record.js";
import {
  acquireGatewayStateOwner,
  acquireStateDatabaseSchemaLease,
  assertStateDatabaseAccessAllowed,
  assertStateDatabaseReadAllowed,
  captureGatewayStateOwner,
  captureStateDatabaseAccess,
  GatewayStateOwnerContentionError,
  getStateDatabaseSchemaLease,
  hasActiveGatewayStateOwner,
  resolveGatewayStateOwnerPath,
  tryAcquireGatewayStateOwner,
  tryBorrowGatewayStateOwner,
  withStateDatabaseColdAdmission,
} from "./gateway-state-owner.js";
import * as nodeSqlite from "./node-sqlite.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { createCpuTrackedWorker } from "./worker-cpu.js";

function gatewayOwner(databasePath: string, root: string) {
  return retain(
    acquireGatewayStateOwner({
      databasePath,
      payload: { ...ownerPayload(root), role: "gateway" },
    }),
  );
}

function ownerPayload(root: string, pid = process.pid) {
  return {
    pid,
    createdAt: new Date().toISOString(),
    configPath: path.join(root, "openclaw.json"),
    processNamespace: lockPayload.readGatewayLockProcessNamespace(),
  };
}

function markerPath(databasePath: string) {
  const seed = acquireGatewayStateOwner({ databasePath });
  seed.release();
  return seed.path;
}

const projectionPath = (root: string) =>
  path.join(resolveGatewayLockDir(root), "gateway.state.lock");
const readRecord = (pathname: string): unknown => JSON.parse(fs.readFileSync(pathname, "utf8"));
const cleanups: Array<() => void | Promise<void>> = [];
const directories = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const release of cleanups.splice(0).toReversed()) {
      await release();
    }
    closeOpenClawStateDatabaseForTest();
    cleanup();
  }),
);
function retain<T extends { release(): void | Promise<void> }>(lease: T | null | undefined): T {
  if (!lease) {
    throw new Error("Expected retained ownership");
  }
  cleanups.push(() => lease.release());
  return lease;
}
function schemaLease(
  pathname = databasePath,
  options?: Parameters<typeof acquireStateDatabaseSchemaLease>[1],
) {
  return retain(acquireStateDatabaseSchemaLease(pathname, options));
}
let root: string;
let databasePath: string;
beforeEach(() => {
  root = directories.make("openclaw-state-owner-");
  databasePath = path.join(root, "state", "openclaw.sqlite");
});
function expectExistence(present: boolean, ...paths: string[]) {
  expect(paths.map((pathname) => fs.existsSync(pathname))).toEqual(paths.map(() => present));
}

describe("Gateway state ownership", () => {
  it("recognizes its own maintenance record without OS boot evidence and still refuses a colliding one", async () => {
    const worker = createCpuTrackedWorker(
      new URL("./gateway-state-owner.process-instance.worker.test-support.mjs", import.meta.url),
      { execArgv: [], workerData: { sourceLoaderUrl: import.meta.resolve("tsx/esm/api") } },
    );
    const checkFromWorker = async (ownerPath: string) => {
      const reply = once(worker, "message");
      worker.postMessage({ databasePath, ownerPath }, []);
      return (await reply)[0];
    };
    const options = { env: { OPENCLAW_STATE_DIR: root } };
    try {
      // The worker already has its environment snapshot when the owner
      // first tries to open an existing database without boot evidence.
      databasePath = openOpenClawStateDatabase(options).path;
      closeOpenClawStateDatabaseForTest();
      vi.spyOn(lockPayload, "readGatewayLockProcessNamespace").mockReturnValue(null);
      const lease = retain(
        await acquireGatewayLock({
          ...options,
          allowInTests: true,
          role: "sqlite-maintenance",
          timeoutMs: 0,
          lockDir: path.join(root, "custom-locks"),
        }),
      );
      expect(readRecord(lease.lockPath)).toMatchObject({
        role: "sqlite-maintenance",
        pid: process.pid,
        processNamespace: null,
        processInstance: readProcessInstance(),
      });
      await expect(checkFromWorker(lease.lockPath)).resolves.toEqual({ allowed: true });
      expect(() => assertStateDatabaseAccessAllowed(databasePath)).toThrow(
        StateDatabaseMaintenanceScopeError,
      );
      lease.run(() => {
        expect(openOpenClawStateDatabase(options).path).toBe(databasePath);
        closeOpenClawStateDatabaseForTest();
      });
      await lease.release();

      const pathname = lease.lockPath;
      cleanups.push(() => fs.rmSync(pathname, { force: true }));
      for (const processInstance of ["another-process", undefined]) {
        fs.writeFileSync(
          pathname,
          JSON.stringify({
            ...ownerPayload(root),
            processNamespace: null,
            role: "sqlite-maintenance",
            processInstance,
          }),
        );
        await expect(checkFromWorker(pathname)).resolves.toMatchObject({
          allowed: false,
          message: expect.stringContaining("offline maintenance"),
        });
        expect(() => assertStateDatabaseAccessAllowed(databasePath)).toThrow(
          StateDatabaseOfflineMaintenanceError,
        );
      }
    } finally {
      await worker.terminate();
    }
  });

  it("checks captured process custody without lock polling and rejects successors", async () => {
    const owner = gatewayOwner(databasePath, root);
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    fs.writeFileSync(databasePath, "synthetic database");
    const captured = captureGatewayStateOwner(databasePath)!;
    const realpath = vi.spyOn(fs.realpathSync, "native");
    const stat = vi.spyOn(fs, "lstatSync");
    const open = vi.spyOn(fs, "openSync");
    captured.assertCurrent();
    owner.assertCurrent();
    (await captured.prepareAccess())();
    expect(realpath.mock.calls.filter(([pathname]) => pathname === databasePath)).toHaveLength(1);
    expect(stat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    stat.mockRestore();
    open.mockRestore();
    realpath.mockRestore();
    owner.release();
    gatewayOwner(databasePath, root);
    expect(() => captured.assertCurrent()).toThrow();
    await expect(
      captured.prepareAccess().then((assertCurrent) => assertCurrent()),
    ).rejects.toThrow();
  });

  it.skipIf(process.platform === "win32")("rejects a retargeted captured owner alias", () => {
    gatewayOwner(databasePath, root);
    const alias = path.join(directories.make("openclaw-owner-alias-"), "root");
    fs.symlinkSync(root, alias);
    const captured = captureGatewayStateOwner(path.join(alias, "state", "openclaw.sqlite"))!;
    const otherRoot = directories.make("openclaw-owner-successor-");
    gatewayOwner(path.join(otherRoot, "state", "openclaw.sqlite"), otherRoot);
    expect(() => captured.assertCurrent(databasePath)).not.toThrow();
    expect(() => captured.assertCurrent(path.join(otherRoot, "state", "openclaw.sqlite"))).toThrow(
      GatewayStateOwnerContentionError,
    );
    fs.unlinkSync(alias);
    fs.symlinkSync(otherRoot, alias);
    expect(() => captured.assertCurrent()).toThrow(GatewayStateOwnerContentionError);
  });

  it.skipIf(process.platform === "win32")(
    "acquires Gateway ownership on healthy state storage when system tmp is exhausted",
    async () => {
      const systemTmp = fs.realpathSync("/tmp");
      const open = fs.openSync.bind(fs);
      vi.spyOn(fs, "openSync").mockImplementation((pathname, flags, mode) => {
        if (
          typeof pathname === "string" &&
          path.dirname(path.dirname(pathname)) === systemTmp &&
          path.basename(path.dirname(pathname)).startsWith("openclaw-state-owners") &&
          typeof flags === "number" &&
          (flags & fs.constants.O_CREAT) !== 0
        ) {
          throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
        }
        return open(pathname, flags, mode);
      });
      const owner = retain(
        await acquireGatewayLock({
          allowInTests: true,
          env: { OPENCLAW_STATE_DIR: root },
          timeoutMs: 0,
        }),
      );
      owner.assertCurrent();
      expect(path.relative(fs.realpathSync(root), owner.lockPath)).not.toMatch(/^\.\./u);
      expect(tryAcquireGatewayStateOwner(path.join(root, "state", "openclaw.sqlite"))).toBeNull();
    },
  );

  it.each(["after native open", "partial publication", "publication becomes maintenance"] as const)(
    "joins a transient schema owner for a created but uninitialized database: %s",
    async (arrival) => {
      databasePath = path.join(root, "openclaw.sqlite");
      fs.writeFileSync(databasePath, "");
      const databaseLocation = path.toNamespacedPath(fs.realpathSync(databasePath));
      const marker = markerPath(databasePath);
      cleanups.push(() => fs.rmSync(marker, { force: true }));
      const payload = {
        ...ownerPayload(root, process.ppid),
        ownerId: "foreign-schema-fixture",
        role: "sqlite-maintenance",
        stateOwnerKind: "schema",
      };
      const publishMarker = () => fs.writeFileSync(marker, JSON.stringify(payload));
      const publishing = arrival !== "after native open";
      const becomesMaintenance = arrival === "publication becomes maintenance";
      const native = nodeSqlite.openNodeSqliteDatabase;
      let intercepted = false;
      vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation((...args) => {
        const database = native(...args);
        const location = database.location();
        if (
          arrival === "after native open" &&
          location !== null &&
          path.toNamespacedPath(location) === databaseLocation &&
          !intercepted
        ) {
          intercepted = true;
          publishMarker();
        }
        return database;
      });
      if (publishing) {
        fs.writeFileSync(marker, '{"pid":');
      }
      let waits = 0;
      const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => {
        waits += 1;
        expect(fs.statSync(databasePath).size).toBe(0);
        if (becomesMaintenance) {
          const { stateOwnerKind: _schema, ...maintenance } = payload;
          fs.writeFileSync(marker, JSON.stringify(maintenance));
        } else if (publishing && waits === 1) {
          publishMarker();
        } else {
          fs.unlinkSync(marker);
        }
        return "ok";
      });
      if (becomesMaintenance) {
        expect(() => openOpenClawStateDatabase({ path: databasePath })).toThrow(
          "offline maintenance",
        );
        expect(fs.statSync(databasePath).size).toBe(0);
      } else {
        const database = openOpenClawStateDatabase({ path: databasePath });
        expect(
          database.db.prepare("SELECT role FROM schema_meta WHERE meta_key = 'primary'").get(),
        ).toEqual({ role: "global" });
        expect(database.db.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(5_000);
      }
      expect(wait).toHaveBeenCalledTimes(publishing && !becomesMaintenance ? 2 : 1);
    },
  );

  it.each(["incomplete publication", "persistent malformed publication"] as const)(
    "keeps one cold-open budget across %s and never waits on its own PID",
    async (observation) => {
      databasePath = path.join(root, "openclaw.sqlite");
      const marker = markerPath(databasePath);
      cleanups.push(() => fs.rmSync(marker, { force: true }));
      let owner = 0;
      const publish = (pid: number) =>
        fs.writeFileSync(
          marker,
          JSON.stringify({
            ...ownerPayload(root, pid),
            ownerId: `schema-fixture-${owner++}`,
            role: "sqlite-maintenance",
            stateOwnerKind: "schema",
          }),
        );
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const wait = vi
        .spyOn(Atomics, "wait")
        .mockImplementation((_array, _index, _value, timeout) => {
          now += timeout ?? 0;
          if (observation !== "persistent malformed publication") {
            publish(process.ppid);
          }
          return "timed-out";
        });
      const open = vi.fn();
      fs.writeFileSync(marker, '{"pid":');
      expect(() =>
        withStateDatabaseColdAdmission({ databasePath, busyTimeoutMs: 25 }, open),
      ).toThrow(
        observation === "persistent malformed publication"
          ? "could not be verified"
          : "schema lock",
      );
      expect(now).toBe(25);
      expect(open).not.toHaveBeenCalled();
      wait.mockClear();
      publish(process.pid);
      expect(() =>
        withStateDatabaseColdAdmission({ databasePath, busyTimeoutMs: 25 }, open),
      ).toThrow(StateDatabaseMaintenanceScopeError);
      expect(wait).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("reuses worker-verified custody for the first retained read without host filesystem probes", async () => {
    gatewayOwner(databasePath, root);
    const realpath = vi.spyOn(fs.realpathSync, "native");
    const access = await captureStateDatabaseAccess(databasePath);
    expect(realpath).not.toHaveBeenCalled();
    await access.prepareAccess();
    const stat = vi.spyOn(fs, "lstatSync");
    access.assertReadAllowed();
    expect(stat).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "keeps worker-verified custody bound to the captured target after an alias changes",
    async () => {
      gatewayOwner(databasePath, root);
      const otherRoot = directories.make("openclaw-state-owner-other-");
      const otherPath = path.join(otherRoot, "state", "openclaw.sqlite");
      schemaLease(otherPath);
      const alias = path.join(directories.make("openclaw-state-owner-alias-"), "root");
      fs.symlinkSync(root, alias);
      const aliasPath = path.join(alias, "state", "openclaw.sqlite");
      const access = await captureStateDatabaseAccess(aliasPath);
      fs.unlinkSync(alias);
      fs.symlinkSync(otherRoot, alias);
      await access.prepareAccess();
      access.assertReadAllowed();
      expect(() => assertStateDatabaseReadAllowed(aliasPath)).toThrow(
        StateDatabaseMaintenanceScopeError,
      );
    },
  );

  it("retains accepted nested maintenance after the root stops lending", async () => {
    const owner = gatewayOwner(databasePath, root);
    const accepted = retain(tryBorrowGatewayStateOwner(databasePath));
    const access = await captureStateDatabaseAccess(databasePath);
    const retained = { schemaLease: accepted };
    const prepared = await access.prepareAccess(retained);
    const projection = projectionPath(root);
    assertStateDatabaseAccessAllowed(databasePath);
    expect(tryAcquireGatewayStateOwner(databasePath)).toBeNull();
    expect(hasActiveGatewayStateOwner(databasePath)).toBe(true);
    owner.release();
    expect(hasActiveGatewayStateOwner(databasePath)).toBe(false);
    expect(() => owner.assertCurrent()).toThrow("no longer current");
    accepted.assertCurrent();
    accepted.assertDatabaseAccess(databasePath);
    prepared();
    const settling = await access.prepareAccess(retained);
    settling();
    await expect(access.prepareAccess()).rejects.toThrow();
    expect(() => assertStateDatabaseAccessAllowed(databasePath)).toThrow();
    accepted.run(() => assertStateDatabaseAccessAllowed(databasePath));
    expectExistence(true, owner.path, projection);
    expect(() => acquireStateDatabaseSchemaLease(databasePath)).toThrow(
      GatewayStateOwnerContentionError,
    );
    owner.release();
    accepted.release();
    expect(prepared).toThrow();
    expect(settling).toThrow();
    expectExistence(false, resolveGatewayStateOwnerPath(databasePath), projection, databasePath);
    const next = acquireGatewayStateOwner({ databasePath });
    next.release();
    expect(fs.existsSync(next.path)).toBe(false);
  });

  it("retains the Gateway's exact projection through root release and retries failed cleanup", async () => {
    const gateway = retain(
      await acquireGatewayLock({
        allowInTests: true,
        timeoutMs: 0,
        env: { OPENCLAW_STATE_DIR: root },
        lockDir: path.join(root, "custom-locks"),
      }),
    );
    const schema = schemaLease();
    const prepared = await (
      await captureStateDatabaseAccess(databasePath)
    ).prepareAccess({
      schemaLease: schema,
    });
    const projection = fs.readFileSync(gateway.stateLockPath);
    await gateway.release();
    prepared();
    schema.assertCurrent();
    expect(fs.readFileSync(gateway.stateLockPath)).toEqual(projection);
    expectExistence(false, projectionPath(root));
    const rm = fs.rmSync.bind(fs);
    const failure = new Error("controlled projection cleanup failure");
    const remove = vi.spyOn(fs, "rmSync").mockImplementation((pathname, options) => {
      if (pathname === gateway.stateLockPath) {
        throw failure;
      }
      rm(pathname, options);
    });
    try {
      expect(() => schema.release()).toThrow(failure);
      expectExistence(true, gateway.lockPath, gateway.stateLockPath);
      expect(tryAcquireGatewayStateOwner(databasePath)).toBeNull();
    } finally {
      remove.mockRestore();
    }
    schema.release();
    expectExistence(false, gateway.lockPath, gateway.stateLockPath);
  });

  it.each(["owner", "projection"] as const)(
    "refuses schema loans after replacing the %s",
    async (kind) => {
      const lease = kind === "owner" ? gatewayOwner(databasePath, root) : schemaLease();
      const replacedPath = kind === "owner" ? lease.path : projectionPath(root);
      const original = kind === "owner" ? fs.readFileSync(replacedPath) : undefined;
      const retainedAccess = await captureStateDatabaseAccess(databasePath);
      const replace = async () => {
        fs.writeFileSync(replacedPath, "replacement");
        if (kind === "owner") {
          await expect(retainedAccess.prepareAccess()).rejects.toThrow(
            /lock (?:was )?removed(?:\/| or )replaced; restart the Gateway/u,
          );
          expect(() => assertStateDatabaseReadAllowed(databasePath)).toThrow(
            /lock (?:was )?removed(?:\/| or )replaced; restart the Gateway\.$/u,
          );
          expect(() => assertStateDatabaseAccessAllowed(databasePath)).toThrow(
            /lock (?:was )?removed(?:\/| or )replaced; restart the Gateway/u,
          );
        }
        expect(() => lease.assertCurrent()).toThrow(/no longer current|removed or replaced/u);
        expect(() => acquireStateDatabaseSchemaLease(databasePath)).toThrow(
          kind === "owner" ? GatewayStateOwnerContentionError : "no longer current",
        );
      };
      try {
        if (kind === "projection") {
          await lease.run(replace);
        } else {
          await replace();
          await expect(retainedAccess.prepareAccess()).rejects.toThrow(
            /lock (?:was )?removed(?:\/| or )replaced; restart the Gateway/u,
          );
        }
      } finally {
        if (original) {
          fs.writeFileSync(replacedPath, original);
        }
      }
      lease.release();
      if (kind === "projection") {
        expect(fs.readFileSync(replacedPath, "utf8")).toBe("replacement");
        expect(fs.existsSync(lease.path)).toBe(false);
      }
    },
  );

  it("blocks a foreign ordinary writer while a standalone schema lease owns state", async () => {
    const options = { env: { OPENCLAW_STATE_DIR: root } };
    databasePath = openOpenClawStateDatabase(options).path;
    closeOpenClawStateDatabaseForTest();
    const schema = schemaLease();
    try {
      schema.run(() =>
        runOpenClawStateWriteTransaction(({ db }) => {
          db.prepare(
            "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)",
          ).run("schema-owner-proof", "true", 1);
        }, options),
      );
      const stateUrl = resolveRuntimeWorkerUrl(stateNativeProcessEntrypoints.stateDatabase);
      const child = await runNodeScript(
        (workerArgv) => [
          ...workerArgv(stateUrl).slice(0, -1),
          "--input-type=module",
          "--eval",
          `import { runOpenClawStateWriteTransaction, closeOpenClawStateDatabaseForTest } from ${JSON.stringify(stateUrl.href)};
          try {
            runOpenClawStateWriteTransaction(({ db }) => {
              db.prepare("INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)").run("foreign-schema-intrusion", "true", 2);
            });
            process.stdout.write(JSON.stringify({ committed: true }));
          } catch (error) {
            process.stdout.write(JSON.stringify({ refused: error.message }));
          } finally {
            closeOpenClawStateDatabaseForTest();
          }`,
        ],
        { ...process.env, OPENCLAW_STATE_DIR: root },
        30_000,
      );
      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual({
        refused: expect.stringContaining(
          `schema lock held by sqlite-maintenance process ${process.pid}`,
        ),
      });
      expect(readRecord(schema.path)).toMatchObject({
        role: "sqlite-maintenance",
      });
      expect(readRecord(projectionPath(root))).toMatchObject({
        role: "agent-embedded",
      });
      expect(() => openOpenClawStateDatabase(options)).toThrow(StateDatabaseMaintenanceScopeError);
      schema.run(() => {
        expect(
          openOpenClawStateDatabase(options)
            .db.prepare(
              "SELECT state_key FROM config_machine_state WHERE state_key IN ('schema-owner-proof', 'foreign-schema-intrusion') ORDER BY state_key",
            )
            .all(),
        ).toEqual([{ state_key: "schema-owner-proof" }]);
      });
    } finally {
      schema.run(() => closeOpenClawStateDatabaseForTest());
      schema.release();
    }
    expect(() => openOpenClawStateDatabase(options)).not.toThrow();
    closeOpenClawStateDatabaseForTest();
  });

  it("shares actual transient schema custody until the final same-process borrower settles", async () => {
    const stateDir = path.join(root, "absent");
    databasePath = path.join(stateDir, "state", "openclaw.sqlite");
    const first = schemaLease();
    first.assertCurrent();
    expect(hasActiveGatewayStateOwner(databasePath)).toBe(false);
    expect(tryAcquireGatewayStateOwner(databasePath)).toBeNull();
    expectExistence(false, `${first.path}.sqlite`, databasePath);
    expect(readRecord(projectionPath(stateDir))).toMatchObject({ role: "agent-embedded" });
    const second = first.run(() => schemaLease());
    first.release();
    second.assertCurrent();
    expectExistence(true, projectionPath(stateDir), second.path);
    expect(hasActiveGatewayStateOwner(databasePath)).toBe(false);
    const third = second.run(() => acquireStateDatabaseSchemaLease(databasePath));
    third.release();
    expect(tryAcquireGatewayStateOwner(databasePath)).toBeNull();
    first.release();
    second.release();
    expectExistence(false, first.path, stateDir);
    expect(fs.existsSync(root)).toBe(true);
    acquireGatewayStateOwner({ databasePath }).release();
  });

  it.each([false, true])("retains async schema scope through rejection=%s", async (reject) => {
    const lease = schemaLease();
    const failure = new Error("controlled schema preparation failure");
    let inspectEscaped = () => getStateDatabaseSchemaLease(databasePath);
    const operation = lease.run(async () => {
      const inScope = AsyncLocalStorage.snapshot();
      inspectEscaped = () => inScope(() => getStateDatabaseSchemaLease(databasePath));
      await Promise.resolve();
      expect(inspectEscaped()).toBe(lease);
      assertStateDatabaseAccessAllowed(databasePath);
      if (reject) {
        throw failure;
      }
      return "prepared";
    });
    if (reject) {
      await expect(operation).rejects.toBe(failure);
    } else {
      await expect(operation).resolves.toBe("prepared");
    }
    expect(inspectEscaped).toThrow("State schema maintenance scope is no longer current");
    lease.run(() => assertStateDatabaseAccessAllowed(databasePath));
  });

  it.skipIf(process.platform === "win32").each([undefined, 0])(
    "acquires schema custody after shared lock directory removal with budget %s",
    async (busyTimeoutMs) => {
      const stateDir = path.join(fs.realpathSync(root), "absent");
      const firstPath = path.join(stateDir, "state", "first.sqlite");
      const secondPath = path.join(stateDir, "state", "second.sqlite");
      const first = schemaLease(firstPath);
      const secondLock = resolveGatewayStateOwnerPath(secondPath);
      const directory = path.dirname(secondLock);
      const open = fs.openSync.bind(fs);
      let released = false;
      const release = () => {
        released = true;
        first.release();
        expect(fs.existsSync(directory)).toBe(false);
      };
      vi.spyOn(fs, "openSync").mockImplementation((pathname, flags, mode) => {
        if (
          path.dirname(String(pathname)) === directory &&
          typeof flags === "number" &&
          (flags & fs.constants.O_EXCL) !== 0 &&
          !released
        ) {
          release();
        }
        return open(pathname, flags, mode);
      });
      const second = schemaLease(secondPath, { busyTimeoutMs });
      expect(released).toBe(true);
      second.assertCurrent();
      second.run(() => assertStateDatabaseAccessAllowed(secondPath));
      expect(tryAcquireGatewayStateOwner(secondPath)).toBeNull();
      expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
      first.release();
      second.release();
      expectExistence(false, directory, stateDir);
    },
  );

  it("retries owned-directory cleanup after releasing the final physical lock", async () => {
    const stateDir = path.join(fs.realpathSync(root), "absent");
    databasePath = path.join(stateDir, "state", "openclaw.sqlite");
    const lease = schemaLease();
    const directory = resolveGatewayLockDir(stateDir);
    const rmdir = fs.rmdirSync.bind(fs);
    const failure = new Error("controlled directory cleanup failure");
    const remove = vi.spyOn(fs, "rmdirSync").mockImplementation((pathname) => {
      if (pathname === directory) {
        throw failure;
      }
      rmdir(pathname);
    });
    try {
      expect(() => lease.release()).toThrow(failure);
      expectExistence(false, lease.path, path.join(directory, "gateway.state.lock"));
      expect(fs.existsSync(directory)).toBe(true);
    } finally {
      remove.mockRestore();
      lease.release();
    }
    expect(fs.existsSync(stateDir)).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
  });

  it.each(["published", "replaced"])(
    "preserves %s projection directories during cleanup",
    async (kind) => {
      const stateDir = path.join(fs.realpathSync(root), "absent");
      databasePath = path.join(stateDir, "state", "openclaw.sqlite");
      const lease = schemaLease();
      const directory = resolveGatewayLockDir(stateDir);
      const sentinel = path.join(directory, "published.txt");
      if (kind === "published") {
        fs.writeFileSync(sentinel, "published");
      }
      const remove = fs.rmSync.bind(fs);
      const replacement =
        kind === "replaced"
          ? vi.spyOn(fs, "rmSync").mockImplementation((pathname, options) => {
              remove(pathname, options);
              if (pathname === path.join(directory, "gateway.state.lock")) {
                fs.renameSync(directory, directory + ".original");
                fs.mkdirSync(directory);
              }
            })
          : undefined;
      lease.release();
      expect(fs.existsSync(directory)).toBe(true);
      if (kind === "published") {
        expect(fs.readFileSync(sentinel, "utf8")).toBe("published");
      } else {
        expect(fs.readdirSync(directory)).toEqual([]);
      }
      replacement?.mockRestore();
    },
  );

  it.each(["missing", "null", "foreign"] as const)(
    "defers unverifiable maintenance without reclaiming its owner: %s namespace",
    async (kind) => {
      const pathname = markerPath(databasePath);
      const record = {
        ...ownerPayload(root),
        processNamespace:
          kind === "missing"
            ? undefined
            : kind === "null"
              ? null
              : {
                  platform: "linux",
                  identity: "11111111-1111-1111-1111-111111111111",
                  host: "foreign-host",
                  pidNsInode: "1",
                },
      };
      try {
        for (const role of ["gateway", "agent-embedded", "sqlite-maintenance"] as const) {
          const raw = JSON.stringify({ ...record, role });
          fs.writeFileSync(pathname, raw);
          if (role === "sqlite-maintenance") {
            expect(() => assertStateDatabaseAccessAllowed(databasePath)).toThrow(
              StateDatabaseOfflineMaintenanceError,
            );
            fs.writeFileSync(
              pathname,
              JSON.stringify({ ...record, role, stateOwnerKind: "schema" }),
            );
            expect(() => assertStateDatabaseAccessAllowed(databasePath)).toThrow(
              StateDatabaseAdmissionPendingError,
            );
            fs.writeFileSync(pathname, raw);
          } else {
            expect(() => assertStateDatabaseAccessAllowed(databasePath)).not.toThrow();
          }
          expect(() => acquireGatewayStateOwner({ databasePath })).toThrow(
            lockPayload.GatewayLockNamespaceError,
          );
          expect(() =>
            readGatewayOwnerLease({ env: { OPENCLAW_STATE_DIR: root }, current: true }),
          ).not.toThrow();
          expect(fs.readFileSync(pathname, "utf8")).toBe(raw);
        }
      } finally {
        fs.rmSync(pathname, { force: true });
      }
    },
  );

  it("only uses process identity for a failed boot probe at the current PID", () => {
    const owner = { pid: process.pid, processInstance: readProcessInstance() };
    expect(classifyGatewayLockProcessNamespace(owner)).toBe("unknown");
    expect(
      classifyGatewayLockProcessNamespace({
        ...owner,
        pid: process.pid + 1,
        processNamespace: null,
      }),
    ).toBe("unknown");
    expect(classifyGatewayLockProcessNamespace({ ...owner, processNamespace: null })).toBe("same");
    const foreign = lockPayload.GatewayProcessNamespaceSchema.parse(
      process.platform === "darwin"
        ? { platform: "win32", host: "other-host" }
        : {
            platform: "darwin",
            host: "other-host",
            identity: "11111111-1111-1111-1111-111111111111",
          },
    );
    expect(classifyGatewayLockProcessNamespace({ ...owner, processNamespace: foreign })).toBe(
      "unknown",
    );
    vi.spyOn(lockPayload, "readGatewayLockProcessNamespace").mockReturnValue(foreign);
    expect(readGatewayLockProcessEvidence().processInstance).toBeUndefined();
  });

  it.each(["exited", "unverified"] as const)(
    "keeps a changing owner observation bounded until death is proven: %s",
    (state) => {
      const pathname = markerPath(databasePath);
      const raw = JSON.stringify({
        ...ownerPayload(root, process.ppid),
        role: "sqlite-maintenance",
        stateOwnerKind: "schema",
      });
      fs.writeFileSync(pathname, raw);
      cleanups.push(() => fs.rmSync(pathname, { force: true }));
      vi.spyOn(pidAlive, "isPidDefinitelyDead")
        .mockReturnValueOnce(false)
        .mockReturnValue(state === "exited");
      vi.spyOn(pidAlive, "isPidAlive").mockReturnValue(false);
      const admitted = vi.fn();
      const open = () =>
        withStateDatabaseColdAdmission(
          { databasePath, busyTimeoutMs: state === "exited" ? 100 : 0 },
          admitted,
        );
      if (state === "exited") {
        expect(open).not.toThrow();
        expect(admitted).toHaveBeenCalledOnce();
      } else {
        expect(open).toThrow(StateDatabaseAdmissionPendingError);
        expect(admitted).not.toHaveBeenCalled();
      }
      expect(fs.readFileSync(pathname, "utf8")).toBe(raw);
    },
  );

  it.each(["foreign", "matching PID", "dead PID"] as const)(
    "checks %s persisted ownership without borrowing its authority",
    async (kind) => {
      const owner = acquireGatewayStateOwner({ databasePath });
      const pathname = owner.path;
      const original = fs.readFileSync(pathname);
      owner.release();
      const deadPid = process.pid + 1;
      const record = ownerPayload(root, kind === "dead PID" ? deadPid : process.ppid);
      const isDead = pidAlive.isPidDefinitelyDead;
      const death = vi
        .spyOn(pidAlive, "isPidDefinitelyDead")
        .mockImplementation((pid) => (kind === "dead PID" && pid === deadPid) || isDead(pid));
      try {
        if (kind === "matching PID") {
          fs.writeFileSync(pathname, original);
          expect(() => assertStateDatabaseAccessAllowed(databasePath)).toThrow(
            StateDatabaseMaintenanceScopeError,
          );
          expect(() => acquireStateDatabaseSchemaLease(databasePath)).toThrow(
            GatewayStateOwnerContentionError,
          );
        } else if (kind === "dead PID") {
          const raw = JSON.stringify({ ...record, startTime: 111, role: "sqlite-maintenance" });
          fs.writeFileSync(pathname, raw);
          const start = vi.spyOn(pidAlive, "getFileLockProcessStartTime");
          await withPersistedStateOwnerInspection(async () => {
            assertStateDatabaseAccessAllowed(databasePath);
            await Promise.resolve();
            assertStateDatabaseAccessAllowed(databasePath);
            expect(fs.readFileSync(pathname, "utf8")).toBe(raw);
            expect(death).toHaveBeenCalledTimes(1);
            await withPersistedStateOwnerInspection(async () =>
              assertStateDatabaseAccessAllowed(databasePath),
            );
            assertStateDatabaseAccessAllowed(databasePath);
            expect(death).toHaveBeenCalledTimes(2);
            expect(start).not.toHaveBeenCalled();
            death.mockReturnValue(false);
            fs.writeFileSync(
              pathname,
              JSON.stringify({ ...record, ownerId: "successor", role: "sqlite-maintenance" }),
            );
            expect(() => assertStateDatabaseAccessAllowed(databasePath)).toThrow();
          });
          death.mockImplementation((pid) => pid === deadPid || isDead(pid));
          start.mockRestore();
          fs.writeFileSync(pathname, raw);
          const recovered = acquireGatewayStateOwner({ databasePath });
          recovered.release();
        } else {
          for (const role of [undefined, "gateway", "agent-embedded"] as const) {
            fs.writeFileSync(pathname, JSON.stringify({ ...record, role }));
            expect(() => assertStateDatabaseAccessAllowed(databasePath)).not.toThrow();
          }
          for (const role of ["sqlite-maintenance", "skill-workshop-apply"] as const) {
            fs.writeFileSync(pathname, JSON.stringify({ ...record, role }));
            expect(() => assertStateDatabaseAccessAllowed(databasePath)).toThrow(
              `offline maintenance by ${role} process ${record.pid}, started ${record.createdAt}; retry when it finishes. For update progress, run \`openclaw update status --json\``,
            );
            expect(() => assertStateDatabaseAccessAllowed(databasePath)).toThrow("let it finish");
          }
          for (const raw of ["{", JSON.stringify({ ...record, role: "unknown" })]) {
            fs.writeFileSync(pathname, raw);
            expect(() => assertStateDatabaseAccessAllowed(databasePath)).toThrow(
              "could not be verified",
            );
          }
        }
      } finally {
        death.mockRestore();
        fs.rmSync(pathname, { force: true });
      }
      expect(() => assertStateDatabaseAccessAllowed(databasePath)).not.toThrow();
    },
  );
});
