import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as cron from "../../test/helpers/cron/service-regression-fixtures.js";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  applyGatewayLaneConcurrency,
  resolveGatewayLaneConcurrency,
} from "../gateway/server-lanes.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import {
  enqueueCommandInLane,
  getCommandLaneSnapshot,
  setCommandLaneConcurrency,
} from "../process/command-queue.js";
import * as work from "../process/gateway-work-admission.js";
import { CommandLane } from "../process/lanes.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import * as stateWorker from "../state/openclaw-state-worker-store.js";
import * as clocks from "../test-utils/gateway-scheduler-clock.js";
import { createTestCronOperatorSource } from "./execution-context.test-support.js";
import { createNoopLogger, mockCronAvailableMemory } from "./service.test-harness.js";
import { handOver, start, stop } from "./service/ops-lifecycle.js";
import { remove, update } from "./service/ops-mutations.js";
import {
  captureCronProviderBackoff,
  watchCronProviderPushback,
} from "./service/provider-backoff.js";
import { wakeCronRunQueues } from "./service/run-queue-wake.js";
import { waitForCronRunQueue } from "./service/run-queue.js";
import { startCronScheduler } from "./service/scheduler-actor.js";
import { captureCronSchedulerWakeForTest } from "./service/scheduler-actor.test-support.js";
import { loadCronStore, saveCronStore } from "./store.js";
import { inspectActiveCronRunReceipt } from "./store/run-receipt-store.test-support.js";
import type { CronJob } from "./types.js";

const fixtures = cron.setupCronRegressionFixtures({ prefix: "cron-cross-tick-" });

function dueJob(id: string, nowMs: number, nextRunAtMs = nowMs) {
  return cron.createDueIsolatedJob({ id, nowMs, nextRunAtMs });
}

async function seedJobs(jobs: CronJob[]) {
  const store = fixtures.makeStorePath();
  await saveCronStore(store.storePath, { version: 1, jobs });
  return {
    ...store,
    receipt: (job: CronJob) =>
      inspectActiveCronRunReceipt({ storePath: store.storePath, jobId: job.id }),
  };
}

function blockedJob(id: string, nowMs: number, nextRunAtMs: number) {
  return {
    job: dueJob(id, nowMs, nextRunAtMs),
    started: createDeferred(),
    result: createDeferred(),
  };
}

afterEach(work.resetGatewayWorkAdmission);
beforeEach(() => {
  mockCronAvailableMemory(0);
});

it("runs the next future wake under its own Gateway root while an earlier batch runs", async () => {
  const t0 = Date.now();
  const clock = clocks.createGatewaySchedulerClock(t0);
  const scheduler = clocks.createTestGatewayScheduler(clock.clock);
  const a = blockedJob("timer-a", t0, t0 + 1_000);
  a.job.payload = { kind: "agentTurn", message: a.job.id, timeoutSeconds: 0 };
  const b = blockedJob("timer-b", t0, t0 + 1_500);
  const store = await seedJobs([a.job, b.job]);
  const run = async ({ job }: { job: CronJob }) => {
    const gate = expectDefined(
      [a, b].find((entry) => entry.job.id === job.id),
      `unexpected ${job.id}`,
    );
    gate.started.resolve();
    await gate.result.promise;
    return { status: "ok" as const, summary: job.id };
  };
  const state = cron.createCronRegressionState({
    scheduler,
    storePath: store.storePath,
    nowMs: clock.clock.now,
    runIsolatedAgentJob: run,
  });

  const { wake } = await captureCronSchedulerWakeForTest(() =>
    startCronScheduler(state, new Set()),
  );
  clock.setTime(t0 + 1_000);
  const tickA = wake(state);
  let tickB: Promise<void> | undefined;
  try {
    await a.started.promise;
    await tickA;
    expect(store.receipt(b.job)).toBeUndefined();
    clock.setTime(t0 + 1_500);
    tickB = wake(state);
    await b.started.promise;
    await tickB;

    expect(store.receipt(b.job)).toBeDefined();
    expect(work.getActiveGatewayRootWorkHolders()).toEqual(["cron:run (2)"]);

    a.result.resolve();
    b.result.resolve();
    await waitForCronRunQueue(state);
    expect(work.getActiveGatewayRootWorkCount()).toBe(0);
  } finally {
    a.result.resolve();
    b.result.resolve();
    await Promise.all([tickA, tickB]);
    stop(state);
    await scheduler.stop();
  }
});
it("retires a suspended timer across a scheduler stop and restart", async () => {
  let nowMs = Date.parse("2026-02-06T10:08:00.000Z");
  const job = dueJob("retired-scheduler-timer", nowMs, nowMs + 1_000);
  const store = await seedJobs([job]);

  const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const }));
  const state = cron.createCronRegressionState({
    storePath: store.storePath,
    nowMs: () => nowMs,
    runIsolatedAgentJob,
  });
  const { wake } = await captureCronSchedulerWakeForTest(() => start(state));
  const restartSignal = work.beginGatewayRestartSignalAdmission();
  expect(restartSignal).not.toBeNull();
  const retiredTimer = wake(state);

  try {
    stop(state);
    await retiredTimer;
    await start(state);
    nowMs += 1_000;

    expect(restartSignal?.rollback()).toBe(true);
    await retiredTimer;

    expect(runIsolatedAgentJob).not.toHaveBeenCalled();
    expect(work.getActiveGatewayRootWorkCount()).toBe(0);
    const persisted = (await loadCronStore(store.storePath)).jobs[0]?.state;
    expect(persisted?.nextRunAtMs).toBe(nowMs);
    expect(persisted?.queuedAtMs).toBeUndefined();
    expect(persisted?.runningAtMs).toBeUndefined();
  } finally {
    restartSignal?.rollback();
    stop(state);
    await retiredTimer;
  }
});

it("keeps a queued condition check pending through a graceful shutdown and restart", async () => {
  let nowMs = Date.parse("2026-02-06T10:08:00.000Z");
  const dueAtMs = nowMs + 1_000;
  const jobs = ["w1", "w2", "w3", "waiter"].map((id) =>
    Object.assign(dueJob(id, nowMs, dueAtMs), {
      schedule: { kind: "every" as const, everyMs: 300_000, anchorMs: dueAtMs },
      trigger: { script: "return { fire: false }" },
    }),
  );
  const store = await seedJobs(jobs);
  const release = createDeferred();
  const evaluated: string[] = [];
  const boot = () =>
    cron.createCronRegressionState({
      storePath: store.storePath,
      nowMs: () => nowMs,
      cronConfig: { triggers: { enabled: true } },
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      evaluateCronTrigger: async ({ job }) => {
        evaluated.push(job.id);
        await release.promise;
        return { kind: "evaluated", fire: false };
      },
    });
  const waiter = async () =>
    (await loadCronStore(store.storePath)).jobs.find((job) => job.id === "waiter")?.state;
  const first = boot();
  const running = await captureCronSchedulerWakeForTest(() => start(first));
  nowMs = dueAtMs;
  await running.wake(first);
  await vi.waitFor(() => expect(evaluated).toEqual(["w1", "w2", "w3"]));

  work.markGatewayRestartDraining("stop (SIGTERM)");
  release.resolve();
  await waitForCronRunQueue(first);
  stop(first);
  await first.schedulerDrain;
  expect(evaluated).toEqual(["w1", "w2", "w3"]);
  expect(await waiter()).toMatchObject({ nextRunAtMs: dueAtMs, queuedAtMs: dueAtMs });

  work.resetGatewayWorkAdmission();
  const second = boot();
  try {
    await start(second);
    await vi.waitFor(() => expect(evaluated).toEqual(["w1", "w2", "w3", "waiter"]));
    await waitForCronRunQueue(second);
    expect(await waiter()).toMatchObject({
      lastTriggerEvalAtMs: dueAtMs,
      nextRunAtMs: dueAtMs + 300_000,
    });
  } finally {
    stop(second);
  }
});

it.each([true, false])(
  "checks other watchers while in-conversation watchers wait for their busy conversation (operator source: %s)",
  async (withOperatorSource) => {
    let nowMs = Date.parse("2026-02-06T10:08:00.000Z");
    const dueAtMs = nowMs + 1_000;
    const conversation = "agent:main:busy-conversation";
    const jobs = ["c1", "c2", "c3", "free"].map((id) =>
      Object.assign(dueJob(id, nowMs, dueAtMs), {
        schedule: { kind: "every" as const, everyMs: 300_000, anchorMs: dueAtMs },
        trigger: { script: "return { fire: false }" },
        ...(id === "free"
          ? {}
          : {
              sessionTarget: `session:${conversation}`,
              ...(withOperatorSource
                ? { operatorSource: createTestCronOperatorSource(conversation) }
                : {}),
            }),
      }),
    );
    const store = await seedJobs(jobs);
    const turn = createReplyOperation({
      sessionKey: conversation,
      sessionId: "parent-session",
      resetTriggered: false,
      turnKind: "visible",
    });
    const evaluated: string[] = [];
    const state = cron.createCronRegressionState({
      storePath: store.storePath,
      nowMs: () => nowMs,
      cronConfig: { triggers: { enabled: true } },
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      evaluateCronTrigger: async ({ job }) => {
        evaluated.push(job.id);
        return { kind: "evaluated", fire: false };
      },
    });
    const running = await captureCronSchedulerWakeForTest(() => start(state));
    try {
      nowMs = dueAtMs;
      await running.wake(state);
      await vi.waitFor(() => expect(evaluated).toEqual(["free"]));
      const waiting = (await loadCronStore(store.storePath)).jobs.filter(
        (job) => job.id !== "free",
      );
      expect(waiting.map((job) => job.state.runningAtMs)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);

      turn.complete();
      await vi.waitFor(() => expect(evaluated.toSorted()).toEqual(["c1", "c2", "c3", "free"]));
    } finally {
      turn.complete();
      await waitForCronRunQueue(state);
      stop(state);
    }
  },
);

it("queues a source-less one-shot for its busy session before launching the session event", async () => {
  let nowMs = Date.parse("2026-02-06T10:08:00.000Z");
  const dueAtMs = nowMs + 1_000;
  const conversation = "agent:main:busy-conversation";
  const job = Object.assign(dueJob("session-check", nowMs, dueAtMs), {
    schedule: { kind: "at" as const, at: new Date(dueAtMs).toISOString() },
    sessionTarget: `session:${conversation}`,
    payload: { kind: "agentTurn" as const, message: "Check the pending work." },
  });
  const store = await seedJobs([job]);
  const turn = createReplyOperation({
    sessionKey: conversation,
    sessionId: "parent-session",
    resetTriggered: false,
    turnKind: "visible",
  });
  const runSessionEvent = vi.fn(async () => ({ status: "ok" as const }));
  const state = cron.createCronRegressionState({
    storePath: store.storePath,
    nowMs: () => nowMs,
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    runSessionEvent,
  });
  const running = await captureCronSchedulerWakeForTest(() => start(state));
  try {
    nowMs = dueAtMs;
    await running.wake(state);
    expect(runSessionEvent).not.toHaveBeenCalled();

    turn.complete();
    await vi.waitFor(() => expect(runSessionEvent).toHaveBeenCalledOnce());
    await waitForCronRunQueue(state);
  } finally {
    turn.complete();
    await waitForCronRunQueue(state);
    stop(state);
  }
});

async function occupiedRunSlots(watcherIds: string[]) {
  let nowMs = Date.parse("2026-02-06T10:08:00.000Z");
  const dueAtMs = nowMs + 1_000;
  const longs = Array.from({ length: 8 }, (_, index) => dueJob(`long-${index}`, nowMs, dueAtMs));
  const watchers = watcherIds.map((id) =>
    Object.assign(dueJob(id, nowMs, dueAtMs), {
      schedule: { kind: "every" as const, everyMs: 300_000, anchorMs: dueAtMs },
      trigger: { script: "return { fire: true }" },
    }),
  );
  const store = await seedJobs([...longs, ...watchers]);
  const release = createDeferred();
  const finish = createDeferred();
  const started: string[] = [];
  const evaluated: string[] = [];
  const deps = {
    storePath: store.storePath,
    nowMs: () => nowMs,
    cronConfig: { triggers: { enabled: true } },
    runIsolatedAgentJob: async ({ job }: { job: CronJob }) => {
      started.push(job.id);
      if (job.id.startsWith("long-")) {
        await (job.id === "long-0" ? release : finish).promise;
      }
      return { status: "ok" as const, summary: job.id };
    },
    evaluateCronTrigger: async ({ job }: { job: CronJob }) => {
      evaluated.push(job.id);
      return { kind: "evaluated" as const, fire: job.id === "fires" };
    },
  };
  const state = cron.createCronRegressionState(deps);
  const fires = async () =>
    (await loadCronStore(store.storePath)).jobs.find((job) => job.id === "fires")?.state;
  async function wakeDueJobs() {
    const running = await captureCronSchedulerWakeForTest(() => start(state));
    nowMs = dueAtMs;
    await running.wake(state);
  }
  return { state, deps, longs, release, finish, started, evaluated, fires, wakeDueJobs };
}

it("checks conditions while every run slot is busy and runs a fired payload when one frees", async () => {
  const { state, longs, release, finish, started, evaluated, fires, wakeDueJobs } =
    await occupiedRunSlots(["quiet", "fires"]);
  try {
    await wakeDueJobs();
    await vi.waitFor(() => expect(evaluated).toEqual(["quiet", "fires"]));
    expect(started.toSorted()).toEqual(longs.map((job) => job.id).toSorted());
    await vi.waitFor(async () =>
      expect((await fires())?.runSlotWaitReceiptId).toEqual(expect.any(String)),
    );
    expect((await fires())?.conditionCheckReceiptId).toBeUndefined();
    expect(started).not.toContain("fires");

    release.resolve();
    await vi.waitFor(() => expect(started).toContain("fires"));
    expect(evaluated).toEqual(["quiet", "fires"]);
  } finally {
    release.resolve();
    finish.resolve();
    await waitForCronRunQueue(state);
    stop(state);
  }
});

it.each([
  ["description", { description: "new label" }, 1],
  ["no-op", { enabled: true }, 1],
  ["alert threshold", { failureAlert: { after: 2 } }, 1],
  ["inherited threshold", { failureAlert: { after: 2 } }, 1],
  ["before parking", { payload: { kind: "agentTurn", message: "different" } }, 1],
  ["changed work", { payload: { kind: "agentTurn", message: "different" } }, 0],
  ["disabled", { enabled: false }, 0],
  ["removed", undefined, 0],
  ["reset", undefined, 0],
] as const)("settles a parked one-shot once after a %s edit", async (action, patch, calls) => {
  const session = new AbortController();
  const nowMs = Date.now();
  const job = dueJob("once", nowMs);
  if (action !== "inherited threshold") {
    job.failureAlert = { after: 1 };
  }
  const store = await seedJobs([job]);
  const replacement = createDeferred();
  const execute = vi.fn();
  const state = cron.createCronRegressionState({
    storePath: store.storePath,
    nowMs: () => nowMs,
    cronConfig: { failureAlert: { enabled: true, after: 1, channel: "last" } },
    runIsolatedAgentJob: async ({ waitForReplacement }) => {
      if (action === "before parking") {
        await update(state, job.id, patch);
      }
      await waitForReplacement?.(replacement.promise, session.signal);
      execute();
      return { status: "ok" };
    },
  });
  try {
    await start(state);
    await vi.waitFor(async () =>
      expect(
        (await loadCronStore(store.storePath)).jobs[0]?.state.runSlotWaitReceiptId,
      ).toBeTruthy(),
    );
    if (action === "reset") {
      session.abort(new Error("Session reset"));
    } else if (action === "removed") {
      await remove(state, job.id);
    } else if (action !== "before parking") {
      await update(state, job.id, patch);
    }
  } finally {
    replacement.resolve();
    await waitForCronRunQueue(state);
    stop(state);
  }
  expect(execute).toHaveBeenCalledTimes(calls);
  if (action === "reset") {
    expect((await loadCronStore(store.storePath)).jobs[0]?.enabled).toBe(false);
  }
});

it("lends replacement slots to a command and re-admits fired jobs without repeating conditions", async () => {
  let nowMs = Date.now();
  const due = nowMs + 1_000;
  const jobs = Array.from({ length: 8 }, (_, i) => ({
    ...dueJob(`wait-${i}`, nowMs, due),
    schedule: { kind: "every" as const, everyMs: 300_000, anchorMs: due },
    trigger: { script: "return { fire: true }" },
  }));
  const command = dueJob("command", nowMs, due + 1_000);
  command.payload = { kind: "command", argv: ["true"] };
  const store = await seedJobs([...jobs, command]);
  const replacement = createDeferred();
  const finish = createDeferred();
  const releaseCommand = createDeferred();
  const resumed: string[] = [];
  const evaluated = vi.fn(async () => ({ kind: "evaluated" as const, fire: true }));
  const runCommandJob = vi.fn(async () => {
    await releaseCommand.promise;
    return { status: "ok" as const };
  });
  const state = cron.createCronRegressionState({
    storePath: store.storePath,
    nowMs: () => nowMs,
    cronConfig: { triggers: { enabled: true } },
    evaluateCronTrigger: evaluated,
    runCommandJob,
    runIsolatedAgentJob: async ({ job, waitForReplacement }) => {
      await waitForReplacement?.(replacement.promise);
      resumed.push(job.id);
      await finish.promise;
      return { status: "ok" };
    },
  });
  const running = await captureCronSchedulerWakeForTest(() => start(state));
  try {
    nowMs = due;
    await running.wake(state);
    await vi.waitFor(() => expect(evaluated).toHaveBeenCalledTimes(8));
    nowMs += 1_000;
    await running.wake(state);
    await vi.waitFor(() => expect(runCommandJob).toHaveBeenCalledOnce());
    replacement.resolve();
    await vi.waitFor(() => expect(resumed).toHaveLength(7));
    releaseCommand.resolve();
    await vi.waitFor(() => expect(resumed.toSorted()).toEqual(jobs.map((job) => job.id)));
    expect(evaluated).toHaveBeenCalledTimes(8);
  } finally {
    replacement.resolve();
    releaseCommand.resolve();
    finish.resolve();
    await waitForCronRunQueue(state);
    stop(state);
  }
});

it("retries a timed condition after a transient run-slot error without evaluating it again", async () => {
  let nowMs = Date.parse("2026-02-06T10:08:00.000Z");
  const dueAtMs = nowMs + 1_000;
  const job = Object.assign(dueJob("timed-condition", nowMs, dueAtMs), {
    schedule: { kind: "every" as const, everyMs: 300_000, anchorMs: dueAtMs },
    trigger: { script: "return { fire: true }" },
  });
  const store = await seedJobs([job]);
  const log = createNoopLogger();
  const evaluateCronTrigger = vi.fn(async () => ({ kind: "evaluated" as const, fire: true }));
  const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const }));
  const state = cron.createCronRegressionState({
    storePath: store.storePath,
    nowMs: () => nowMs,
    cronConfig: { triggers: { enabled: true } },
    log,
    evaluateCronTrigger,
    runIsolatedAgentJob,
  });
  const running = await captureCronSchedulerWakeForTest(() => start(state));
  const runWorker = stateWorker.runOpenClawStateWorkerOperation;
  let attempts = 0;
  using _ = vi
    .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
    .mockImplementation((context, run, options) =>
      runWorker(
        context,
        (scope) =>
          run({
            ...scope,
            execute: async (command, executeOptions) => {
              if (command.type === "cron.reconcileRunSlot" && ++attempts === 1) {
                throw new Error("temporary run-slot storage failure");
              }
              return scope.execute(command, executeOptions);
            },
          }),
        options,
      ),
    );
  try {
    nowMs = dueAtMs;
    await running.wake(state);
    await vi.waitFor(() =>
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: job.id }),
        "cron: run slot request failed; still waiting",
      ),
    );
    expect(attempts).toBe(1);
    expect(evaluateCronTrigger).toHaveBeenCalledOnce();
    expect(runIsolatedAgentJob).not.toHaveBeenCalled();

    wakeCronRunQueues(state);
    await vi.waitFor(() => expect(runIsolatedAgentJob).toHaveBeenCalledOnce());
    await waitForCronRunQueue(state);
    expect(attempts).toBeGreaterThan(1);
    expect(evaluateCronTrigger).toHaveBeenCalledOnce();
    expect((await loadCronStore(store.storePath)).jobs[0]?.state.lastRunStatus).toBe("ok");
  } finally {
    stop(state);
    await waitForCronRunQueue(state);
  }
});

it.each([
  ["a cron config reload keeps", true],
  ["a stop ends", false],
])("%s a fired condition's wait for a run slot", async (_name, reload) => {
  const { state, deps, release, finish, started, fires, wakeDueJobs } = await occupiedRunSlots([
    "fires",
  ]);
  const replacement = cron.createCronRegressionState(deps);
  try {
    await wakeDueJobs();
    await vi.waitFor(async () =>
      expect((await fires())?.runSlotWaitReceiptId).toEqual(expect.any(String)),
    );

    if (reload) {
      handOver(state);
      await start(replacement);
    } else {
      stop(state);
    }
    release.resolve();
    finish.resolve();
    await waitForCronRunQueue(state);
    expect(started.includes("fires")).toBe(reload);
  } finally {
    release.resolve();
    finish.resolve();
    await waitForCronRunQueue(state);
    stop(state);
    stop(replacement);
  }
});

it("wakes a parked job after the first post-publication drain is busy", async () => {
  const store = await seedJobs([dueJob("busy", Date.now())]);
  const publication = createDeferred();
  const execute = vi.fn();
  const session = new AbortController();
  const state = cron.createCronRegressionState({
    storePath: store.storePath,
    runIsolatedAgentJob: async ({ waitForReplacement }) => {
      await waitForReplacement?.(publication.promise, session.signal);
      execute();
      return { status: "ok" };
    },
  });
  try {
    await start(state);
    await vi.waitFor(async () =>
      expect(
        (await loadCronStore(store.storePath)).jobs[0]?.state.runSlotWaitReceiptId,
      ).toBeTruthy(),
    );
    let failed = false;
    const runWorker = stateWorker.runOpenClawStateWorkerOperation;
    using _ = vi
      .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
      .mockImplementation((context, run, options) =>
        runWorker(
          context,
          (scope) =>
            run({
              ...scope,
              execute: async (command, executeOptions) => {
                if (!failed && command.type === "cron.drainQueue") {
                  failed = true;
                  throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
                }
                return scope.execute(command, executeOptions);
              },
            }),
          options,
        ),
      );
    publication.resolve();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(failed).toBe(true);
  } finally {
    session.abort();
    publication.resolve();
    await waitForCronRunQueue(state);
    stop(state);
  }
});

it("resumes a job that parks after the successor scheduler starts", async () => {
  const store = await seedJobs([dueJob("late", Date.now())]);
  const entered = createDeferred();
  const park = createDeferred();
  const publication = createDeferred();
  const execute = vi.fn();
  const session = new AbortController();
  const state = cron.createCronRegressionState({
    storePath: store.storePath,
    runIsolatedAgentJob: async ({ waitForReplacement }) => {
      entered.resolve();
      await park.promise;
      await waitForReplacement?.(publication.promise, session.signal);
      execute();
      return { status: "ok" };
    },
  });
  const successor = cron.createCronRegressionState({
    storePath: store.storePath,
    runIsolatedAgentJob: state.deps.runIsolatedAgentJob,
  });
  try {
    await start(state);
    await entered.promise;
    handOver(state);
    await start(successor);
    park.resolve();
    await vi.waitFor(async () =>
      expect(
        (await loadCronStore(store.storePath)).jobs[0]?.state.runSlotWaitReceiptId,
      ).toBeTruthy(),
    );
    publication.resolve();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  } finally {
    session.abort();
    park.resolve();
    publication.resolve();
    await waitForCronRunQueue(state);
    stop(state);
    stop(successor);
  }
});

it("starts one run past the eight default slots per drain while 1 GiB is free", async () => {
  let nowMs = Date.parse("2026-02-06T10:08:00.000Z");
  const dueAtMs = nowMs + 1_000;
  const store = await seedJobs(
    Array.from({ length: 12 }, (_, index) => dueJob(`job-${index}`, nowMs, dueAtMs)),
  );
  const finish = createDeferred();
  const started: string[] = [];
  const state = cron.createCronRegressionState({
    storePath: store.storePath,
    nowMs: () => nowMs,
    runIsolatedAgentJob: async ({ job }: { job: CronJob }) => {
      started.push(job.id);
      await finish.promise;
      return { status: "ok" as const, summary: job.id };
    },
  });
  const free = mockCronAvailableMemory(1024 ** 3);
  const running = await captureCronSchedulerWakeForTest(() => start(state));
  try {
    nowMs = dueAtMs;
    await running.wake(state);
    await vi.waitFor(() => expect(started).toHaveLength(9));
    await running.wake(state);
    await vi.waitFor(() => expect(started).toHaveLength(10));
    free.mockReturnValue(1024 ** 3 - 1);
    await running.wake(state);
    expect(started).toHaveLength(10);
  } finally {
    finish.resolve();
    await waitForCronRunQueue(state);
    stop(state);
  }
});

const rateLimited = (provider = "stand-in") =>
  emitAgentEvent({
    runId: "attempt",
    stream: "lifecycle",
    data: {
      phase: "error",
      errorObservation: { provider, failoverReason: "rate_limit" },
    },
  });

it("recovers after default runs finish and resumes the same parked condition", async () => {
  let nowMs = Date.now();
  const dueAtMs = nowMs + 1_000;
  const waits = dueJob("waits", nowMs, dueAtMs + 1_000);
  waits.schedule = { kind: "every", everyMs: 300_000, anchorMs: dueAtMs + 1_000 };
  waits.trigger = { script: "return { fire: true }" };
  const healthy = dueJob("healthy", nowMs, dueAtMs + 2_000);
  const store = await seedJobs([
    ...Array.from({ length: 16 }, (_, index) => dueJob(`burst-${index}`, nowMs, dueAtMs)),
    waits,
    healthy,
  ]);
  const finish = createDeferred();
  const finishDefault = createDeferred();
  const started: string[] = [];
  const evaluateCronTrigger = vi.fn(async () => ({ kind: "evaluated" as const, fire: true }));
  const state = cron.createCronRegressionState({
    storePath: store.storePath,
    nowMs: () => nowMs,
    cronConfig: { triggers: { enabled: true } },
    evaluateCronTrigger,
    runIsolatedAgentJob: async ({ job, providerRunSlot, abortSignal }) => {
      const provider = job.id === healthy.id ? "healthy" : "stand-in";
      if (providerRunSlot && !providerRunSlot.tryStart(provider)) {
        await providerRunSlot.wait(provider, expectDefined(abortSignal, "cron run abort signal"));
      }
      const position = started.push(job.id);
      if (job.id !== healthy.id) {
        await (position <= 8 ? finishDefault : finish).promise;
      }
      return { status: "ok" as const };
    },
  });
  const sessions = holdCronSessions(finish.promise);
  const { wake } = await captureCronSchedulerWakeForTest(() => start(state));
  try {
    nowMs = dueAtMs;
    await wake(state);
    await vi.waitFor(() => expect(started).toHaveLength(8));
    mockCronAvailableMemory(1024 ** 3);
    for (let count = 9; count <= 16; count++) {
      await wake(state);
      await vi.waitFor(() => expect(started).toHaveLength(count));
    }
    rateLimited();
    const jobs = async () => (await loadCronStore(store.storePath)).jobs;
    finishDefault.resolve();
    await vi.waitFor(async () => {
      expect((await jobs()).filter((job) => job.state.runningAtMs !== undefined)).toHaveLength(8);
    });
    nowMs += 1_000;
    await wake(state);
    let parkedReceipt: string | undefined;
    await vi.waitFor(async () => {
      const job = (await jobs()).find(({ id }) => id === waits.id);
      parkedReceipt = job?.state.runSlotWaitReceiptId;
      expect(parkedReceipt).toEqual(expect.any(String));
      expect(job?.state.runningReceiptId).toBe(parkedReceipt);
    });
    nowMs += 1_000;
    await wake(state);
    await vi.waitFor(() => expect(started).toContain(healthy.id));
    expect(started).not.toContain(waits.id);
    await vi.waitFor(async () => {
      expect((await jobs()).find(({ id }) => id === healthy.id)?.state.lastRunStatus).toBe("ok");
    });
    vi.setSystemTime(Date.now() + 60_000);
    await wake(state);
    await vi.waitFor(() => expect(started).toContain(waits.id));
    expect(store.receipt(waits)?.receiptId).toBe(parkedReceipt);
    expect(evaluateCronTrigger).toHaveBeenCalledOnce();
  } finally {
    finishDefault.resolve();
    finish.resolve();
    stop(state);
    await Promise.all(sessions);
    await state.schedulerDrain;
  }
});

function holdCronSessions(until: Promise<unknown>) {
  setCommandLaneConcurrency(CommandLane.CronNested, 16);
  return Array.from({ length: 9 }, () =>
    enqueueCommandInLane(CommandLane.CronNested, async () => await until),
  );
}

it("moves an extra slot to the fallback provider and limits new runs on that provider", async () => {
  let nowMs = Date.now();
  const dueAtMs = nowMs + 1_000;
  const store = await seedJobs([
    ...Array.from({ length: 8 }, (_, index) => dueJob(`base-${index}`, nowMs, dueAtMs)),
    dueJob("switches", nowMs, dueAtMs + 1_000),
    dueJob("waiting-destination", nowMs, dueAtMs + 2_000),
    dueJob("fresh-source", nowMs, dueAtMs + 2_000),
  ]);
  const finish = createDeferred();
  const switched = createDeferred();
  const fallBack = createDeferred();
  const finishFallback = createDeferred();
  const started: string[] = [];
  const state = cron.createCronRegressionState({
    storePath: store.storePath,
    nowMs: () => nowMs,
    runIsolatedAgentJob: async ({ job, providerRunSlot, onExecutionStarted, abortSignal }) => {
      const provider = job.id === "waiting-destination" ? "destination" : "source";
      if (providerRunSlot && !providerRunSlot.tryStart(provider)) {
        await providerRunSlot.wait(provider, expectDefined(abortSignal, "cron run abort signal"));
      }
      started.push(job.id);
      if (job.id === "switches") {
        await fallBack.promise;
        onExecutionStarted?.({
          jobId: job.id,
          provider: "destination",
          isFallback: true,
        });
        switched.resolve();
        await finishFallback.promise;
      } else {
        await finish.promise;
      }
      return { status: "ok" as const };
    },
  });
  const sessions = holdCronSessions(finish.promise);
  const { wake } = await captureCronSchedulerWakeForTest(() => start(state));
  const advance = async (ms: number) => {
    nowMs += ms;
    await wake(state);
  };
  try {
    await advance(1_000);
    await vi.waitFor(() => expect(started).toHaveLength(8));
    rateLimited("source");
    rateLimited("destination");
    vi.setSystemTime(Date.now() + 60_000);
    mockCronAvailableMemory(1024 ** 3);
    await advance(1_000);
    await vi.waitFor(() => expect(started).toContain("switches"));
    fallBack.resolve();
    await switched.promise;
    await advance(1_000);
    await vi.waitFor(() => expect(started).toContain("fresh-source"));
    expect(started).not.toContain("waiting-destination");
    finishFallback.resolve();
    await vi.waitFor(() => expect(started).toContain("waiting-destination"));
  } finally {
    fallBack.resolve();
    finishFallback.resolve();
    finish.resolve();
    stop(state);
    await Promise.all(sessions);
    await state.schedulerDrain;
  }
});

it("counts hook sessions sharing automation's budget when a provider pushes back", async () => {
  applyGatewayLaneConcurrency(resolveGatewayLaneConcurrency({ hooks: { enabled: true } }));
  const end = createDeferred();
  const sessions = [CommandLane.CronNested, CommandLane.HookDispatch].flatMap((lane) =>
    Array.from({ length: 8 }, () => enqueueCommandInLane(lane, async () => await end.promise)),
  );
  const stopWatch = watchCronProviderPushback();
  try {
    await vi.waitFor(() =>
      expect(getCommandLaneSnapshot(CommandLane.CronNested).groupActive).toBe(16),
    );
    rateLimited();
    expect(captureCronProviderBackoff()?.allowances).toEqual([{ provider: "stand-in", slots: 0 }]);
  } finally {
    stopWatch();
    end.resolve();
    await Promise.all(sessions);
  }
});

it("starts the quiet minute again on pushback that cannot lower the limit", async () => {
  setCommandLaneConcurrency(CommandLane.CronNested, 16);
  const ends = Array.from({ length: 9 }, () => createDeferred());
  const sessions = ends.map((end) =>
    enqueueCommandInLane(CommandLane.CronNested, async () => await end.promise),
  );
  const inFlight = () => getCommandLaneSnapshot(CommandLane.CronNested).activeCount;
  const after = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const stopWatch = watchCronProviderPushback();
  try {
    await vi.waitFor(() => expect(inFlight()).toBe(9));
    rateLimited();
    expect(captureCronProviderBackoff()?.allowances).toEqual([{ provider: "stand-in", slots: 0 }]);
    ends[0]?.resolve();
    await sessions[0];
    after(50_000);
    rateLimited();
    after(10_000);
    expect(captureCronProviderBackoff()?.allowances).toEqual([{ provider: "stand-in", slots: 0 }]);
    after(50_000);
    expect(captureCronProviderBackoff()?.allowances).toEqual([{ provider: "stand-in", slots: 1 }]);
  } finally {
    stopWatch();
    ends.forEach((end) => end.resolve());
    await Promise.all(sessions);
  }
});
