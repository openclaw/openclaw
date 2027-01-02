import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel, receiveMessageOnPort, type Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS } from "../../gateway-shutdown-budget.mjs";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createDeferredCore } from "../shared/deferred.js";
import { findOpenFixtureFiles } from "../state/openclaw-state-ownership.test-support.js";
import {
  GATEWAY_OWNER_HEARTBEAT_STALE_MS,
  readGatewayLockProcessNamespace,
} from "./gateway-lock-payload.js";
import { classifyGatewayLockProcessNamespace } from "./gateway-lock-recovery-namespace.js";
import { acquireGatewayLock } from "./gateway-lock.js";
import { startGatewayStateOwnerHeartbeat } from "./gateway-state-owner-heartbeat.js";
import type { GatewayStateOwnerHeartbeatData } from "./gateway-state-owner-heartbeat.runtime.js";
import {
  acquireStateDatabaseSchemaLease,
  captureGatewayStateOwner,
} from "./gateway-state-owner.js";
import { withRuntimeWorkerGeneration } from "./runtime-worker-generation.js";
import * as workerCpu from "./worker-cpu.js";

vi.mock("./gateway-lock-payload.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-lock-payload.js")>()),
  GATEWAY_OWNER_HEARTBEAT_MS: 1_000,
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.resetModules();
});

async function acquireGateway(prefix: string) {
  const root = tempDirs.make(prefix);
  const gateway = await acquireGatewayLock({
    allowInTests: true,
    env: { OPENCLAW_STATE_DIR: root },
    timeoutMs: 0,
  });
  if (!gateway) {
    throw new Error("Expected Gateway custody");
  }
  return { root, gateway };
}

function lockFixture(prefix: string, projection = false) {
  const root = tempDirs.make(prefix);
  const rootPath = path.join(root, "root.lock");
  const projectionPath = path.join(root, "projection.lock");
  const locks = {
    [rootPath]: "root-owner",
    ...(projection ? { [projectionPath]: "projection-owner" } : {}),
  };
  for (const [lockPath, raw] of Object.entries(locks)) {
    fs.writeFileSync(lockPath, raw);
  }
  return { root, rootPath, projectionPath, locks };
}

function observeHeartbeatWorkers(
  fault?:
    | "EIO"
    | "clock origin"
    | "withhold close acknowledgment"
    | SharedArrayBuffer
    | { fixtureStartup: SharedArrayBuffer },
  legacy = false,
) {
  const workers: Worker[] = [];
  const ready: Promise<unknown>[] = [];
  const beats: BigInt64Array<SharedArrayBuffer>[] = [];
  const createWorker = workerCpu.createCpuTrackedWorker;
  vi.spyOn(workerCpu, "createCpuTrackedWorker").mockImplementation((url, options) => {
    const data: unknown = options?.workerData;
    if (!isRecord(data) || !(data.lastBeat instanceof SharedArrayBuffer)) {
      throw new Error("Expected shared heartbeat observation");
    }
    if (legacy) {
      delete data.clock;
    }
    beats.push(new BigInt64Array(data.lastBeat));
    const entry = fault
      ? new URL(
          `data:text/javascript,${encodeURIComponent(`
              import fs from "node:fs";
              import { parentPort, workerData } from "node:worker_threads";
              if (workerData.fixtureStartup) {
                parentPort.postMessage("loading");
                Atomics.wait(new Int32Array(workerData.fixtureStartup), 0, 0);
              } else if (${fault === "withhold close acknowledgment"}) {
                const postMessage = parentPort.postMessage.bind(parentPort);
                parentPort.postMessage = (message, transfer) =>
                  postMessage(message === "closed" ? "close withheld" : message, transfer);
                parentPort.close = () => {};
              } else if (workerData.clockOrigin) {
                const monotonic = process.hrtime.bigint.bind(process.hrtime);
                process.hrtime.bigint = () => monotonic() - 120_000_000_000n;
              } else if (workerData.pause) {
                const pause = new Int32Array(workerData.pause);
                let paused = false;
                for (const name of ["utimesSync", "futimesSync"]) {
                  const touch = fs[name];
                  fs[name] = (...args) => {
                    if (!paused) {
                      paused = true;
                      parentPort.postMessage("paused");
                      Atomics.wait(pause, 0, 0);
                    }
                    return touch(...args);
                  };
                }
              } else {
                fs.futimesSync = () => { throw Object.assign(new Error("synthetic EIO"), { code: "EIO" }); };
              }
              await import(${JSON.stringify(String(url))});
            `)}`,
        )
      : url;
    const worker = createWorker(
      entry,
      fault instanceof SharedArrayBuffer
        ? { ...options, workerData: { ...data, pause: fault, intervalMs: 1 } }
        : fault === "clock origin"
          ? { ...options, workerData: { ...data, clockOrigin: true } }
          : typeof fault === "object"
            ? { ...options, workerData: { ...data, ...fault } }
            : options,
    );
    workers.push(worker);
    ready.push(once(worker, "message"));
    return worker;
  });
  return { workers, ready, beats };
}

it.each([false, true])("keeps custody across worker clock origins (legacy=%s)", async (legacy) => {
  const { workers, ready } = observeHeartbeatWorkers("clock origin", legacy);
  const { gateway } = await acquireGateway("openclaw-owner-clock-origin-");
  try {
    await Promise.all(ready);
    expect(() => gateway.assertCurrent()).not.toThrow();
    expect(workers).toHaveLength(1);
  } finally {
    await gateway.release();
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
});

it("keeps the selected heartbeat generation alive through native retirement", async () => {
  const root = tempDirs.make("openclaw-owner-generation-");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  const lockPath = path.join(root, "root.lock");
  fs.writeFileSync(lockPath, "root-owner");
  const { workers, ready } = observeHeartbeatWorkers();
  let heartbeat: ReturnType<typeof startGatewayStateOwnerHeartbeat> | undefined;
  const markerPath = path.join(root, "selected");
  const release = vi.fn(async () => {
    expect(workers).toHaveLength(1);
    expect(workers[0]?.threadId).toBe(-1);
  });
  try {
    await withRuntimeWorkerGeneration(async (bind) => {
      bind((url) => {
        const retainedPath = path.join(root, `retained${path.extname(fileURLToPath(url))}`);
        fs.writeFileSync(
          retainedPath,
          `
          import fs from "node:fs";
          fs.writeFileSync(${JSON.stringify(markerPath)}, "selected");
          await import(${JSON.stringify(url.href)});
        `,
        );
        return pathToFileURL(retainedPath);
      });
      heartbeat = startGatewayStateOwnerHeartbeat(
        new Set([{ lockPath, verifyStillHeld: () => true }]),
        (error) => {
          throw error;
        },
      );
      await Promise.all(ready);
      expect(fs.readFileSync(markerPath, "utf8")).toBe("selected");
      expect(heartbeat.inspect()).toBeGreaterThan(0);
      await heartbeat.stop();
    }, release);
    expect(release).toHaveBeenCalledOnce();
  } finally {
    await heartbeat?.stop();
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
});

async function startRuntime(
  locks: Record<string, string>,
  timing?: { clock?: "epoch"; seed: bigint },
) {
  if (!vi.isFakeTimers()) {
    vi.useFakeTimers();
  }
  vi.resetModules();
  const { runGatewayStateOwnerHeartbeat } =
    await import("./gateway-state-owner-heartbeat.runtime.js");
  const events = new MessageChannel();
  const parent = new MessageChannel();
  const closed = once(parent.port2, "close");
  const lastBeat = new BigInt64Array(new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT));
  Atomics.store(lastBeat, 0, timing?.seed ?? BigInt(Date.now()));
  runGatewayStateOwnerHeartbeat(
    {
      locks,
      clock: timing ? timing.clock : "epoch",
      intervalMs: 15_000,
      failureMs: 60_000,
      lastBeat: lastBeat.buffer,
      events: events.port2,
    } satisfies GatewayStateOwnerHeartbeatData,
    parent.port2,
  );
  const stop = async () => {
    parent.port1.postMessage("stop");
    await closed;
    parent.port1.close();
    events.port1.close();
  };
  return {
    lastBeat,
    async verify(lockPath: string) {
      const received = once(events.port1, "message");
      parent.port1.postMessage({ type: "verify", id: 1, paths: [lockPath] });
      const [result] = await received;
      return result;
    },
    readEvents() {
      const messages: unknown[] = [];
      let message;
      while ((message = receiveMessageOnPort(events.port1))) {
        messages.push(message.message);
      }
      return messages;
    },
    stop,
    [Symbol.asyncDispose]: stop,
  };
}

it.each(["reparented", "unchanged ppid"])(
  "settles maintenance with a lost launcher (%s) before forced termination",
  async (kind) => {
    const rootPath = path.join(tempDirs.make("openclaw-owner-orphan-"), "root.lock");
    const raw = JSON.stringify({
      pid: process.pid,
      parentPid: kind === "reparented" ? process.ppid + 1 : process.ppid,
      ...(kind === "unchanged ppid" ? { parentStartTime: 0 } : {}),
      role: "sqlite-maintenance",
      createdAt: new Date().toISOString(),
      configPath: "synthetic-config",
    });
    fs.writeFileSync(rootPath, raw);
    const oldStamp = new Date(Date.now() - 30_000);
    fs.utimesSync(rootPath, oldStamp, oldStamp);
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    await using runtime = await startRuntime({ [rootPath]: raw });
    expect(runtime.readEvents()).toContain("parent-lost");
    expect(kill.mock.calls).toEqual(kind === "unchanged ppid" ? [[process.ppid, 0]] : []);
    expect(fs.statSync(rootPath).mtimeMs).toBeGreaterThan(oldStamp.getTime());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(kill).toHaveBeenLastCalledWith(process.pid, "SIGKILL");
  },
);

it.each(["resume", "replace", "stop"] as const)(
  "keeps the main thread responsive during expired timer renewal: %s",
  async (ending) => {
    const { rootPath } = lockFixture("openclaw-owner-async-renewal-");
    const held = new Set([{ lockPath: rootPath, verifyStillHeld: () => true }]);
    const { workers, ready, beats } = observeHeartbeatWorkers();
    const lost = vi.fn();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const heartbeat = startGatewayStateOwnerHeartbeat(held, lost);
    const opened = createDeferredCore();
    const resume = createDeferredCore();
    const open = fs.promises.open.bind(fs.promises);
    const openSync = fs.openSync;
    let synchronousOpens = 0;
    try {
      await Promise.all(ready);
      await workers[0]!.terminate();
      vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
        if (args[0] === rootPath) {
          opened.resolve();
          await resume.promise;
        }
        return open(...args);
      });
      vi.spyOn(fs, "openSync").mockImplementation((pathname, flags, mode) => {
        if (pathname === rootPath) {
          synchronousOpens++;
        }
        return openSync(pathname, flags, mode);
      });
      const stale = BigInt(Date.now() - 65_000);
      Atomics.store(beats[0]!, 0, stale);
      vi.advanceTimersByTime(60_000);
      expect(synchronousOpens).toBe(0);
      await opened.promise;
      let responsive = false;
      setTimeout(() => {
        responsive = true;
      }, 0);
      vi.advanceTimersByTime(0);
      expect(responsive).toBe(true);
      expect(Atomics.load(beats[0]!, 0)).toBe(stale);
      if (ending === "replace") {
        fs.renameSync(rootPath, `${rootPath}.retired`);
        fs.copyFileSync(`${rootPath}.retired`, rootPath);
      } else if (ending === "stop") {
        held.clear();
        void heartbeat.stop();
      }
      resume.resolve();
      if (ending === "resume") {
        await vi.waitFor(() => expect(Atomics.load(beats[0]!, 0)).toBeGreaterThan(stale));
        expect(lost).not.toHaveBeenCalled();
      } else if (ending === "replace") {
        await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce());
        expect(lost.mock.calls[0]?.[0]).toHaveProperty(
          "message",
          expect.stringContaining("removed or replaced"),
        );
        expect(Atomics.load(beats[0]!, 0)).toBe(stale);
      } else {
        await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
        expect(lost).not.toHaveBeenCalled();
        expect(Atomics.load(beats[0]!, 0)).toBe(stale);
      }
    } finally {
      resume.resolve();
      await heartbeat.stop();
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  },
);

it.each([65_000, -5_000])(
  "renews unchanged worker custody after a heartbeat age of %s ms",
  async (age) => {
    const rootPath = path.join(tempDirs.make("openclaw-owner-gap-"), "root.lock");
    fs.writeFileSync(rootPath, "root-owner");
    vi.useFakeTimers();
    const runtime = await startRuntime(
      { [rootPath]: "root-owner" },
      { clock: "epoch", seed: BigInt(Date.now() - age) },
    );
    try {
      expect(Number(Atomics.load(runtime.lastBeat, 0))).toBe(Date.now());
      expect(fs.statSync(rootPath).mtimeMs).toBe(Date.now());
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      await runtime.stop();
    }
  },
);

it.each([
  [65_000, true],
  [-5_000, true],
  [-900, false],
] as const)(
  "checks custody at heartbeat age %s without synchronous filesystem recovery (refused=%s)",
  async (age, refused) => {
    const { workers, ready, beats } = observeHeartbeatWorkers();
    const { gateway } = await acquireGateway("openclaw-owner-parent-gap-");
    try {
      await Promise.all(ready);
      Atomics.store(beats[0]!, 0, BigInt(Date.now() - age));
      const open = vi.spyOn(fs, "openSync");
      const stat = vi.spyOn(fs, "lstatSync");
      if (refused) {
        expect(() => gateway.assertCurrent()).toThrow("renewal is overdue");
      } else {
        expect(() => gateway.assertCurrent()).not.toThrow();
      }
      expect(open).not.toHaveBeenCalled();
      expect(stat).not.toHaveBeenCalled();
      open.mockRestore();
      stat.mockRestore();
    } finally {
      await gateway.release();
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  },
);

it.each([
  { clock: "monotonic", age: 0, renew: true },
  { clock: "epoch", age: 0, renew: true },
  { clock: "monotonic", age: 60_001, renew: true },
  { clock: "epoch", age: 60_001, renew: true },
  { clock: "monotonic", age: 120_001, renew: false },
  { clock: "epoch", age: -1, renew: false },
  { clock: "monotonic", age: -1, renew: false },
  { clock: "missing creation", age: 0, renew: false },
  { clock: "future creation", age: 0, renew: false },
] as const)(
  "preserves unmarked $clock custody with seed age $age",
  async ({ clock, age, renew }) => {
    const shouldRenew = renew && !(process.versions.bun && clock === "monotonic");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    vi.spyOn(process.hrtime, "bigint").mockReturnValue(500_000_000_000n);
    vi.spyOn(process, "uptime").mockReturnValue(120);
    const rootPath = path.join(tempDirs.make("openclaw-owner-legacy-clock-"), "root.lock");
    const raw = JSON.stringify({
      pid: process.pid,
      configPath: "synthetic-config",
      createdAt:
        clock === "missing creation"
          ? undefined
          : new Date(Date.now() + (clock === "future creation" ? 1 : -120_000)).toISOString(),
    });
    fs.writeFileSync(rootPath, raw);
    const previous = new Date(Date.now() - 300_000);
    fs.utimesSync(rootPath, previous, previous);
    const seed = BigInt((clock === "monotonic" ? 500_000 : Date.now()) - age);
    await using runtime = await startRuntime({ [rootPath]: raw }, { clock: undefined, seed });
    expect(vi.getTimerCount()).toBe(shouldRenew ? 1 : 0);
    expect(fs.statSync(rootPath).mtimeMs).toBe(shouldRenew ? Date.now() : previous.getTime());
    if (!shouldRenew) {
      expect(Atomics.load(runtime.lastBeat, 0)).toBe(seed);
      expect(runtime.readEvents()).toEqual([
        `${rootPath}: heartbeat clock could not be identified`,
      ]);
    }
  },
);

it.each([0, 900])("bounds persistent EIO renewal after a clock step of %s ms", async (step) => {
  const { rootPath, locks } = lockFixture("openclaw-owner-heartbeat-io-");
  vi.spyOn(fs, "futimesSync").mockImplementation(() => {
    throw Object.assign(new Error("synthetic EIO renewing owner"), { code: "EIO" });
  });
  {
    vi.useFakeTimers();
    await using runtime = await startRuntime(locks, {
      clock: "epoch",
      seed: BigInt(Date.now() + step),
    });
    const initialBeat = Atomics.load(runtime.lastBeat, 0);
    vi.advanceTimersByTime(59_999 + step);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    const events = runtime.readEvents();
    expect(events).toContain(`${rootPath}: utimes renewal failed: synthetic EIO renewing owner`);
    expect(Atomics.load(runtime.lastBeat, 0)).toBe(initialBeat);
    expect(events.at(-1)).toEqual({
      type: "lost",
      lockPath: rootPath,
      error: `${rootPath}: utimes renewal failed: synthetic EIO renewing owner`,
    });
    expect(vi.getTimerCount()).toBe(0);
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the failure deadline ahead of mtime expiry after a slow successful touch", async () => {
  const { rootPath, locks } = lockFixture("openclaw-owner-heartbeat-slow-");
  const touch = fs.futimesSync;
  let first = true;
  vi.spyOn(fs, "futimesSync").mockImplementation((lockPath, atime, mtime) => {
    if (!first) {
      throw Object.assign(new Error("synthetic EIO after slow touch"), { code: "EIO" });
    }
    first = false;
    vi.advanceTimersByTime(40_000);
    touch(lockPath, atime, mtime);
  });
  const runtime = await startRuntime(locks);
  try {
    vi.advanceTimersByTime(19_999);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(Date.now() - fs.statSync(rootPath).mtimeMs).toBeLessThan(
      GATEWAY_OWNER_HEARTBEAT_STALE_MS,
    );
  } finally {
    await runtime.stop();
  }
});

it("renews physical custody when the wall clock moves behind the last heartbeat", async () => {
  const { rootPath, locks } = lockFixture("openclaw-owner-heartbeat-clock-");
  await using runtime = await startRuntime(locks);
  vi.setSystemTime(Date.now() - 120_000);
  vi.advanceTimersByTime(15_000);
  expect(vi.getTimerCount()).toBe(1);
  expect(Number(Atomics.load(runtime.lastBeat, 0))).toBe(Date.now());
  expect(fs.statSync(rootPath).mtimeMs).toBe(Date.now());
  expect(runtime.readEvents()).toEqual([null, null]);
});

it("bounds shared custody by the oldest mtime after clock rollback between locks", async () => {
  const { rootPath, projectionPath, locks } = lockFixture(
    "openclaw-owner-heartbeat-between-locks-",
    true,
  );
  const rootInode = fs.statSync(rootPath).ino;
  const touch = fs.futimesSync;
  let shiftClock = false;
  vi.spyOn(fs, "futimesSync").mockImplementation((fd, atime, mtime) => {
    touch(fd, atime, mtime);
    if (shiftClock) {
      if (fs.fstatSync(fd).ino === rootInode) {
        vi.setSystemTime(Date.now() - 10_000);
      } else {
        vi.setSystemTime(Date.now() + 10_000);
        shiftClock = false;
      }
    }
  });
  await using runtime = await startRuntime(locks);
  shiftClock = true;
  vi.advanceTimersByTime(15_000);
  const oldestMtime = Math.min(fs.statSync(rootPath).mtimeMs, fs.statSync(projectionPath).mtimeMs);
  expect(fs.statSync(projectionPath).mtimeMs).toBeLessThan(fs.statSync(rootPath).mtimeMs);
  expect(Number(Atomics.load(runtime.lastBeat, 0))).toBeLessThanOrEqual(oldestMtime);
  expect(vi.getTimerCount()).toBe(1);
});

it("never publishes renewed custody after a partial failure across clock rollback", async () => {
  const { rootPath, projectionPath, locks } = lockFixture(
    "openclaw-owner-heartbeat-captured-clock-",
    true,
  );
  await using runtime = await startRuntime(locks);
  const initialBeat = Atomics.load(runtime.lastBeat, 0);
  const projectionInode = fs.statSync(projectionPath).ino;
  const touch = fs.futimesSync;
  vi.spyOn(fs, "futimesSync").mockImplementation((fd, atime, mtime) => {
    if (fs.fstatSync(fd).ino === projectionInode) {
      throw Object.assign(new Error("synthetic projection renewal failure"), { code: "EIO" });
    }
    touch(fd, atime, mtime);
  });
  vi.setSystemTime(Date.now() - 120_000);
  vi.advanceTimersByTime(15_000);
  expect(fs.statSync(rootPath).mtimeMs).toBe(Date.now());
  expect(Atomics.load(runtime.lastBeat, 0)).toBe(initialBeat);
  expect(vi.getTimerCount()).toBe(0);
  expect(runtime.readEvents()).toContain(
    `${projectionPath}: utimes renewal failed: synthetic projection renewal failure`,
  );
});

it("fences state admission with a visible reason when renewal still fails after the deadline", async () => {
  const root = tempDirs.make("openclaw-owner-heartbeat-lost-");
  const databasePath = path.join(root, "state", "openclaw.sqlite");
  const { workers, ready, beats } = observeHeartbeatWorkers("EIO");
  const gateway = await acquireGatewayLock({
    allowInTests: true,
    env: { OPENCLAW_STATE_DIR: root },
    timeoutMs: 0,
  });
  if (!gateway) {
    throw new Error("Expected Gateway custody");
  }
  try {
    const owner = captureGatewayStateOwner(databasePath);
    if (!owner) {
      throw new Error("Expected captured Gateway custody");
    }
    await Promise.all(ready);
    const worker = workers[0];
    const lastBeat = beats[0];
    if (!worker || !lastBeat) {
      throw new Error("Expected one heartbeat worker and its shared observation");
    }
    expect(() => gateway.assertCurrent()).not.toThrow();
    Atomics.store(lastBeat, 0, BigInt(Date.now() - 60_001));
    expect(() => gateway.assertCurrent()).toThrow("renewal is overdue");
    await vi.waitFor(() => expect(owner.signal.aborted).toBe(true), { timeout: 3_000 });
    const reason = "synthetic EIO";
    expect(() => owner.assertCurrent()).toThrow(reason);
    expect(() => acquireStateDatabaseSchemaLease(databasePath)).toThrow(
      expect.objectContaining({
        name: "GatewayStateOwnerContentionError",
        cause: owner.signal.reason,
      }),
    );
    expect(workers).toHaveLength(1);
  } finally {
    await gateway.release();
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
});

it("renews retained custody during synchronous work and never touches a successor", async () => {
  const { workers, ready } = observeHeartbeatWorkers();
  const { root, gateway } = await acquireGateway("openclaw-owner-worker-");
  const retained = acquireStateDatabaseSchemaLease(path.join(root, "state", "openclaw.sqlite"));
  try {
    await Promise.all(ready);
    const files = [gateway.lockPath, gateway.stateLockPath].map((lockPath) => ({
      lockPath,
      raw: fs.readFileSync(lockPath, "utf8"),
      before: fs.statSync(lockPath, { bigint: true }),
    }));
    await gateway.release();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_500);
    retained.assertCurrent();
    const namespace = readGatewayLockProcessNamespace();
    expect(namespace).not.toBeNull();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + GATEWAY_OWNER_HEARTBEAT_STALE_MS - 2_000);
    for (const file of files) {
      const after = fs.statSync(file.lockPath, { bigint: true });
      expect(after.mtimeNs).toBeGreaterThan(file.before.mtimeNs);
      expect(after.ino).toBe(file.before.ino);
      expect(fs.readFileSync(file.lockPath, "utf8")).toBe(file.raw);
      if (namespace && "pidNsInode" in namespace) {
        expect(
          classifyGatewayLockProcessNamespace(
            {
              processNamespace: {
                ...namespace,
                host: `${namespace.host}-peer`,
                pidNsInode: "foreign-observer",
              },
            },
            file.lockPath,
          ),
        ).toBe("unknown");
      }
    }
    vi.mocked(Date.now).mockRestore();
    fs.unlinkSync(gateway.lockPath);
    fs.writeFileSync(gateway.lockPath, "successor");
    const replaced = files.map((file) => fs.statSync(file.lockPath, { bigint: true }).mtimeNs);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_500);
    expect(files.map((file) => fs.statSync(file.lockPath, { bigint: true }).mtimeNs)).toEqual(
      replaced,
    );
    expect(() => retained.assertCurrent()).toThrow("no longer current");
    expect(workers).toHaveLength(1);
    const worker = workers[0];
    if (!worker) {
      throw new Error("Expected the retained heartbeat worker");
    }
    const exited = once(worker, "exit");
    retained.release();
    await exited;
    expect(fs.readFileSync(gateway.lockPath, "utf8")).toBe("successor");
    expect(fs.existsSync(gateway.stateLockPath)).toBe(false);
  } finally {
    retained.release();
    await gateway.release();
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
});

it("never renews a successor after suspension between verification and the timestamp syscall", async () => {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const { workers, ready } = observeHeartbeatWorkers(pause.buffer);
  const { root, gateway } = await acquireGateway("openclaw-owner-paused-");
  try {
    expect(await Promise.all(ready)).toEqual([["paused"]]);
    const worker = workers[0]!;
    const owner = captureGatewayStateOwner(path.join(root, "state", "openclaw.sqlite"))!;
    const exited = once(worker, "exit");
    const held = fs.statSync(gateway.lockPath, { bigint: true });
    fs.renameSync(gateway.lockPath, `${gateway.lockPath}.retired`);
    fs.writeFileSync(gateway.lockPath, "successor");
    const stamp = new Date(Date.now() + 60_000);
    fs.utimesSync(gateway.lockPath, stamp, stamp);
    const successor = fs.statSync(gateway.lockPath, { bigint: true });
    expect(successor.ino).not.toBe(held.ino);
    Atomics.store(pause, 0, 1);
    Atomics.notify(pause, 0);
    await exited;
    expect(owner.signal.aborted).toBe(true);
    expect(owner.signal.reason.message).toContain("owner lock was removed or replaced");
    expect(fs.statSync(gateway.lockPath, { bigint: true }).mtimeNs).toBe(successor.mtimeNs);
    expect(fs.readFileSync(gateway.lockPath, "utf8")).toBe("successor");
  } finally {
    Atomics.store(pause, 0, 1);
    Atomics.notify(pause, 0);
    await gateway.release();
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
});

it.each(["root", "projection"] as const)(
  "publishes physical %s loss from the heartbeat worker without host lock polling",
  async (kind) => {
    const { workers, ready } = observeHeartbeatWorkers();
    const { root, gateway } = await acquireGateway("openclaw-owner-physical-loss-");
    try {
      const owner = captureGatewayStateOwner(path.join(root, "state", "openclaw.sqlite"))!;
      await Promise.all(ready);
      const open = vi.spyOn(fs, "openSync");
      const stat = vi.spyOn(fs, "lstatSync");
      for (let index = 0; index < 20; index++) {
        gateway.assertCurrent();
      }
      expect(open).not.toHaveBeenCalled();
      expect(stat).not.toHaveBeenCalled();
      open.mockRestore();
      stat.mockRestore();
      const lockPath = kind === "root" ? gateway.lockPath : gateway.stateLockPath;
      fs.writeFileSync(lockPath, "synthetic-successor");
      await vi.waitFor(() => expect(owner.signal.aborted).toBe(true), { timeout: 3_000 });
      expect(() => gateway.assertCurrent()).toThrow("removed or replaced");
      await gateway.release();
      expect(fs.readFileSync(lockPath, "utf8")).toBe("synthetic-successor");
    } finally {
      await gateway.release();
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  },
);

it("keeps renewing the root when a projection disappears during its heartbeat", async () => {
  const { rootPath, projectionPath, locks } = lockFixture(
    "openclaw-owner-heartbeat-release-",
    true,
  );
  const touch = fs.futimesSync;
  vi.spyOn(fs, "futimesSync").mockImplementation((fd, atime, mtime) => {
    if (fs.existsSync(projectionPath) && fs.fstatSync(fd).ino === fs.statSync(projectionPath).ino) {
      fs.unlinkSync(projectionPath);
    }
    touch(fd, atime, mtime);
  });
  await using runtime = await startRuntime(locks);
  expect(() => vi.advanceTimersByTime(GATEWAY_OWNER_HEARTBEAT_STALE_MS + 2_000)).not.toThrow();
  expect(fs.existsSync(projectionPath)).toBe(false);
  expect(Atomics.load(runtime.lastBeat, 0)).toBeGreaterThan(0n);
  expect(vi.getTimerCount()).toBe(1);
  expect(Date.now() - fs.statSync(rootPath).mtimeMs).toBeLessThan(15_000);
  expect(runtime.readEvents().filter((event) => event !== null)).toEqual([
    {
      type: "lost",
      lockPath: projectionPath,
      error: `${projectionPath}: owner lock was removed or replaced`,
    },
  ]);
});

it("checks the retained lock path once per verification and refuses a successor", async () => {
  const { locks, rootPath } = lockFixture("openclaw-owner-verify-work-");
  await using runtime = await startRuntime(locks);
  expect(runtime.readEvents()).toEqual([null]);
  const contents = vi.spyOn(fs, "readSync");
  const inspect = vi.spyOn(fs, "lstatSync");

  await expect(runtime.verify(rootPath)).resolves.toEqual({
    type: "verified",
    id: 1,
    current: true,
  });
  expect(inspect.mock.calls.filter(([pathname]) => pathname === rootPath)).toHaveLength(1);
  expect(contents).toHaveBeenCalledTimes(1);
  contents.mockRestore();

  const read = fs.readSync;
  vi.spyOn(fs, "readSync").mockImplementationOnce((...args) => {
    fs.renameSync(rootPath, `${rootPath}.retired`);
    fs.writeFileSync(rootPath, locks[rootPath]!);
    return Reflect.apply(read, fs, args);
  });
  await expect(runtime.verify(rootPath)).resolves.toEqual({
    type: "verified",
    id: 1,
    current: false,
  });
});

it.each([
  ["root-owner", true],
  ["next-owner", false],
] as const)(
  "rechecks the owner after a timestamp change during lookup (%s)",
  async (value, valid) => {
    const { locks, rootPath } = lockFixture("openclaw-owner-verify-edit-");
    await using runtime = await startRuntime(locks);
    expect(runtime.readEvents()).toEqual([null]);
    const inspect = fs.lstatSync;
    vi.spyOn(fs, "lstatSync").mockImplementationOnce((...args) => {
      if (value !== locks[rootPath]) {
        fs.writeFileSync(rootPath, value);
      }
      fs.utimesSync(rootPath, 10, 10);
      return Reflect.apply(inspect, fs, args);
    });
    await expect(runtime.verify(rootPath)).resolves.toEqual({
      type: "verified",
      id: 1,
      current: valid,
    });
  },
);

it("reports queued root loss before worker exit rejects pending verification", async () => {
  const { rootPath } = lockFixture("openclaw-owner-exit-loss-");
  const worker = Object.assign(new EventEmitter(), {
    ref: vi.fn(),
    unref: vi.fn(),
    postMessage: vi.fn(),
    terminate: vi.fn(async () => 0),
  });
  vi.spyOn(workerCpu, "createCpuTrackedWorker").mockImplementationOnce((_url, options) => {
    if (!options) {
      throw new Error("Expected heartbeat worker options");
    }
    const { events } = options.workerData as GatewayStateOwnerHeartbeatData;
    events.postMessage({ type: "verified", id: 1, current: true }, []);
    events.postMessage(
      {
        type: "lost",
        lockPath: rootPath,
        error: "owner lock was removed or replaced",
      },
      [],
    );
    events.close();
    return worker as unknown as Worker;
  });
  const lost = vi.fn();
  const heartbeat = startGatewayStateOwnerHeartbeat(
    new Set([{ lockPath: rootPath, verifyStillHeld: () => true }]),
    lost,
  );
  try {
    const pending = heartbeat.verify([rootPath]);
    worker.emit("exit", 0);
    await expect(pending).rejects.toThrow("verification worker stopped");
    expect(lost).toHaveBeenCalledWith(
      new Error("owner lock was removed or replaced; restart the Gateway."),
      rootPath,
    );
  } finally {
    await heartbeat.stop();
  }
});

it("stops a cold heartbeat before it can renew a lock", async () => {
  const { rootPath } = lockFixture("openclaw-owner-close-startup-");
  const stamp = new Date("2026-01-01T00:00:00Z");
  fs.utimesSync(rootPath, stamp, stamp);
  const startup = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const { ready } = observeHeartbeatWorkers({ fixtureStartup: startup.buffer });
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const heartbeat = startGatewayStateOwnerHeartbeat(
    new Set([{ lockPath: rootPath, verifyStillHeld: () => true }]),
    (error) => {
      throw error;
    },
  );
  const resume = () => {
    Atomics.store(startup, 0, 1);
    Atomics.notify(startup, 0);
  };
  try {
    expect(await Promise.all(ready)).toEqual([["loading"]]);
    vi.spyOn(heartbeat.worker, "terminate").mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          heartbeat.worker.once("exit", resolve);
          resume();
        }),
    );
    const stopped = heartbeat.stop();
    await vi.advanceTimersByTimeAsync(RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS);
    await stopped;
    expect(warning).not.toHaveBeenCalled();
    expect(fs.statSync(rootPath).mtimeMs).toBe(stamp.getTime());
  } finally {
    resume();
    await heartbeat.worker.terminate();
    await heartbeat.stop();
  }
});

it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "closes deleted heartbeat locks before stop completes",
  async () => {
    const { root, locks } = lockFixture("openclaw-owner-close-", true);
    const heartbeat = startGatewayStateOwnerHeartbeat(
      new Set(Object.keys(locks).map((lockPath) => ({ lockPath, verifyStillHeld: () => true }))),
      (error) => {
        throw error;
      },
    );
    try {
      await once(heartbeat.worker, "message");
      expect(findOpenFixtureFiles(new Set([root]))).toHaveLength(Object.keys(locks).length);
      for (const lockPath of Object.keys(locks)) {
        fs.unlinkSync(lockPath);
      }
      await heartbeat.stop();
      expect(findOpenFixtureFiles(new Set([root]))).toEqual([]);
    } finally {
      await heartbeat.stop();
    }
  },
);

it("bounds an unresponsive heartbeat close and warns before forced termination", async () => {
  const { rootPath } = lockFixture("openclaw-owner-close-timeout-");
  const { ready } = observeHeartbeatWorkers("withhold close acknowledgment");
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const heartbeat = startGatewayStateOwnerHeartbeat(
    new Set([{ lockPath: rootPath, verifyStillHeld: () => true }]),
    (error) => {
      throw error;
    },
  );
  try {
    expect(await Promise.all(ready)).toEqual([[null]]);
    const closing = once(heartbeat.worker, "message");
    const stopped = heartbeat.stop();
    expect(await closing).toEqual(["close withheld"]);
    await vi.advanceTimersByTimeAsync(RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS - 1);
    expect(heartbeat.worker.threadId).not.toBe(-1);
    expect(warning).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await stopped;
    await heartbeat.stop();
    expect(heartbeat.worker.threadId).toBe(-1);
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("forcing termination"),
      {
        code: "GATEWAY_STATE_HEARTBEAT_CLOSE_TIMEOUT",
      },
    );
  } finally {
    await heartbeat.worker.terminate();
    await heartbeat.stop();
  }
});
