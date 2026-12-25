import { once, type EventEmitter } from "node:events";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import {
  LEASE_HEARTBEAT_START_TIMEOUT_MS,
  leaseHeartbeatStartupPhase as startupPhase,
  leaseHeartbeatState as state,
  type LeaseHeartbeatRequest,
  type LeaseHeartbeatParentMessage,
  type LeaseHeartbeatWorkerData,
} from "./openclaw-state-lease-heartbeat-shared.js";
import {
  startOpenClawStateLeaseHeartbeat,
  startOpenClawStateLeaseTimer,
  type LeaseHeartbeatCleanup,
} from "./openclaw-state-lease-heartbeat.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";

type ControlledWorker = EventEmitter & {
  data: LeaseHeartbeatWorkerData;
  shared: BigInt64Array;
  messages: LeaseHeartbeatRequest[];
  finishExit: () => void;
  terminate: () => Promise<number>;
  activation: ReturnType<typeof createDeferredCore<void>>;
  activationSeen: boolean;
};

const controls = vi.hoisted(() => ({
  warn: vi.fn(),
  constructions: 0,
  workers: [] as ControlledWorker[],
  constructorError: undefined as Error | undefined,
  processOwner: undefined as { assertCurrent(): void } | undefined,
  prepareAccess: vi.fn<() => Promise<() => void>>(),
}));

// mock-isolation: Capture warnings without writing process-global logs from the clock-controlled fixture.
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ warn: controls.warn }),
}));

// This fixture controls transport lifetime independently of real filesystem ownership.
vi.mock("../infra/gateway-state-owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/gateway-state-owner.js")>()),
  captureStateDatabaseAccess: async () => ({
    processOwner: controls.processOwner,
    prepareAccess: controls.prepareAccess,
  }),
}));

vi.mock("../infra/node-sqlite.js", () => ({
  openNodeSqliteDatabase() {
    throw new Error("native SQLite is outside this controlled test");
  },
}));

vi.mock("../infra/runtime-worker-url.js", () => ({
  resolveRuntimeWorkerUrl: () => new URL("file:///synthetic/heartbeat.worker.js"),
  resolveRuntimeWorkerThreadExecArgv: () => [],
}));

// Error graph semantics have separate codec tests; keep this lifetime fixture JS-only.
vi.mock("./openclaw-state-worker-error.js", () => ({
  hydrateOpenClawStateWorkerError: (error: unknown) => error,
  retainOpenClawStateWorkerErrorPayload() {},
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const { EventEmitter } = await import("node:events");
  return {
    ...(await importOriginal<typeof import("node:worker_threads")>()),
    Worker: class extends EventEmitter implements ControlledWorker {
      data: LeaseHeartbeatWorkerData;
      shared: BigInt64Array;
      messages: LeaseHeartbeatRequest[] = [];
      activation = createDeferredCore();
      activationSeen = false;
      stdout = { resume() {} };
      stderr = { resume() {} };
      private termination = createDeferredCore<number>();

      constructor(_url: URL, workerOptions: { workerData: LeaseHeartbeatWorkerData }) {
        super();
        controls.constructions++;
        if (controls.constructorError) {
          throw controls.constructorError;
        }
        const { databaseAdmissionPort, lossPort, ...data } = workerOptions.workerData;
        this.data = { ...structuredClone(data), databaseAdmissionPort, lossPort };
        this.shared = new BigInt64Array(this.data.shared);
        controls.workers.push(this);
      }

      postMessage(message: LeaseHeartbeatParentMessage | { close: true }) {
        if ("close" in message) {
          this.emit("close-request");
          return;
        }
        if ("startup" in message) {
          this.activationSeen = true;
          this.activation.resolve();
          return;
        }
        this.messages.push(message);
        this.emit("request");
      }

      terminate() {
        return this.termination.promise;
      }

      finishExit() {
        this.emit("exit", 0);
        this.termination.resolve(0);
      }
    },
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  controls.constructions = 0;
  controls.workers.length = 0;
  controls.constructorError = undefined;
  controls.processOwner = undefined;
  controls.prepareAccess.mockResolvedValue(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
});

const startupRenewals: ReturnType<typeof createDeferredCore<number>>[] = [];

let activeHeartbeat: ReturnType<typeof startOpenClawStateLeaseHeartbeat> | undefined;

afterEach(async () => {
  for (const renewal of startupRenewals.splice(0)) {
    renewal.resolve(Date.now() + 1_000);
  }
  if (activeHeartbeat) {
    const stopped = activeHeartbeat.stop();
    controls.workers[0]!.finishExit();
    await stopped;
    activeHeartbeat = undefined;
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function startupRenewal() {
  const renewal = createDeferredCore<number>();
  startupRenewals.push(renewal);
  return renewal;
}

function options() {
  const databasePath = "/synthetic/state.sqlite";
  const startupContext: OpenClawStateWorkerContext = {
    admission: {
      coordinationKey: "file:12:34",
      databasePath,
      identity: { key: "file:12:34", canonicalPath: databasePath },
      assertCurrent() {},
    },
    environment: { OPENCLAW_STATE_DIR: "/synthetic" },
  };
  return {
    path: databasePath,
    identity: {
      scope: "core:test",
      key: "command",
      owner: "original-owner",
      leaseLabel: "command lease",
    },
    leaseMs: 60_000,
    acquiredAt: Date.now(),
    heartbeatMs: 20_000,
    expiresAt: Date.now() + 60_000,
    onLost: vi.fn(),
    startupContext,
  };
}

function start(params: Parameters<typeof startOpenClawStateLeaseHeartbeat>[0] = options()) {
  return (activeHeartbeat = startOpenClawStateLeaseHeartbeat(params));
}

async function readyHeartbeat(
  expiresAt = Date.now() + 60_000,
  overrides: Partial<ReturnType<typeof options>> = {},
) {
  const params = { ...options(), ...overrides };
  const heartbeat = start(params);
  const worker = await constructedWorker(expiresAt);
  await heartbeat.ready;
  return { params, heartbeat, worker };
}

async function constructedWorker(expiresAt = Date.now() + 60_000) {
  const worker = controls.workers[0];
  assert(worker, "Expected a controlled heartbeat worker");
  if (worker.data.deferActivation && !worker.activationSeen) {
    worker.emit("message", { startup: "prepared" });
    await worker.activation.promise;
  }
  Atomics.store(worker.shared, state.expiresAt, BigInt(expiresAt));
  Atomics.store(worker.shared, state.status, state.ready);
  worker.emit("message", null);
  return worker;
}

async function request(worker: ControlledWorker, index = 0) {
  while (!worker.messages[index]) {
    await once(worker, "request");
  }
  const value = worker.messages[index];
  assert(value);
  return value;
}

function expectMessage(error: unknown, ...parts: string[]) {
  assert(error instanceof Error);
  for (const part of parts) {
    expect(error.message).toContain(part);
  }
}

describe("state lease heartbeat lifetime", () => {
  it.each([
    ["failed", "SQLITE_IOERR"],
    ["failed", "unavailable"],
    ["pending", "SQLITE_IOERR"],
    ["idle", "SQLITE_IOERR"],
    ["released", "SQLITE_IOERR"],
  ] as const)(
    "diagnoses %s parent renewal (%s) without leaking error prose",
    async (outcome, code) => {
      vi.useFakeTimers();
      vi.setSystemTime(1_800_000_000_000);
      const observation = new BigInt64Array(new SharedArrayBuffer(32));
      Atomics.store(observation, state.expiresAt, BigInt(Date.now() + 1_000));
      const pending = createDeferredCore();
      const cause = Object.assign(new Error("secret /private/database.sqlite"), {
        code: "SQLITE_IOERR",
      });
      const failure = Object.assign(new Error("secret /private/database.sqlite", { cause }), {
        code,
      });
      const onLost = vi.fn();
      const onRenewError = vi.fn();
      const timer = startOpenClawStateLeaseTimer({
        identity: { scope: "core:test", key: "workspace" },
        observation,
        leaseMs: 1_000,
        heartbeatMs: outcome === "idle" ? 2_000 : 300,
        renew: () => (outcome === "pending" ? pending.promise : Promise.reject(failure)),
        onRenewError,
        onLost,
      });
      try {
        await vi.advanceTimersByTimeAsync(outcome === "released" ? 900 : 1_000);
        if (outcome === "failed" || outcome === "released") {
          expect(onRenewError).toHaveBeenCalledTimes(3);
          expect(controls.warn).toHaveBeenCalledWith(
            `state lease renewal failed (scope="core:test", key="workspace", attempt=1, errorName=Error, errorCode=${code} (code=SQLITE_IOERR))`,
          );
        }
        if (outcome === "released") {
          await timer.close();
          expect(onLost).not.toHaveBeenCalled();
        } else {
          const detail =
            outcome === "pending"
              ? "renewal pending, attempt=1, pendingSince=2027-01-15T08:00:00.300Z, pendingMs=700"
              : outcome === "failed"
                ? `last renewal failed, attempt=3, errorName=Error, errorCode=${code} (code=SQLITE_IOERR)`
                : "no renewal attempted since last commit, lastSuccessAgeMs=1000";
          expect(onLost).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              message: `state lease expired (scope="core:test", key="workspace", ${detail}, renewalFailures=${outcome === "failed" ? 3 : 0})`,
            }),
          );
        }
        expect(controls.warn).toHaveBeenCalledTimes(
          outcome === "failed" || outcome === "released" ? 2 : 1,
        );
        expect(controls.warn.mock.calls.at(-1)?.[0]).toContain(
          outcome === "released" ? "released" : "expired",
        );
        expect(controls.warn.mock.calls.at(-1)?.[0]).toContain(
          `renewalFailures=${outcome === "failed" || outcome === "released" ? 3 : 0}`,
        );
        expect(JSON.stringify(controls.warn.mock.calls)).not.toContain("/private");
      } finally {
        pending.resolve();
        await timer.close();
      }
    },
  );

  it.each(["failure", "uncertain"] as const)(
    "preserves heartbeat handoff after late startup renewal %s",
    async (settlement) => {
      const params = options();
      const observation = new BigInt64Array(
        new SharedArrayBuffer((state.ownerFence + 1) * BigInt64Array.BYTES_PER_ELEMENT),
      );
      const renewal = startupRenewal();
      const renew = vi.fn(() => renewal.promise);
      const heartbeat = start({
        ...params,
        leaseMs: 1_000,
        heartbeatMs: 250,
        expiresAt: Date.now() + 1_000,
        expiryObservation: observation,
        renewDuringStartup: renew,
      });
      const worker = controls.workers[0];
      assert(worker);
      await vi.advanceTimersByTimeAsync(250);
      expect(renew).toHaveBeenCalledOnce();
      Atomics.store(observation, state.expiresAt, BigInt(Date.now() + 1_000));
      await vi.advanceTimersByTimeAsync(751);
      expect(params.onLost).not.toHaveBeenCalled();
      worker.emit("message", { startup: "prepared" });
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.activationSeen).toBe(false);
      const failure =
        settlement === "uncertain"
          ? new AggregateError([
              Object.assign(new Error("Unknown startup renewal"), { code: "outcome-unknown" }),
            ])
          : new Error("Known startup renewal contention");
      renewal.reject(failure);
      await expect(renewal.promise).rejects.toBe(failure);
      await vi.advanceTimersByTimeAsync(0);
      if (settlement === "uncertain") {
        await expect(heartbeat.ready).rejects.toBeInstanceOf(AggregateError);
        expect(params.onLost).toHaveBeenCalledOnce();
        expect(worker.activationSeen).toBe(false);
        expect(Atomics.load(observation, state.status)).toBe(state.lost);
      } else {
        expect(worker.activationSeen).toBe(true);
        vi.setSystemTime(Date.now() - 900);
        const readyExpiry = Date.now() + 1_000;
        await constructedWorker(readyExpiry);
        await heartbeat.ready;
        expect(params.onLost).not.toHaveBeenCalled();
        expect(Atomics.load(observation, state.status)).toBe(state.ready);
        expect(Number(Atomics.load(observation, state.expiresAt))).toBe(readyExpiry);
      }
      expect(renew).toHaveBeenCalledOnce();
    },
  );

  it("joins pending startup renewal before settling heartbeat cleanup", async () => {
    const renewal = startupRenewal();
    let cleanup: LeaseHeartbeatCleanup | undefined;
    const heartbeat = start({
      ...options(),
      heartbeatMs: 250,
      renewDuringStartup: () => renewal.promise,
      retainCleanup: (owner) => {
        cleanup = owner;
      },
    });
    const worker = controls.workers[0];
    assert(worker);
    await vi.advanceTimersByTimeAsync(250);
    let settled = false;
    const stopped = heartbeat.stop().then((code) => {
      settled = true;
      return code;
    });
    worker.finishExit();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(cleanup?.pending).toBe(true);
    renewal.resolve(Date.now() + 1_000);
    await stopped;
    activeHeartbeat = undefined;
    expect(cleanup?.pending).toBe(false);
  });

  it.each(["error", "timeout"])("retains heartbeat custody after a close %s", async (failure) => {
    let cleanup: LeaseHeartbeatCleanup | undefined;
    const heartbeat = start({
      ...options(),
      retainCleanup(value) {
        cleanup = value;
      },
    });
    const worker = await constructedWorker(Date.now() + 60_000);
    await heartbeat.ready;
    assert(cleanup);
    Atomics.store(worker.shared, state.startupPhase, startupPhase["open-complete"]);
    const terminating = createDeferredCore();
    const terminate = worker.terminate.bind(worker);
    const termination = vi.spyOn(worker, "terminate").mockImplementation(() => {
      terminating.resolve();
      return terminate();
    });
    const requested = once(worker, "close-request");
    const stopped = expect(heartbeat.stop()).rejects.toThrow(
      failure === "error" ? "close failed" : "database close timed out",
    );
    await requested;
    if (failure === "error") {
      worker.emit("message", { closeError: "close failed" });
    } else {
      await vi.advanceTimersByTimeAsync(LEASE_HEARTBEAT_START_TIMEOUT_MS);
    }
    await stopped;
    expect(termination).not.toHaveBeenCalled();
    expect(cleanup.pending).toBe(true);

    const retried = once(worker, "close-request");
    const done = cleanup.close();
    await retried;
    worker.emit("message", { closed: true });
    await terminating.promise;
    expect(cleanup.pending).toBe(true);
    worker.finishExit();
    await done;
    expect(cleanup.pending).toBe(false);
    expect(termination).toHaveBeenCalledOnce();
    activeHeartbeat = undefined;
  });

  it("bounds each wait for the last worker exit after close was acknowledged", async () => {
    const { heartbeat, worker } = await readyHeartbeat();
    Atomics.store(worker.shared, state.startupPhase, startupPhase["open-complete"]);
    const termination = vi.spyOn(worker, "terminate");
    const requested = once(worker, "close-request");
    const first = expect(heartbeat.stop()).rejects.toThrow("database close timed out");
    await requested;
    worker.emit("message", { closed: true });
    await vi.advanceTimersByTimeAsync(LEASE_HEARTBEAT_START_TIMEOUT_MS);
    await first;

    const retryFailed = vi.fn();
    void heartbeat.stop().catch(retryFailed);
    await vi.advanceTimersByTimeAsync(LEASE_HEARTBEAT_START_TIMEOUT_MS);
    expect(retryFailed).toHaveBeenCalledWith(
      expect.objectContaining({ message: "State lease heartbeat database close timed out" }),
    );
    expect(termination).toHaveBeenCalledOnce();

    worker.finishExit();
    await expect(heartbeat.stop()).resolves.toBe(0);
    expect(termination).toHaveBeenCalledOnce();
    activeHeartbeat = undefined;
  });

  it("closes startup custody after a constructor failure without replay", async () => {
    const startupError = new Error("controlled constructor failure");
    controls.constructorError = startupError;
    let cleanup: LeaseHeartbeatCleanup | undefined;
    expect(() =>
      startOpenClawStateLeaseHeartbeat({
        ...options(),
        retainCleanup(value) {
          cleanup = value;
        },
      }),
    ).toThrow(startupError);
    expect(vi.getTimerCount()).toBe(0);
    assert(cleanup);
    expect(cleanup.pending).toBe(false);
    await cleanup.close();
    expect(controls.constructions).toBe(1);
  });

  it("expires an idle lease after shared renewal", async () => {
    const { params, heartbeat, worker } = await readyHeartbeat(Date.now() + 100);
    await vi.advanceTimersByTimeAsync(50);
    Atomics.store(worker.shared, state.expiresAt, BigInt(Date.now() + 200));
    await vi.advanceTimersByTimeAsync(199);
    expect(params.onLost).not.toHaveBeenCalled();
    heartbeat.assertRunning();
    await vi.advanceTimersByTimeAsync(1);
    expect(params.onLost).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "state lease heartbeat lease expired" }),
    );
    expect(() => heartbeat.assertRunning()).toThrow("not running");
  });

  it.each(["synchronous", "timer", "exit"] as const)(
    "preserves the first worker loss through %s observation",
    async (observation) => {
      const { params, heartbeat, worker } = await readyHeartbeat(Date.now() + 100);
      const leaseLoss = {
        reason: "expired",
        expiresAt: 1_000,
        expiredByMs: 500,
        heartbeatAgeMs: 1_500,
      };
      Atomics.store(worker.shared, state.expiresAt, BigInt(Date.now() + 60_000));
      // The worker queues its cause before publishing loss; no parent callback has run yet.
      worker.data.lossPort.postMessage(
        { path: "automatic-renewal", outcome: "no-current-owned-unexpired-row", leaseLoss },
        [],
      );
      Atomics.store(worker.shared, state.status, state.lost);
      const reason =
        observation === "exit"
          ? "state lease heartbeat exited: lease expired or ownership lost"
          : "state lease heartbeat is not running";
      if (observation === "synchronous") {
        expect(() => heartbeat.assertRunning()).toThrow(reason);
      } else if (observation === "exit") {
        worker.finishExit();
      } else {
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(params.onLost).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: "OPENCLAW_STATE_LEASE_LOST", loss: leaseLoss }),
      );
      const error = params.onLost.mock.calls[0]?.[0];
      expectMessage(
        error,
        "command lease core:test/command was lost",
        reason,
        "(lossPath=automatic-renewal, lossOutcome=no-current-owned-unexpired-row)",
      );
      expect(error.message).not.toContain("original-owner");
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.cause.message).toContain(reason);
      if (observation === "exit") {
        expectMessage(
          error,
          "exitCode=0",
          `acquiredAt=${params.acquiredAt}`,
          "lastRenewedAt=never",
        );
      }
      worker.emit("error", new Error("later error delivery"));
      expect(params.onLost).toHaveBeenCalledOnce();
    },
  );

  it("preserves raw worker errors with received loss diagnostics", async () => {
    const params = options();
    const heartbeat = start(params);
    const outcome = heartbeat.ready.catch((error: unknown) => error);
    const worker = controls.workers[0];
    assert(worker);
    const cause = new Error("synthetic storage failure");
    const error = Object.assign(new Error("worker activation failed", { cause }), {
      code: "ERR_SQLITE_ERROR",
      errcode: 266,
    });
    Atomics.store(worker.shared, state.status, state.lost);
    worker.data.lossPort.postMessage({ path: "activation", outcome: "operation-error" }, []);
    expect(params.onLost).not.toHaveBeenCalled();
    worker.emit("error", error);
    worker.finishExit();
    expect(params.onLost).toHaveBeenCalledExactlyOnceWith(error);
    expect(await outcome).toBe(error);
    expect(error).toMatchObject({
      message: "worker activation failed (lossPath=activation, lossOutcome=operation-error)",
      code: "ERR_SQLITE_ERROR",
      errcode: 266,
    });
    expect(error.cause).toBe(cause);
  });

  it.each(["late", "renewed"] as const)("checks the deadline of a %s reply", async (ending) => {
    const { params, heartbeat, worker } = await readyHeartbeat(
      Date.now() + (ending === "late" ? 60_000 : 100),
    );
    const result = ending === "late" ? heartbeat.verify() : heartbeat.renew();
    const outcome = result.catch((error: unknown) => error);
    const reply = await request(worker);
    let expiry = Date.now() + 60_000;
    if (ending === "late") {
      vi.spyOn(performance, "now").mockReturnValue(60_001);
    } else {
      await vi.advanceTimersByTimeAsync(50);
      expiry = Date.now() + 500;
      Atomics.store(worker.shared, state.expiresAt, BigInt(expiry));
      await vi.advanceTimersByTimeAsync(100);
      expect(params.onLost).not.toHaveBeenCalled();
    }
    worker.emit("message", { id: reply.id, ok: true, expiresAt: expiry });
    if (ending === "late") {
      expect(await outcome).toMatchObject({
        message: expect.stringContaining(
          "phase=verify, trigger=reply, requestId=1, elapsedMs=60001, operationRemainingMs=-1",
        ),
      });
    } else {
      await expect(result).resolves.toBe(expiry);
    }
  });

  it.each(["reply-first", "deadline-first", "expired", "lost", "lost-before-request"] as const)(
    "validates verify after %s delivery",
    async (delivery) => {
      const { params, heartbeat, worker } = await readyHeartbeat();
      if (delivery === "lost-before-request") {
        Atomics.store(worker.shared, state.status, state.lost);
      }
      const outcome = heartbeat.verify().catch((error: unknown) => error);
      if (delivery === "lost-before-request") {
        const result = await outcome;
        expect(result).toMatchObject({
          message:
            "command lease core:test/command was lost; retry the operation: state lease heartbeat is not running",
          code: "OPENCLAW_STATE_LEASE_LOST",
        });
        expect(params.onLost).toHaveBeenCalledExactlyOnceWith(result);
        expect(worker.messages).toEqual([]);
        return;
      }
      const reply = await request(worker);
      let expiresAt = Number(Atomics.load(worker.shared, state.expiresAt));
      if (delivery === "deadline-first") {
        await vi.advanceTimersByTimeAsync(1_500);
      } else {
        vi.spyOn(performance, "now").mockReturnValue(1_500);
        vi.setSystemTime(Date.now() + 1_500);
      }
      if (delivery === "lost") {
        Atomics.store(worker.shared, state.status, state.lost);
        expiresAt = Date.now() + 60_000;
      } else if (delivery === "expired") {
        expiresAt = Date.now() - 1;
      }
      worker.emit("message", { id: reply.id, ok: true, expiresAt });
      const result = await outcome;
      if (delivery === "lost") {
        assert(result instanceof Error);
        expect(result).toMatchObject({
          message:
            "command lease core:test/command was lost; retry the operation: state lease heartbeat is not running",
          code: "OPENCLAW_STATE_LEASE_LOST",
        });
        expect(params.onLost).toHaveBeenCalledExactlyOnceWith(result);
      } else if (delivery === "expired") {
        expectMessage(
          result,
          "phase=verify, trigger=reply, requestId=1",
          "status=1",
          "returnedLeaseRemainingMs=-1",
        );
      } else {
        expect(result).toBe(expiresAt);
        expect(params.onLost).not.toHaveBeenCalled();
      }
    },
  );

  it("matches concurrent verification replies to their requests", async () => {
    const { params, heartbeat, worker } = await readyHeartbeat();
    const first = heartbeat.verify();
    const second = heartbeat.verify();
    await request(worker, 1);
    const firstRequest = worker.messages[0];
    const secondRequest = worker.messages[1];
    assert(firstRequest && secondRequest);
    const firstExpiry = Date.now() + 20_000;
    const secondExpiry = Date.now() + 30_000;
    worker.emit("message", { id: secondRequest.id, ok: true, expiresAt: secondExpiry });
    await expect(second).resolves.toBe(secondExpiry);
    worker.emit("message", { id: firstRequest.id, ok: true, expiresAt: firstExpiry });
    await expect(first).resolves.toBe(firstExpiry);
    expect(params.onLost).not.toHaveBeenCalled();
  });

  it.each(["reply", "ownership preparation"])(
    "bounds delayed %s even when its lease renews",
    async (delayed) => {
      const preparation = createDeferredCore<() => void>();
      if (delayed === "ownership preparation") {
        controls.processOwner = { assertCurrent() {} };
        controls.prepareAccess.mockReturnValue(preparation.promise);
      }
      const leaseMs = 3_000;
      const { params, heartbeat, worker } = await readyHeartbeat(Date.now() + leaseMs, {
        leaseMs,
        expiresAt: Date.now() + leaseMs,
      });
      const outcome = heartbeat.verify().catch((error: unknown) => error);
      if (delayed === "reply") {
        await request(worker);
      }
      await vi.advanceTimersByTimeAsync(1_500);
      expect(params.onLost).not.toHaveBeenCalled();
      Atomics.store(worker.shared, state.expiresAt, BigInt(Date.now() + leaseMs));
      await vi.advanceTimersByTimeAsync(1_500);
      expectMessage(
        await outcome,
        "phase=verify, trigger=deadline, requestId=1, elapsedMs=3000",
        "operationRemainingMs=0, leaseRemainingMs=1500",
        "status=1",
      );
      expect(params.onLost).toHaveBeenCalledOnce();
      preparation.resolve(() => {});
      await vi.advanceTimersByTimeAsync(0);
      if (delayed === "ownership preparation") {
        expect(controls.prepareAccess).toHaveBeenCalledOnce();
        expect(worker.messages).toEqual([]);
      }
    },
  );
});
