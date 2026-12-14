import type { EventEmitter } from "node:events";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import {
  leaseHeartbeatState as state,
  LEASE_HEARTBEAT_START_TIMEOUT_MS,
  type LeaseHeartbeatWorkerData,
} from "./openclaw-state-lease-heartbeat-shared.js";
import { startOpenClawStateLeaseHeartbeat } from "./openclaw-state-lease-heartbeat.js";

const { workers } = vi.hoisted(() => ({
  workers: [] as (EventEmitter & { shared: BigInt64Array })[],
}));

// Controlled startup uses synthetic paths; real owner admission has integration coverage.
vi.mock("../infra/gateway-state-owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/gateway-state-owner.js")>()),
  captureStateDatabaseAccess: async () => ({ processOwner: undefined }),
}));

vi.mock("../infra/sqlite-worker-identity.js", async () => ({
  ...(await vi.importActual<typeof import("../infra/sqlite-worker-identity.js")>(
    "../infra/sqlite-worker-identity.js",
  )),
  readDatabasePathIdentitySync: (canonicalPath: string) => ({ key: "file:12:34", canonicalPath }),
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const { EventEmitter } = await import("node:events");
  return {
    ...(await importOriginal<typeof import("node:worker_threads")>()),
    Worker: class extends EventEmitter {
      shared: BigInt64Array;
      stdout = { resume() {} };
      stderr = { resume() {} };

      constructor(_url: URL, options: { workerData: LeaseHeartbeatWorkerData }) {
        super();
        this.shared = new BigInt64Array(options.workerData.shared);
        workers.push(this);
      }

      async terminate() {
        this.emit("exit", 0);
        return 0;
      }
    },
  };
});

beforeEach(() => {
  workers.length = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
});

afterEach(() => vi.useRealTimers());

it.each(["deadline", "expiry", "lost"] as const)("fails startup at %s", async (ending) => {
  const delayed = ending !== "lost";
  const onLost = vi.fn();
  const renewDuringStartup = vi.fn(() => Date.now() + 1_000);
  const heartbeat = startOpenClawStateLeaseHeartbeat({
    path: "/synthetic-private-state/lease.sqlite",
    identity: { scope: "test:startup", key: "delayed", owner: "private-owner" },
    leaseMs: delayed ? 1_000 : 60_000,
    heartbeatMs: delayed ? 333 : 20_000,
    acquiredAt: Date.now(),
    expiresAt: Date.now() + (delayed ? 1_000 : 60_000),
    renewDuringStartup: delayed ? renewDuringStartup : undefined,
    onLost,
  });
  const settled = vi.fn();
  const outcome = heartbeat.ready.catch((error: unknown) => error);
  void outcome.then(settled);
  const worker = workers[0];
  assert(worker);
  const read = (index: number) => Atomics.load(worker.shared, index);
  try {
    if (delayed) {
      worker.emit("online");
      await vi.advanceTimersByTimeAsync(38_000);
      expect(onLost).not.toHaveBeenCalled();
      expect(read(state.status)).toBe(state.starting);
      const expiresAt = Number(read(state.expiresAt));
      expect(expiresAt).toBeGreaterThan(Date.now());
      if (ending === "expiry") {
        renewDuringStartup.mockReturnValue(expiresAt);
      }
      const remainingMs =
        ending === "expiry" ? expiresAt - Date.now() : LEASE_HEARTBEAT_START_TIMEOUT_MS - 38_000;
      await vi.advanceTimersByTimeAsync(remainingMs - 1);
      expect(onLost).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } else {
      Atomics.store(worker.shared, state.status, state.lost);
      await vi.advanceTimersByTimeAsync(24);
      expect(settled).not.toHaveBeenCalled();
      expect(onLost).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      worker.emit("message", null);
    }
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("state lease heartbeat did not become ready");
    expect(onLost).toHaveBeenCalledExactlyOnceWith(error);
    expect(read(state.status)).toBe(state.lost);
    expect(vi.getTimerCount()).toBe(0);
    expect(String(error)).not.toMatch(/synthetic-private-state|test:startup|private-owner/);
  } finally {
    await heartbeat.stop();
  }
});

it("retries a verified startup lease before its original expiry", async () => {
  const expiresAt = Date.now() + 2_000;
  const onLost = vi.fn();
  const renewDuringStartup = vi.fn(async (): Promise<number | "retry"> => Date.now() + 2_000);
  renewDuringStartup.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1_001);
    });
    return "retry";
  });
  const heartbeat = startOpenClawStateLeaseHeartbeat({
    path: "/synthetic-private-state/lease.sqlite",
    identity: { scope: "test:startup", key: "retry", owner: "private-owner" },
    leaseMs: 2_000,
    heartbeatMs: 666,
    acquiredAt: Date.now(),
    expiresAt,
    renewDuringStartup,
    onLost,
  });
  const worker = workers[0];
  assert(worker);
  try {
    await vi.advanceTimersByTimeAsync(1_667);
    expect(Atomics.load(worker.shared, state.expiresAt)).toBe(BigInt(expiresAt));
    await vi.advanceTimersByTimeAsync(433);
    expect(renewDuringStartup).toHaveBeenCalledTimes(2);
    expect(onLost).not.toHaveBeenCalled();
    expect(Atomics.load(worker.shared, state.expiresAt)).toBeGreaterThan(BigInt(Date.now()));
  } finally {
    await heartbeat.stop();
  }
});
