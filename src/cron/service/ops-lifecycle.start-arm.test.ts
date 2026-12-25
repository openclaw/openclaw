import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { performance as monotonicPerformance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import {
  createDueIsolatedJob,
  noopLogger,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import type { CliDeps } from "../../cli/deps.types.js";
import type { GatewayCronState } from "../../gateway/server-cron-contract.js";
import { createLazyGatewayCronState } from "../../gateway/server-cron-lazy.js";
import type {
  SqliteWorkerCommand,
  SqliteWorkerRequest,
} from "../../infra/sqlite-worker-contract.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import type { OpenClawStateWorkerOperations } from "../../state/openclaw-state-worker-contract.js";
import { retainOpenClawStateWorkerLease } from "../../state/openclaw-state-worker-lease.js";
import { getOpenClawStateWorkerOwner } from "../../state/openclaw-state-worker-owner.js";
import * as leaseStore from "../../state/openclaw-state-worker-store.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../test-utils/gateway-scheduler-clock.js";
import { createCronServiceWithStateForTest } from "../service.test-harness.js";
import { loadCronStore, publishCronJobsStoreMutation, saveCronStore } from "../store.js";
import { cronStoreKey } from "../store/key.js";
import { saveCronStoreInDatabase } from "../store/save.kernel.js";
import { waitForCronRunQueue } from "./run-queue.js";
import { captureCronSchedulerWakeForTest } from "./scheduler-actor.test-support.js";
import type { CronServiceDeps } from "./state.js";

const gateway = vi.hoisted(() => ({ state: undefined as GatewayCronState | undefined }));
vi.mock("../../gateway/server-cron.js", () => ({
  buildGatewayCronService: () => gateway.state,
}));
vi.mock("node:diagnostics_channel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:diagnostics_channel")>();
  const pressure = actual.channel(Symbol("disabled-cron-retirement"));
  return {
    ...actual,
    channel: (name: string | symbol) =>
      name === "openclaw.memory.critical" ? pressure : actual.channel(name),
  };
});

const fixtures = setupCronRegressionFixtures({ prefix: "cron-start-arm-" });

function captureStartupWorker(onSchedulerStop?: (storeKey: string) => void) {
  const carrier = createDeferred<Worker>();
  // oxlint-disable-next-line typescript/unbound-method -- Preserve the real Worker receiver.
  const postMessage = Worker.prototype.postMessage;
  const capture = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
    this: Worker,
    request: SqliteWorkerRequest,
    transferList,
  ) {
    if (request.type === "execute") {
      const command = deserialize(
        request.input,
      ) as SqliteWorkerCommand<OpenClawStateWorkerOperations>;
      if (command.type === "cron.schedulerStart") {
        carrier.resolve(this);
      } else if (command.type === "cron.schedulerStop") {
        onSchedulerStop?.(command.input.storeKey);
      }
    }
    postMessage.call(this, request, transferList);
  });
  return { capture, worker: carrier.promise };
}

async function expectIdleWorkerExit(carrier: Promise<Worker>, signal: AbortSignal) {
  const worker = await withinTest(carrier, signal);
  const exited = once(worker, "exit");
  const pressure = channel("openclaw.memory.critical");
  expect(pressure.hasSubscribers).toBe(true);
  const pressureTimer = setInterval(() => pressure.publish(undefined), 1_000);
  try {
    pressure.publish(undefined);
    await withinTest(exited, signal);
  } finally {
    clearInterval(pressureTimer);
  }
  expect(worker.threadId).toBe(-1);
}

it("reclaims a disabled scheduler's worker before stop and still accepts manual runs", async ({
  signal,
}) => {
  vi.useRealTimers();
  const { storePath } = fixtures.makeStorePath();
  const now = Date.now();
  const job = createDueIsolatedJob({ id: "manual-after-retirement", nowMs: now, nextRunAtMs: now });
  job.sessionTarget = "main";
  job.payload = { kind: "systemEvent", text: job.id };
  await saveCronStore(storePath, { version: 1, jobs: [job] });
  const runSessionEvent = vi.fn<NonNullable<CronServiceDeps["runSessionEvent"]>>(async () => ({
    status: "ok",
  }));
  const scheduler = createTestGatewayScheduler();
  const { cron, state } = createCronServiceWithStateForTest({
    scheduler,
    storePath,
    cronEnabled: false,
    log: noopLogger,
    enqueueSystemEvent: vi.fn(),
    runSessionEvent,
    runIsolatedAgentJob: vi.fn(),
  });
  const { capture, worker } = captureStartupWorker();
  try {
    await cron.start();
    expect(runSessionEvent).not.toHaveBeenCalled();
    expect(await cron.status()).toMatchObject({ enabled: false, jobs: 1, nextWakeAtMs: null });
    await expectIdleWorkerExit(worker, signal);
    await expect(cron.run(job.id, "force")).resolves.toEqual({ ok: true, ran: true });
    expect(runSessionEvent).toHaveBeenCalledOnce();
  } finally {
    capture.mockRestore();
    cron.stop();
    await state.schedulerDrain;
    await scheduler.stop();
  }
}, 10_000);

for (const failAdmission of [false, true]) {
  it(`retires an empty enabled scheduler's worker and delivers the first provisioned job once (first lease admission fails: ${failAdmission})`, async ({
    signal,
  }) => {
    vi.useRealTimers();
    const { storePath } = fixtures.makeStorePath();
    const scheduler = createTestGatewayScheduler();
    const finished = createDeferred();
    const runSessionEvent = vi.fn<NonNullable<CronServiceDeps["runSessionEvent"]>>(async () => ({
      status: "ok",
    }));
    const { cron, state } = createCronServiceWithStateForTest({
      scheduler,
      storePath,
      nowMs: Date.now,
      cronEnabled: true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      runSessionEvent,
      runIsolatedAgentJob: vi.fn(),
      onEvent: (event) => {
        if (event.jobId === "provisioned-after-retirement" && event.action === "finished") {
          finished.resolve();
        }
      },
    });
    let provisionDuringRelease: (() => void) | undefined;
    const { capture, worker } = captureStartupWorker((storeKey) => {
      if (storeKey === cronStoreKey(storePath)) {
        const provision = provisionDuringRelease;
        provisionDuringRelease = undefined;
        provision?.();
      }
    });
    try {
      await cron.start();
      expect(await cron.status()).toMatchObject({ enabled: true, jobs: 0, nextWakeAtMs: null });
      await expectIdleWorkerExit(worker, signal);
      const now = Date.now();
      const job = createDueIsolatedJob({
        id: "provisioned-after-retirement",
        nowMs: now,
        nextRunAtMs: now + 1_000,
      });
      job.agentId = "main";
      job.sessionTarget = "main";
      job.payload = { kind: "systemEvent", text: job.id };
      const open = vi.fn(async () => {
        throw new Error("injected worker capacity refusal");
      });
      const retainOperation = vi.fn(() => () => {});
      provisionDuringRelease = () => {
        if (failAdmission) {
          vi.spyOn(leaseStore, "createOpenClawStateWorkerLease").mockImplementationOnce(
            (context, finalize, onNativeLost) =>
              retainOpenClawStateWorkerLease(
                context,
                { open, retainOperation },
                finalize,
                onNativeLost,
              ),
          );
        }
        runOpenClawStateWriteTransaction((database) => {
          saveCronStoreInDatabase(database, cronStoreKey(storePath), { version: 1, jobs: [job] });
          publishCronJobsStoreMutation(storePath, database.db);
        });
      };
      cron.pauseScheduling();
      cron.resumeScheduling();
      await withinTest(finished.promise, signal);
      await waitForCronRunQueue(state);
      expect(open).toHaveBeenCalledTimes(failAdmission ? 1 : 0);
      expect(retainOperation).not.toHaveBeenCalled();
      expect(runSessionEvent).toHaveBeenCalledOnce();
      expect((await loadCronStore(storePath)).jobs[0]).toMatchObject({
        id: job.id,
        enabled: false,
        state: { lastRunStatus: "ok" },
      });
    } finally {
      capture.mockRestore();
      cron.stop();
      await state.schedulerDrain;
      await scheduler.stop();
    }
  }, 15_000);
}

it.for(["opens", "rejects"] as const)(
  "restarts and delivers a timed job after stopping while the replacement lease %s",
  { timeout: 15_000 },
  async (outcome, { signal }) => {
    vi.useRealTimers();
    const { storePath } = fixtures.makeStorePath();
    const scheduler = createTestGatewayScheduler();
    const entered = createDeferred();
    const releaseOpen = createDeferred();
    const finished = createDeferred();
    const runSessionEvent = vi.fn<NonNullable<CronServiceDeps["runSessionEvent"]>>(async () => ({
      status: "ok",
    }));
    const { cron, state } = createCronServiceWithStateForTest({
      scheduler,
      storePath,
      defaultAgentId: "main",
      nowMs: Date.now,
      cronEnabled: true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      runSessionEvent,
      runIsolatedAgentJob: vi.fn(),
      onEvent: (event) => {
        if (event.action === "finished") {
          finished.resolve();
        }
      },
    });
    const { capture, worker } = captureStartupWorker();
    try {
      await cron.start();
      await expectIdleWorkerExit(worker, signal);
      const owner = getOpenClawStateWorkerOwner();
      const leases = vi.spyOn(leaseStore, "createOpenClawStateWorkerLease");
      for (const replacement of [false, true]) {
        leases.mockImplementationOnce((context, finalize, onNativeLost) =>
          retainOpenClawStateWorkerLease(
            context,
            {
              open: async (captured) => {
                if (!replacement) {
                  throw new Error("injected initial admission refusal");
                }
                entered.resolve();
                await releaseOpen.promise;
                if (outcome === "rejects") {
                  throw new Error("injected replacement admission refusal");
                }
                return await owner.open(captured);
              },
              retainOperation: (store, listener) => owner.retainOperation(store, listener),
            },
            finalize,
            onNativeLost,
          ),
        );
      }
      cron.pauseScheduling();
      cron.resumeScheduling();
      await withinTest(entered.promise, signal);
      cron.stop();
      releaseOpen.resolve();
      await withinTest(state.schedulerDrain, signal);
      expect(state.schedulerStarted, "the stopped generation was published as started").toBe(false);
      const beforeRestart = leases.mock.calls.length;
      await cron.start();
      expect(
        leases.mock.calls.length,
        "restart reused a disposed scheduler connection",
      ).toBeGreaterThan(beforeRestart);
      const job = await cron.add({
        name: "timed-after-restart",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(Date.now() + 1_000).toISOString() },
        sessionTarget: "main",
        wakeMode: "now",
        payload: { kind: "systemEvent", text: "timed-after-restart" },
      });
      await withinTest(finished.promise, signal);
      await waitForCronRunQueue(state);
      expect(runSessionEvent).toHaveBeenCalledOnce();
      expect((await loadCronStore(storePath)).jobs).toMatchObject([
        { id: job.id, enabled: false, state: { lastRunStatus: "ok" } },
      ]);
    } finally {
      releaseOpen.resolve();
      capture.mockRestore();
      cron.stop();
      await state.schedulerDrain;
      await scheduler.stop();
    }
  },
);

it("joins a disabled scheduler borrow when stopped during its native command", async ({
  signal,
}) => {
  vi.useRealTimers();
  using clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const { storePath } = fixtures.makeStorePath();
  const scheduler = createTestGatewayScheduler();
  const { cron, state } = createCronServiceWithStateForTest({
    scheduler,
    storePath,
    cronEnabled: false,
    log: noopLogger,
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(),
  });
  const entered = createDeferred<Worker>();
  let forward: (() => void) | undefined;
  // oxlint-disable-next-line typescript/unbound-method -- Preserve the real Worker receiver.
  const postMessage = Worker.prototype.postMessage;
  const capture = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
    this: Worker,
    request: SqliteWorkerRequest,
    transferList,
  ) {
    if (request.type === "execute" && deserialize(request.input).type === "cron.schedulerStart") {
      forward = () => {
        forward = undefined;
        postMessage.call(this, request, transferList);
      };
      entered.resolve(this);
      return;
    }
    postMessage.call(this, request, transferList);
  });
  const started = cron.start();
  try {
    const worker = await withinTest(
      awaitGateBeforeSettlement(
        entered.promise,
        started,
        "Scheduler never reached native dispatch",
      ),
      signal,
    );
    cron.pauseScheduling();
    cron.stop();
    let drained = false;
    void state.schedulerDrain.then(() => {
      drained = true;
    });
    await nextTurn();
    expect(drained).toBe(false);
    forward!();
    await withinTest(Promise.all([started, state.schedulerDrain]), signal);
    expect(state.schedulerStarted).toBe(false);
    expect(state.stopped).toBe(true);
    const exited = once(worker, "exit");
    clock.mockReturnValue(1_000);
    channel("openclaw.memory.critical").publish(undefined);
    await withinTest(exited, signal);
    expect(worker.threadId).toBe(-1);
  } finally {
    forward?.();
    capture.mockRestore();
    cron.stop();
    await Promise.allSettled([started, state.schedulerDrain]);
    await scheduler.stop();
  }
}, 10_000);

it.each([false, true])(
  "delivers future jobs after suspension (write failure=%s)",
  async (failWrite) => {
    const { storePath } = fixtures.makeStorePath();
    const now = Date.now();
    const jobs = [
      createDueIsolatedJob({ id: "overdue", nowMs: now, nextRunAtMs: now - 30_000 }),
      createDueIsolatedJob({ id: "upcoming", nowMs: now, nextRunAtMs: now + 132_000 }),
    ];
    for (const job of jobs) {
      job.sessionTarget = "main";
      job.payload = { kind: "systemEvent", text: job.id };
    }
    await saveCronStore(storePath, { version: 1, jobs });
    const database = openOpenClawStateDatabase().db;
    if (failWrite) {
      database.exec(`
      CREATE TRIGGER reject_startup_terminal_write
      AFTER UPDATE ON cron_jobs
      WHEN NEW.job_id = 'overdue' AND json_extract(NEW.state_json, '$.lastRunStatus') = 'ok'
      BEGIN
        SELECT RAISE(ABORT, 'injected terminal write failure');
      END;
    `);
    }
    const runSessionEvent = vi.fn<NonNullable<CronServiceDeps["runSessionEvent"]>>(async () => ({
      status: "ok",
    }));
    const clock = createGatewaySchedulerClock(now);
    const monotonicOffsetMs = monotonicPerformance.now() - clock.clock.now();
    using _ = vi
      .spyOn(monotonicPerformance, "now")
      .mockImplementation(() => clock.clock.now() + monotonicOffsetMs);
    const scheduler = createTestGatewayScheduler(clock.clock);
    const { cron: service, state } = createCronServiceWithStateForTest({
      scheduler,
      storePath,
      cronEnabled: true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      runSessionEvent,
      runIsolatedAgentJob: vi.fn(),
    });
    gateway.state = {
      cron: service,
      storePath,
      cronEnabled: true,
      reconcileExitWatchers: async () => {},
      reconcileStreamWatchers: async () => {},
      stopStreamWatchers: async () => {},
    };
    const { cron } = createLazyGatewayCronState({
      storePath,
      cfg: {},
      deps: {} as CliDeps,
      broadcast: vi.fn(),
      scheduler,
    });
    try {
      const { wake } = await captureCronSchedulerWakeForTest(() => cron.start());
      expect(runSessionEvent).not.toHaveBeenCalled();
      expect(service.getJob("overdue")?.state.nextRunAtMs).toBe(now - 30_000);
      expect(service.getJob("overdue")?.state.admissionDeferred?.retryAtMs).toBe(now + 120_000);
      clock.setTime(now + 120_000);
      await wake(state);
      await waitForCronRunQueue(state);
      if (failWrite) {
        const overdue = (await loadCronStore(storePath)).jobs.find((job) => job.id === "overdue");
        expect(overdue?.state.runningAtMs).toBe(now + 120_000);
        expect(overdue?.state.lastRunStatus).toBeUndefined();
      }
      const tick = async (delayMs: number, expected: string[], drain = true) => {
        clock.setTime(clock.clock.now() + delayMs);
        await wake(state);
        if (drain) {
          await waitForCronRunQueue(state);
        }
        expect(runSessionEvent.mock.calls.map(([request]) => request.text)).toEqual(expected);
      };
      database.exec("DROP TRIGGER IF EXISTS reject_startup_terminal_write");
      expect(runSessionEvent.mock.calls.map(([request]) => request.text)).toEqual(["overdue"]);
      cron.pauseScheduling();
      await tick(15_000, ["overdue"], false);
      cron.resumeScheduling();
      await tick(15_000, ["overdue", "upcoming"]);
      await tick(60_000, ["overdue", "upcoming"]);
    } finally {
      cron.stop();
      await scheduler.stop();
      database.exec("DROP TRIGGER IF EXISTS reject_startup_terminal_write");
    }
  },
);
