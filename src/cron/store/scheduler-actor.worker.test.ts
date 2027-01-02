import { once } from "node:events";
import { BroadcastChannel } from "node:worker_threads";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_CRON_MAX_CONCURRENT_RUNS } from "../../config/cron-limits.js";
import { runWithSqliteWorkerStateContext } from "../../infra/sqlite-worker-state-context.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { projectCronRunHistoryPage } from "../run-history.js";
import type { CronJob, CronJobPatch } from "../types.js";
import { mutateCronJobsInWorker } from "./guarded-mutation.worker.js";
import { loadCronStoreFromDatabase } from "./load.kernel.js";
import { finalizeCronRunsInWorker } from "./run-finalization.worker.js";
import { readCronRunRecordsInDatabase } from "./run-history.kernel.js";
import { queueJob } from "./run-queue.test-support.js";
import { cancelCronRequestsInWorker } from "./run-queue.worker.js";
import { ensureCronRunReceiptSchema } from "./run-receipt-store.js";
import { recoverCronRunsInWorker } from "./run-recovery.worker.js";
import type { CronRunFinalizationOutcome } from "./runtime-worker.types.js";
import { saveCronStoreInDatabase } from "./save.kernel.js";
import type { CronSchedulerOperations, CronSchedulerSnapshot } from "./scheduler-actor.types.js";
import { runCronSchedulerInWorker, stopCronSchedulerInWorker } from "./scheduler-actor.worker.js";

const maintenanceFailure = vi.hoisted(() => ({ enabled: false }));

vi.mock("../../state/openclaw-state-db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/openclaw-state-db.js")>();
  const writeTransactionWithMaintenanceFailure: typeof actual.runOpenClawStateWriteTransaction = (
    operation,
    options,
    transactionOptions,
  ) => {
    if (
      maintenanceFailure.enabled &&
      transactionOptions?.operationLabel === "cron.schedule-unowned"
    ) {
      throw new Error("database is locked");
    }
    return actual.runOpenClawStateWriteTransaction(operation, options, transactionOptions);
  };
  return { ...actual, runOpenClawStateWriteTransaction: writeTransactionWithMaintenanceFailure };
});

const now = Date.parse("2026-10-11T12:00:00.000Z");
const minute = 60_000;
const snapshot: CronSchedulerSnapshot = {
  config: { cronEnabled: true, defaultAgentId: "main" },
};
let fixture: OpenClawTestState;
let database: ReturnType<typeof openOpenClawStateDatabase>;
const active = new Map<string, string>();
type StartOptions = Partial<CronSchedulerOperations["cron.schedulerStart"]["input"]>;
type TickInput = Omit<
  CronSchedulerOperations["cron.schedulerTick"]["input"],
  "storeKey" | "nowMs" | "monotonicMs"
>;
const cronSchedule = { kind: "cron", expr: "* * * * *", tz: "UTC", staggerMs: 0 } as const;
const jobIds = (runs: { job: CronJob }[]) => runs.map(({ job: entry }) => entry.id);
const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}-${i}`);
const immediate = (count: number) => ({
  snapshot: { ...snapshot, config: { ...snapshot.config, maxMissedJobsPerRestart: count } },
});
const jobSeries = (prefix: string, count: number, due: (index: number) => number) =>
  Array.from({ length: count }, (_, index) => job(`${prefix}-${index}`, due(index)));

beforeAll(async () => {
  fixture = await createOpenClawTestState({ label: "cron-scheduler-actor" });
  database = openOpenClawStateDatabase();
  ensureCronRunReceiptSchema(database.db);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(now);
});

afterEach(() => {
  for (const [channelName, storeKey] of active) {
    stopCronSchedulerInWorker({ storeKey, channelName });
  }
  active.clear();
  vi.useRealTimers();
});

afterAll(async () => {
  await fixture?.cleanup();
});

function job(id: string, dueAtMs: number, overrides: Partial<CronJob> = {}): CronJob {
  return queueJob(id, now, {
    createdAtMs: now - 24 * 60 * minute,
    updatedAtMs: now - 24 * 60 * minute,
    schedule: { kind: "every", everyMs: minute, anchorMs: dueAtMs },
    state: { nextRunAtMs: dueAtMs },
    ...overrides,
  });
}

function withinWorker<T>(run: () => T): T {
  return runWithSqliteWorkerStateContext(
    { environment: { ...fixture.env, OPENCLAW_STATE_DIR: fixture.stateDir } },
    run,
  );
}

function finishRun(
  storeKey: string,
  launch: Required<Pick<CronRunFinalizationOutcome, "job" | "runReceipt">>,
  endedAt: number,
  outcome: Partial<CronRunFinalizationOutcome> = {},
) {
  withinWorker(() =>
    finalizeCronRunsInWorker(database, {
      storeKey,
      snapshot: {
        nowMs: endedAt,
        defaultAgentId: "main",
        outcomes: [
          {
            jobId: launch.job.id,
            job: launch.job,
            runReceipt: launch.runReceipt,
            status: "ok",
            completionStatus: "succeeded",
            errorReason: undefined,
            deliveryState: {
              status: "not-requested",
              failureNotification: { status: "not-requested" },
            },
            startedAt: launch.runReceipt.startedAtMs,
            endedAt,
            ...outcome,
          },
        ],
      },
    }),
  );
}

function save(storeKey: string, jobs: CronJob[]) {
  withinWorker(() =>
    runOpenClawStateWriteTransaction(
      () => saveCronStoreInDatabase(database, storeKey, { version: 1, jobs }),
      { database, path: database.path, env: fixture.env },
    ),
  );
}

function storedScheduler(label: string, jobs: CronJob[]) {
  const storeKey = fixture.statePath("cron", `${label}.json`);
  const channelName = `cron-scheduler-test:${storeKey}`;
  save(storeKey, jobs);
  const run = (command: Parameters<typeof runCronSchedulerInWorker>[1]) =>
    withinWorker(() => runCronSchedulerInWorker(database, command));
  const start = (atMs = now, options: StartOptions = {}) => {
    active.set(options.channelName ?? channelName, storeKey);
    return run({
      type: "cron.schedulerStart",
      input: { storeKey, channelName, snapshot, nowMs: atMs, monotonicMs: 0, ...options },
    });
  };
  const read = () => loadCronStoreFromDatabase(database.db, storeKey).store.jobs;
  return {
    storeKey,
    channelName,
    start,
    read,
    job: (id: string) => read().find((entry) => entry.id === id)!,
    save: (entries: CronJob[]) => save(storeKey, entries),
    cancel: (receiptIds: string[], nowMs: number, reason: string) =>
      withinWorker(() =>
        cancelCronRequestsInWorker(database, { storeKey, receiptIds, nowMs, reason }),
      ),
    refresh: (
      input: Omit<
        CronSchedulerOperations["cron.schedulerRefresh"]["input"],
        "storeKey" | "monotonicMs"
      > & { monotonicMs?: number } = {},
    ) =>
      run({
        type: "cron.schedulerRefresh",
        input: { storeKey, channelName, nowMs: now, monotonicMs: 0, ...input },
      }),
    tick: (atMs: number, monotonicMs: number, input: TickInput = {}) =>
      run({
        type: "cron.schedulerTick",
        input: { storeKey, nowMs: atMs, monotonicMs, ...input },
      }),
    receipts: () =>
      database.db
        .prepare(
          "SELECT job_id, receipt_id FROM cron_run_receipts WHERE store_key = ? ORDER BY job_id",
        )
        .all(storeKey),
    restart: async (atMs: number, options: StartOptions = {}) => {
      stopCronSchedulerInWorker({ storeKey, channelName });
      active.delete(channelName);
      await closeOpenClawStateDatabaseAsync();
      database = openOpenClawStateDatabase();
      return start(atMs, options);
    },
  };
}

const singleJobScheduler = (id: string, dueAtMs: number, overrides: Partial<CronJob> = {}) =>
  storedScheduler(id, [job(id, dueAtMs, overrides)]);

function expire(scheduler: ReturnType<typeof storedScheduler>, id: string) {
  return withinWorker(() =>
    mutateCronJobsInWorker(database, {
      storeKey: scheduler.storeKey,
      jobMutation: { kind: "remove", ids: [id], retiredThroughMs: now },
      snapshot: { nowMs: now + minute },
    }),
  );
}

it("wakes for retired jobs without enabled schedules and rechecks recovery before removal", () => {
  const id = "retired";
  const scheduler = singleJobScheduler(id, now, {
    enabled: false,
    lifetime: "temporary",
    state: { retiredAtMs: now },
  });
  expect(scheduler.start().nextWakeAtMs).toBe(now + 30 * 24 * 60 * minute);
  const config = { ...snapshot.config, cronConfig: { retiredJobRetention: "1m" } };
  expect(scheduler.refresh({ snapshot: { config } }).nextWakeAtMs).toBe(now + minute);
  scheduler.save([{ ...scheduler.job(id), state: {} }]);
  expire(scheduler, id);
  expect(scheduler.job(id)).toBeDefined();
});

it("keeps live receipts safe and preserves completed history when a retired job expires", () => {
  const id = "retired-with-history";
  const scheduler = singleJobScheduler(id, now);
  const launch = scheduler.start().launches[0]!;
  const retired = {
    ...launch.job,
    enabled: false,
    lifetime: "temporary" as const,
    state: { retiredAtMs: now },
  };
  scheduler.save([retired]);
  expire(scheduler, id);
  expect(scheduler.job(id)).toBeDefined();
  finishRun(scheduler.storeKey, launch, now + 1);
  scheduler.save([retired]);
  const history = readCronRunRecordsInDatabase(database.db, id);
  expect(history).toHaveLength(1);
  expire(scheduler, id);
  expect(scheduler.read()).toEqual([]);
  expect(readCronRunRecordsInDatabase(database.db, id)).toEqual(history);
});

it("moves only the user-window retry into the newly active minute on timezone refresh", () => {
  const due = now - 2 * minute;
  const deferred = {
    reason: "Outside this automation's active hours",
    sinceMs: due,
    attempts: 3,
    retryAtMs: now + 90_000,
  };
  const waiting = (id: string, timezone?: string, reason = deferred.reason) =>
    job(id, due, {
      schedule: { kind: "at", at: new Date(due).toISOString() },
      activeHours: { start: "12:00", end: "12:01", timezone },
      state: { nextRunAtMs: due, admissionDeferred: { ...deferred, reason } },
    });
  const scheduler = storedScheduler("user-timezone-change", [
    waiting("user"),
    waiting("fixed", "America/New_York"),
    waiting("busy", "user", "Automation deferred while its agent is busy"),
    job("malformed", now, {
      schedule: { kind: "cron", expr: "0 7 * * *", tz: "Invalid/Timezone" },
      state: {},
    }),
  ]);
  const inZone = (userTimezone: string) => ({ config: { ...snapshot.config, userTimezone } });
  scheduler.start(now - 30_000, { snapshot: inZone("America/New_York") });
  expect(scheduler.job("malformed").state.scheduleErrorCount).toBe(1);
  const { nextWakeAtMs } = scheduler.refresh({
    nowMs: now - 20_000,
    monotonicMs: 10_000,
    snapshot: inZone("UTC"),
  });
  expect(nextWakeAtMs).toBe(now);
  expect(scheduler.job("malformed").state.scheduleErrorCount).toBe(2);
  expect(scheduler.job("malformed").enabled).toBe(true);
  expect(scheduler.job("user").state).toMatchObject({
    nextRunAtMs: due,
    admissionDeferred: { ...deferred, retryAtMs: now },
  });
  for (const id of ["fixed", "busy"]) {
    expect(scheduler.job(id).state.admissionDeferred?.retryAtMs).toBe(deferred.retryAtMs);
  }
  expect(jobIds(scheduler.tick(now, 30_000).launches)).toEqual(["user"]);
});

it.each([
  ["America/Los_Angeles", undefined],
  ["UTC", undefined],
  [undefined, undefined],
  ["America/Los_Angeles", "UTC"],
] as const)(
  "preserves the launched one-shot slot across timezone publication from %s (fixed: %s)",
  (previousTimezone, fixedTimezone) => {
    const due = Date.parse("2026-12-08T09:00:00Z");
    const changedAt = due + 5 * 60 * minute;
    const scheduler = singleJobScheduler(
      `timezone-delivery-${previousTimezone ?? "startup"}-${fixedTimezone ?? "user"}`,
      due,
      {
        schedule: { kind: "at", at: new Date(due).toISOString() },
        activeHours: { start: "09:00", end: "17:00", timezone: fixedTimezone ?? "user" },
        state: {
          nextRunAtMs: due,
          admissionDeferred: {
            reason: "Outside this automation's active hours",
            sinceMs: due,
            attempts: 1,
            retryAtMs: due + 30_000,
          },
        },
      },
    );
    const inZone = (userTimezone: string) => ({ config: { ...snapshot.config, userTimezone } });
    if (previousTimezone) {
      scheduler.start(due, { snapshot: inZone(previousTimezone) });
      scheduler.tick(changedAt, 5 * 60 * minute, { snapshot: inZone("UTC") });
    } else {
      scheduler.start(changedAt, { snapshot: inZone("UTC") });
    }
    const result = scheduler.tick(changedAt + 2_000, 5 * 60 * minute + 2_000);
    expect(result.launches).toHaveLength(1);
    expect(result.launches[0]!.job.state.nextRunAtMs).toBe(due);
  },
);

it("runs a re-enabled reminder after the user timezone changes while it is paused", () => {
  const due = Date.parse("2026-12-08T02:00:00Z");
  const pausedAt = due + 4 * 60 * minute;
  const changedAt = due + 8 * 60 * minute;
  const scheduler = singleJobScheduler("paused-timezone-delivery", due, {
    schedule: { kind: "at", at: new Date(due).toISOString() },
    activeHours: { start: "08:00", end: "22:00", timezone: "user" },
    state: {
      nextRunAtMs: due,
      admissionDeferred: {
        reason: "Outside this automation's active hours",
        sinceMs: due,
        attempts: 1,
        retryAtMs: pausedAt,
      },
    },
  });
  const inZone = (userTimezone: string) => ({ config: { ...snapshot.config, userTimezone } });
  const update = (patch: CronJobPatch, nowMs: number) =>
    withinWorker(() =>
      mutateCronJobsInWorker(database, {
        storeKey: scheduler.storeKey,
        jobMutation: {
          kind: "update",
          id: "paused-timezone-delivery",
          patch,
          options: { captured: false },
        },
        snapshot: { nowMs },
      }),
    );
  scheduler.start(due, { snapshot: inZone("UTC") });
  update({ enabled: false }, pausedAt);
  scheduler.refresh({
    nowMs: changedAt,
    monotonicMs: changedAt - due,
    snapshot: inZone("Asia/Tokyo"),
  });
  const paused = scheduler.tick(changedAt + 1, changedAt - due + 1);
  expect(paused.launches).toEqual([]);
  expect(paused.nextWakeAtMs).toBeUndefined();
  update({ enabled: true, activeHours: null }, changedAt + 1);
  const startedAt = changedAt + 2_000;
  const result = scheduler.tick(startedAt, startedAt - due);
  expect(result.launches).toHaveLength(1);
});

it("does not create a deferral for a paused one-shot on timezone changes", () => {
  const id = "paused-before-due-timezone";
  const due = Date.parse("2026-12-08T02:00:00Z");
  const pausedAt = due - 30 * minute;
  const changedAt = due + 4 * 60 * minute;
  const resumedAt = changedAt + 5 * minute;
  const scheduler = singleJobScheduler(id, due, {
    schedule: { kind: "at", at: new Date(due).toISOString() },
    activeHours: { start: "08:00", end: "22:00", timezone: "user" },
  });
  const inZone = (userTimezone: string) => ({ config: { ...snapshot.config, userTimezone } });
  const update = (patch: CronJobPatch, nowMs: number, userTimezone: string) => {
    withinWorker(() =>
      mutateCronJobsInWorker(database, {
        storeKey: scheduler.storeKey,
        jobMutation: { kind: "update", id, patch, options: { captured: false } },
        snapshot: { nowMs },
      }),
    );
    scheduler.refresh({ nowMs, monotonicMs: nowMs - pausedAt, snapshot: inZone(userTimezone) });
  };
  scheduler.start(pausedAt, { snapshot: inZone("UTC") });
  update({ enabled: false }, pausedAt, "UTC");
  const refreshed = scheduler.refresh({
    nowMs: changedAt,
    monotonicMs: changedAt - pausedAt,
    snapshot: inZone("Asia/Tokyo"),
  });
  expect(refreshed.jobs).toEqual([]);
  expect(scheduler.job(id).state.admissionDeferred).toBeUndefined();
  update({ enabled: true }, resumedAt, "Asia/Tokyo");
  const startedAt = resumedAt + 2_000;
  const result = scheduler.tick(startedAt, startedAt - pausedAt);
  expect(result.launches).toHaveLength(1);
  expect(result.launches[0]!.job.state.nextRunAtMs).toBe(due);
});

function observeWakes(channelName: string) {
  const receiver = new BroadcastChannel(channelName);
  const posted = vi.spyOn(BroadcastChannel.prototype, "postMessage");
  return {
    posted,
    next: async (delay: number) => {
      const notification = once(receiver, "message");
      await vi.advanceTimersByTimeAsync(delay);
      await notification;
    },
    [Symbol.dispose]: () => {
      posted.mockRestore();
      receiver.close();
    },
  };
}

it.each(["same reminder", "fixed-UTC sibling"] as const)(
  "keeps the earlier wake for the %s when the user timezone changes just before closing",
  async (earlier) => {
    const wake = now + 59_000;
    const changedAt = wake - 500;
    const due = now + (earlier === "same reminder" ? 29_000 : 35_000);
    const window = { start: "12:00", end: "12:01" };
    const jobs = [
      job("user", due, {
        schedule: { kind: "at", at: new Date(due).toISOString() },
        activeHours: { ...window, timezone: "user" },
        state: {
          nextRunAtMs: due,
          admissionDeferred: {
            reason: "Outside this automation's active hours",
            sinceMs: due,
            attempts: 1,
            retryAtMs: due + 30_000,
          },
        },
      }),
    ];
    if (earlier === "fixed-UTC sibling") {
      jobs.push(
        job("fixed", wake, {
          schedule: { kind: "at", at: new Date(wake).toISOString() },
          activeHours: { ...window, timezone: "UTC" },
        }),
      );
    }
    const scheduler = storedScheduler(earlier, jobs);
    using wakes = observeWakes(scheduler.channelName);
    vi.setSystemTime(due);
    scheduler.start(due, {
      snapshot: { config: { ...snapshot.config, userTimezone: "America/New_York" } },
    });
    await vi.advanceTimersByTimeAsync(changedAt - due);
    scheduler.refresh({
      nowMs: changedAt,
      monotonicMs: changedAt - due,
      snapshot: { config: { ...snapshot.config, userTimezone: "UTC" } },
    });
    await vi.advanceTimersByTimeAsync(wake - changedAt);
    expect(wakes.posted).toHaveBeenCalledOnce();
    expect(jobIds(scheduler.tick(Date.now(), wake - due).launches).toSorted()).toEqual(
      jobs.map((entry) => entry.id).toSorted(),
    );
  },
);

it.each([
  { label: "backward-clock catch-up", skip: false, runOffset: 1_000 },
  { label: "skip after edit", skip: true, runOffset: -301_000 },
  { label: "backward-clock skip", skip: true, runOffset: 1_000 },
  { label: "unedited skip control", skip: true, runOffset: undefined },
])("admits the first live interval slot: $label", ({ skip, runOffset, label }) => {
  const interval = 5 * minute;
  const anchorMs = now - 2 * interval;
  const first = anchorMs + interval;
  const restartMs = now - 10;
  const scheduler = singleJobScheduler(label, first, {
    schedule: { kind: "every", everyMs: interval, anchorMs },
    state: {
      ...(runOffset === undefined
        ? {}
        : { runningAtMs: first + runOffset, runningScheduleChangeId: "committed-edit" }),
      scheduleActivatedAtMs: anchorMs,
      nextRunAtMs: first,
    },
  });
  const recovery = withinWorker(() =>
    recoverCronRunsInWorker(database, { storeKey: scheduler.storeKey, nowMs: restartMs }),
  );
  const started = scheduler.start(restartMs, {
    skipJobIds: recovery.skipJobIds,
    snapshot: { config: { ...snapshot.config, cronConfig: { skipMissedJobs: skip } } },
  });
  expect(started.launches).toHaveLength(skip ? 0 : 1);
  for (const launch of started.launches) {
    finishRun(scheduler.storeKey, launch, restartMs);
  }
  expect(scheduler.read()[0]?.state.nextRunAtMs).toBe(now);
  expect(scheduler.tick(now, 10).launches).toHaveLength(1);
});

it.each(["every", "cron"] as const)(
  "advances a cancelled %s slot across scheduler and database restart",
  async (kind) => {
    const target = job(`cancelled-${kind}`, now, {
      schedule: kind === "cron" ? cronSchedule : { kind: "every", everyMs: minute, anchorMs: now },
    });
    const jobs = [
      ...Array.from({ length: DEFAULT_CRON_MAX_CONCURRENT_RUNS }, (_, index) =>
        job(`blocker-${kind}-${index}`, now, {
          schedule: { kind: "every", everyMs: 60 * minute, anchorMs: now },
        }),
      ),
      target,
    ];
    const scheduler = storedScheduler(`cancelled-slot-${kind}`, jobs);
    const options = immediate(jobs.length);
    const started = scheduler.start(now, options);
    const receipt = started.accepted.find(({ job: entry }) => entry.id === target.id)!.runReceipt;
    expect(started.launches.some(({ job: entry }) => entry.id === target.id)).toBe(false);
    expect(scheduler.job(target.id)?.state.queuedAtMs).toBe(now);
    scheduler.cancel(
      started.accepted.map(({ runReceipt }) => runReceipt.receiptId),
      now + 1,
      "cron service stopped",
    );
    const cancelled = scheduler.job(target.id)!;
    expect(cancelled.state.nextRunAtMs).toBe(now);
    expect(cancelled.state.queuedAtMs).toBeUndefined();
    const restarted = await scheduler.restart(now + 2, options);
    expect(restarted.rejected.find(({ jobId }) => jobId === target.id)?.reason).toBe(
      "already-requested",
    );
    scheduler.tick(now + 3, 1);
    expect(scheduler.job(target.id)?.state.nextRunAtMs).toBe(now + minute);
    const resumed = scheduler.tick(now + minute, minute - 2);
    const launch = resumed.launches.find(({ job: entry }) => entry.id === target.id);
    expect(launch?.job.state.runningAtMs).toBe(now + minute);
    expect(launch?.runReceipt.receiptId).not.toBe(receipt.receiptId);
    const history = projectCronRunHistoryPage(
      readCronRunRecordsInDatabase(database.db, target.id),
      {
        storeKey: scheduler.storeKey,
      },
    );
    expect(history.entries).toMatchObject([{ status: "skipped", error: "cron service stopped" }]);
  },
);

it("keeps a paused empty subscriber and a removed job's live receipt attached", () => {
  const scheduler = storedScheduler("empty-retention", []);
  expect(scheduler.start(now, { paused: true }).canReleaseLease).toBeUndefined();
  expect(scheduler.refresh({ paused: false }).canReleaseLease).toBe(true);

  scheduler.save([job("running", now)]);
  const launch = scheduler.tick(now, 0).launches[0]!;
  expect(launch.job.id).toBe("running");
  scheduler.save([]);
  expect(scheduler.refresh().canReleaseLease).toBeUndefined();
  finishRun(scheduler.storeKey, launch, now + 1);
  expect(scheduler.refresh().canReleaseLease).toBe(true);
});

it("keeps startup work pending while its subscriber is paused", () => {
  const scheduler = storedScheduler("paused-start", [job("pending", now - minute)]);
  const started = scheduler.start(now, { paused: true });
  expect(started).toMatchObject({ accepted: [], launches: [] });
  const resumed = scheduler.tick(now + 1, 1, { channelName: scheduler.channelName, paused: false });
  expect(jobIds(resumed.launches)).toEqual(["pending"]);
});

it("settles a removed queued request even when no queued job remains", () => {
  const count = DEFAULT_CRON_MAX_CONCURRENT_RUNS + 1;
  const scheduler = storedScheduler(
    "removed-queued-request",
    jobSeries("job", count, () => now - minute),
  );
  const started = scheduler.start(now, immediate(count));
  const removed = started.accepted.at(-1)!;
  withinWorker(() => {
    scheduler.cancel([removed.runReceipt.receiptId], now + 1, "removed before launch");
    const retained = scheduler.read().filter((entry) => entry.id !== removed.job.id);
    scheduler.save(retained);
  });
  const result = scheduler.tick(now + 2, 2, {
    requests: [{ receiptId: removed.runReceipt.receiptId, mode: "scheduled" }],
  });
  expect(result.launches).toEqual([]);
  expect(result.skipped.map(({ runReceipt }) => runReceipt.receiptId)).toEqual([
    removed.runReceipt.receiptId,
  ]);
});

it("does not activate work for a paused caller when another subscriber is active", () => {
  const scheduler = storedScheduler("paused-subscriber", [job("pending", now + minute)]);
  scheduler.start();
  const secondChannel = "cron-scheduler-test:unpaused-sibling";
  scheduler.start(now, { channelName: secondChannel });
  const paused = scheduler.tick(now + minute, minute, {
    channelName: scheduler.channelName,
    paused: true,
  });
  expect(paused.accepted).toHaveLength(1);
  expect(paused.launches).toEqual([]);
  const unpaused = scheduler.tick(now + minute + 1, minute + 1, {
    channelName: secondChannel,
    paused: false,
  });
  expect(jobIds(unpaused.launches)).toEqual(["pending"]);
});

it("persists the five-immediate limit, overflow staggering, and pending requests across restart", async () => {
  const scheduler = storedScheduler(
    "overflow-restart",
    jobSeries("job", 7, (index) => now - (7 - index) * minute).toReversed(),
  );
  const started = scheduler.start();
  expect(jobIds(started.accepted)).toEqual(ids("job", 5));
  const deferred = scheduler
    .read()
    .filter(({ state }) => state.startupCatchupAtMs !== undefined)
    .toReversed();
  expect(deferred.map(({ state }) => [state.nextRunAtMs, state.startupCatchupAtMs])).toEqual([
    [now + 5_000, now + 5_000],
    [now + 10_000, now + 10_000],
  ]);
  const receipts = scheduler.receipts();
  expect((await scheduler.restart(now + 1_000)).accepted).toEqual([]);
  expect(scheduler.receipts()).toEqual(receipts);
  expect(
    scheduler
      .read()
      .filter(({ state }) => state.startupCatchupAtMs !== undefined)
      .toReversed(),
  ).toEqual(deferred);
});

it("retains a one-shot retry deadline while startup overflow waits for its batch", () => {
  const retryAt = now - minute;
  const attemptedAt = now - 4 * 60 * minute;
  const scheduler = storedScheduler("retry-overflow", [
    job("immediate", now - 2 * minute),
    job("retry", retryAt, {
      schedule: { kind: "at", at: new Date(attemptedAt).toISOString() },
      state: { lastRunAtMs: attemptedAt, lastRunStatus: "error", nextRunAtMs: retryAt },
    }),
  ]);
  const started = scheduler.start(now, immediate(1));
  expect(jobIds(started.launches)).toEqual(["immediate"]);
  expect(scheduler.tick(now + 6_000, 6_000).launches).toEqual([]);
  finishRun(scheduler.storeKey, started.launches[0]!, now + 6_000);
  expect(scheduler.tick(now + 10_999, 10_999).launches).toEqual([]);
  const retried = scheduler.tick(now + 11_000, 11_000).launches;
  expect(jobIds(retried)).toEqual(["retry"]);
  expect(retried[0]?.job.state.nextRunAtMs).toBe(retryAt);
  finishRun(scheduler.storeKey, retried[0]!, now + 11_001);
  expect(scheduler.job("retry").enabled).toBe(false);
});

it("preserves an interrupted one-shot retry while startup admission waits", () => {
  const retryAt = now - 1_000;
  const scheduler = singleJobScheduler("interrupted-retry", retryAt, {
    schedule: { kind: "at", at: new Date(now - 5_000).toISOString() },
    payload: { kind: "agentTurn", message: "synthetic interrupted task" },
    state: {
      lastRunAtMs: now - 4_000,
      lastRunStatus: "error",
      lastDurationMs: 1_000,
      nextRunAtMs: retryAt,
      startupCatchupAtMs: retryAt,
    },
  });
  expect(scheduler.start(now, { deferAgentWork: true }).launches).toEqual([]);
  expect(scheduler.job("interrupted-retry").state.nextRunAtMs).toBe(retryAt);
  expect(scheduler.tick(now + 119_999, 119_999).launches).toEqual([]);
  const retried = scheduler.tick(now + 120_000, 120_000).launches;
  expect(jobIds(retried)).toEqual(["interrupted-retry"]);
  expect(retried[0]?.job.state.nextRunAtMs).toBe(retryAt);
  finishRun(scheduler.storeKey, retried[0]!, now + 120_001);
  expect(scheduler.job("interrupted-retry").enabled).toBe(false);
});

it("skips only offline recurring slots when a job comes due during startup", async () => {
  const scheduler = storedScheduler("live-startup", [
    job("offline", now - minute, {
      schedule: { kind: "every", everyMs: 60 * minute, anchorMs: now - minute },
    }),
    job("live", now, {
      schedule: { ...cronSchedule, expr: "0 12 * * *" },
      payload: { kind: "agentTurn", message: "Daily report" },
    }),
  ]);
  const options = {
    deferAgentWork: true,
    snapshot: { config: { ...snapshot.config, cronConfig: { skipMissedJobs: true } } },
  };
  const started = scheduler.start(now + 1_000, { ...options, liveSinceMs: now - 1_000 });
  expect(jobIds(started.launches)).toEqual(["live"]);
  expect(scheduler.job("offline").state.nextRunAtMs).toBe(now + 59 * minute);
  finishRun(scheduler.storeKey, started.launches[0]!, now + 1_200);
  expect((await scheduler.restart(now + 2_000, options)).launches).toEqual([]);
  expect(scheduler.job("live").state.nextRunAtMs).toBe(now + 24 * 60 * minute);
});

it("defers missed isolated and main-session work for two minutes without blocking command work", () => {
  const scheduler = storedScheduler("agent-startup", [
    job("agent", now - 3 * minute, {
      payload: { kind: "agentTurn", message: "synthetic startup task" },
    }),
    job("main-session", now - 2 * minute, {
      sessionTarget: "main",
      payload: { kind: "systemEvent", text: "synthetic startup notice" },
    }),
    job("command", now - minute),
  ]);
  const started = scheduler.start(now, { deferAgentWork: true });
  expect(jobIds(started.accepted)).toEqual(["command"]);
  expect(
    scheduler
      .read()
      .slice(0, 2)
      .map(({ id, state }) => [id, state.nextRunAtMs, state.startupCatchupAtMs]),
  ).toEqual([
    ["agent", now + 120_000, now + 120_000],
    ["main-session", now + 125_000, now + 125_000],
  ]);
  expect(scheduler.tick(now + 119_999, 119_999).accepted).toEqual([]);
  expect(jobIds(scheduler.tick(now + 120_000, 120_000).accepted)).toEqual(["agent"]);
  expect(jobIds(scheduler.tick(now + 125_000, 125_000).accepted)).toEqual(["main-session"]);
});

it("runs late-wake overflow after its stagger while an immediate agent turn is still running", () => {
  const scheduler = storedScheduler("late-wake-agent-overflow", [
    job("agent", now - 2 * minute, {
      payload: { kind: "agentTurn", message: "synthetic long wake" },
    }),
    job("watch", now - minute),
  ]);
  expect(scheduler.start(now - 3 * minute, immediate(1)).accepted).toEqual([]);
  expect(jobIds(scheduler.tick(now, 3 * minute).accepted)).toEqual(["agent"]);
  expect(scheduler.job("watch").state.nextRunAtMs).toBe(now + 5_000);
  expect(jobIds(scheduler.tick(now + 5_000, 3 * minute + 5_000).accepted)).toEqual(["watch"]);
});

it("retains a persisted paced occurrence across actor and database restart", async () => {
  const pacedAtMs = now + 30 * minute;
  const scheduler = singleJobScheduler("paced", pacedAtMs, {
    schedule: cronSchedule,
    pacing: { min: "15m", max: "4h" },
    state: {
      nextRunAtMs: pacedAtMs,
      pacedNextRunAtMs: pacedAtMs,
      lastRunAtMs: now - minute,
      lastRunStatus: "ok",
    },
  });
  expect(scheduler.start().accepted).toEqual([]);
  const before = scheduler.read()[0];
  expect((await scheduler.restart(now + 10 * minute)).accepted).toEqual([]);
  expect(scheduler.read()[0]).toEqual(before);
  expect(jobIds(scheduler.tick(pacedAtMs, 20 * minute).accepted)).toEqual(["paced"]);
});

it.each([false, true])("bounds forward clock catch-up with intervening refresh=%s", (refresh) => {
  const scheduler = storedScheduler(
    `forward-jump-${refresh}`,
    jobSeries("jump", 7, (index) => now + (index + 1) * minute),
  );
  expect(scheduler.start().accepted).toEqual([]);
  const edited = scheduler.read();
  edited[5]!.name = "edited before catch-up";
  edited[5]!.state.lastError = "retained failure detail";
  scheduler.save(edited);
  const jumpedAtMs = now + 24 * 60 * minute;
  if (refresh) {
    expect(scheduler.refresh({ nowMs: jumpedAtMs, monotonicMs: 1_000 }).accepted).toEqual([]);
  }
  const jumped = scheduler.tick(jumpedAtMs, 1_000);
  expect(jobIds(jumped.accepted)).toEqual(ids("jump", 5));
  expect(
    scheduler
      .read()
      .slice(5)
      .map(({ state }) => state.nextRunAtMs),
  ).toEqual([jumpedAtMs + 5_000, jumpedAtMs + 10_000]);
  expect(jumped.jobs.find(({ id }) => id === "jump-5")).toMatchObject({
    name: "edited before catch-up",
    state: { nextRunAtMs: jumpedAtMs + 5_000, lastError: "retained failure detail" },
  });
  expect(scheduler.read()[5]).toEqual(jumped.jobs.find(({ id }) => id === "jump-5"));
  expect(scheduler.tick(jumpedAtMs + 1, 1_001).accepted).toEqual([]);
  expect(scheduler.receipts()).toHaveLength(5);
});

it.each([false, true])("recovers stale cron slots unless skipMissedJobs=%s", (skipMissedJobs) => {
  const healthy = job("stale-future", now + minute, {
    schedule: cronSchedule,
    state: {
      nextRunAtMs: now + minute,
      lastRunAtMs: now,
      lastRunStatus: "ok",
      lastDurationMs: 1_000,
    },
  });
  const scheduler = storedScheduler(`missed-slot-${skipMissedJobs}`, [healthy]);
  expect(
    scheduler.start(now, {
      snapshot: { config: { ...snapshot.config, cronConfig: { skipMissedJobs } } },
    }).accepted,
  ).toEqual([]);
  scheduler.save([
    {
      ...healthy,
      state: {
        nextRunAtMs: now + 30 * minute,
        lastRunAtMs: now - 120 * minute,
        lastRunStatus: "ok",
        lastDurationMs: 1_000,
      },
    },
  ]);
  const tick = scheduler.tick(now + 1_000, 1_000);
  expect(jobIds(tick.launches)).toEqual(skipMissedJobs ? [] : ["stale-future"]);
  if (skipMissedJobs) {
    return;
  }
  let launch = tick.launches[0]!;
  for (let slot = 1; slot <= 30; slot += 1) {
    finishRun(scheduler.storeKey, launch, launch.runReceipt.startedAtMs + 100);
    const next = scheduler.tick(now + slot * minute, slot * minute);
    expect(jobIds(next.launches), `scheduled minute ${slot}`).toEqual(["stale-future"]);
    launch = next.launches[0]!;
  }
});

it.each([
  { when: "during", start: now + 100, end: now + 50, edited: false },
  { when: "after", start: now, end: now + 100, edited: false },
  { when: "during", start: now + 100, end: now + 50, edited: true },
])(
  "keeps the local cron refire gap on clock rollback $when a run (edited: $edited)",
  async ({ when, start, end, edited }) => {
    const id = `local-refire-${when}-${edited}`;
    const scheduler = singleJobScheduler(id, now, {
      schedule: { kind: "cron", expr: "* * * * * *" },
      payload: { kind: "agentTurn", message: "Report" },
    });
    const options = {
      snapshot: { config: { ...snapshot.config, cronConfig: { skipMissedJobs: true } } },
    };
    scheduler.start(now - 100, options);
    const started = scheduler.tick(start, start - now + 100);
    finishRun(scheduler.storeKey, started.launches[0]!, end);
    const deadline = end + 2_000;
    expect(scheduler.job(id).state.nextRunAtMs).toBe(deadline);

    if (edited) {
      const patch = { description: "Updated report" };
      withinWorker(() =>
        mutateCronJobsInWorker(database, {
          storeKey: scheduler.storeKey,
          jobMutation: { kind: "update", id, patch, options: { captured: false } },
          snapshot: { nowMs: now + 300 },
        }),
      );
      expect(scheduler.job(id)).toMatchObject({ ...patch, updatedAtMs: now + 300 });
    }
    const restart = now + (edited ? 400 : 50);
    expect((await scheduler.restart(restart, options)).launches).toEqual([]);
    expect(jobIds(scheduler.tick(now + 1_000, now + 1_000 - restart).launches)).toEqual([]);
    expect(scheduler.tick(deadline - 1, deadline - restart - 1).launches).toEqual([]);
    expect(jobIds(scheduler.tick(deadline, deadline - restart).launches)).toEqual([id]);
  },
);

it("keeps the persisted next deadline when the wall clock moves backward", () => {
  const deadline = now + minute;
  const scheduler = singleJobScheduler("backward", deadline, { schedule: cronSchedule });
  expect(scheduler.start().accepted).toEqual([]);
  const moved = scheduler.tick(now - 60 * minute, 1_000);
  expect(moved).toMatchObject({ accepted: [], nextWakeAtMs: deadline });
  expect(scheduler.read()[0]?.state.nextRunAtMs).toBe(deadline);
  expect(scheduler.receipts()).toEqual([]);
});

it("keeps an overdue active occurrence on a bounded future wake", () => {
  const scheduler = singleJobScheduler("active", now - 17 * minute, {
    state: { nextRunAtMs: now - 17 * minute, runningAtMs: now - minute },
  });
  const started = scheduler.start();
  expect(started.accepted).toEqual([]);
  expect(started.nextWakeAtMs).toBeGreaterThanOrEqual(now + 2_000);
  expect(started.nextWakeAtMs).toBeLessThanOrEqual(now + minute);
  expect(scheduler.receipts()).toEqual([]);
});

it("uses pushed owner and enablement configuration", () => {
  const scheduler = singleJobScheduler("default-owner", now + minute, { agentId: undefined });
  scheduler.start();
  const current = { config: { cronEnabled: false, defaultAgentId: "current" } };
  scheduler.refresh({ snapshot: current });
  expect(scheduler.tick(now + minute, minute).accepted).toEqual([]);

  scheduler.refresh({
    nowMs: now + minute,
    monotonicMs: minute,
    snapshot: { config: { ...current.config, cronEnabled: true } },
  });
  const requested = scheduler.tick(now + minute, minute).accepted;
  expect(requested).toMatchObject([{ runReceipt: { agentId: "current" } }]);
});

it("keeps scheduling for an active subscriber and resumes after every subscriber paused", () => {
  const deadline = now + minute;
  const scheduler = storedScheduler("subscribers", [job("shared", deadline)]);
  scheduler.start();
  const secondChannel = "cron-scheduler-test:second-subscriber";
  scheduler.start(now, { channelName: secondChannel });
  expect(scheduler.refresh({ paused: true }).nextWakeAtMs).toBe(deadline);
  expect(
    scheduler.refresh({ channelName: secondChannel, paused: true }).nextWakeAtMs,
  ).toBeUndefined();
  expect(scheduler.tick(deadline, minute).accepted).toEqual([]);

  expect(
    scheduler.refresh({ paused: false, nowMs: deadline, monotonicMs: minute }).nextWakeAtMs,
  ).toBe(deadline + 2_000);
  expect(jobIds(scheduler.tick(deadline + 2_000, minute + 2_000).accepted)).toEqual(["shared"]);
  expect(scheduler.receipts()).toHaveLength(1);
});
it("parks empty and disabled actors until an explicit row/config refresh", async () => {
  const scheduler = storedScheduler("idle-parked", []);
  using wakes = observeWakes(scheduler.channelName);
  const { posted } = wakes;
  expect(scheduler.start().nextWakeAtMs).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2 * minute);
  expect(posted).not.toHaveBeenCalled();
  scheduler.save([job("added", now + 3 * minute)]);
  const disabled = { config: { ...snapshot.config, cronEnabled: false } };
  expect(
    scheduler.refresh({ snapshot: disabled, nowMs: now + 2 * minute }).nextWakeAtMs,
  ).toBeUndefined();
  await vi.advanceTimersByTimeAsync(minute);
  expect(posted).not.toHaveBeenCalled();
  scheduler.refresh({
    nowMs: now + 3 * minute,
    snapshot: { config: snapshot.config },
  });
  await wakes.next(2_000);
  expect(jobIds(scheduler.tick(now + 3 * minute + 2_000, 3 * minute + 2_000).accepted)).toEqual([
    "added",
  ]);
});

it("observes future deadlines without SQL wakes and retries an unacknowledged due wake", async () => {
  const deadline = now + 10 * minute;
  const scheduler = storedScheduler("future-deadline", [job("future", deadline)]);
  using wakes = observeWakes(scheduler.channelName);
  const { posted } = wakes;
  expect(scheduler.start().nextWakeAtMs).toBe(deadline);
  await vi.advanceTimersByTimeAsync(9 * minute);
  expect(posted).not.toHaveBeenCalled();
  await wakes.next(minute);
  expect(posted).toHaveBeenCalledTimes(1);
  await wakes.next(minute);
  expect(posted).toHaveBeenCalledTimes(2);
  expect(jobIds(scheduler.tick(deadline + minute, 11 * minute).accepted)).toEqual(["future"]);
});

it.each([
  { name: "on-time long deadline", due: 10, elapsed: 10, skip: undefined, accepted: 7 },
  { name: "missed work after sleep", due: 1, elapsed: 60, skip: undefined, accepted: 5 },
  { name: "a late wake", due: 1, elapsed: 1.05, skip: "late", accepted: 5 },
  { name: "a clock jump", due: 1, elapsed: 1.05, skip: "jump", accepted: 0 },
  { name: "a refreshed clock jump", due: 1, elapsed: 1.05, skip: "refreshed jump", accepted: 0 },
] as const)("bounds catch-up only for $name", ({ name, due, elapsed, skip, accepted }) => {
  const scheduler = storedScheduler(
    name,
    jobSeries("job", 7, () => now + due * minute),
  );
  const config = { ...snapshot.config, cronConfig: { skipMissedJobs: skip !== undefined } };
  scheduler.start(now, { snapshot: { config } });
  const atMs = now + (skip?.endsWith("jump") ? 60 : elapsed) * minute;
  if (skip === "refreshed jump") {
    scheduler.refresh({ nowMs: atMs, monotonicMs: elapsed * minute });
  }
  expect(scheduler.tick(atMs, elapsed * minute).accepted).toHaveLength(accepted);
});

it.each(["every", "at"] as const)("varies repeated idle-only %s busy retries", (kind) => {
  const dueAt = now + 1_000;
  const id = `idle-retry-${kind}`;
  const scheduler = singleJobScheduler(id, dueAt, {
    ...(kind === "at" ? { schedule: { kind, at: new Date(dueAt).toISOString() } } : {}),
    idleOnly: true,
    payload: { kind: "agentTurn", message: "Wait for quiet" },
    state: { nextRunAtMs: dueAt, lastRunStatus: "ok", consecutiveErrors: 0 },
  });
  scheduler.start();
  using random = vi.spyOn(Math, "random");
  let atMs = dueAt;
  for (const delay of [30_000, 60_000, 120_000, 240_000, 300_000, 270_000, 255_000]) {
    const launch = scheduler.tick(atMs, atMs - now).launches[0];
    expect(launch).toBeDefined();
    random.mockReturnValue(delay === 255_000 ? 0.25 : 0.5);
    finishRun(scheduler.storeKey, launch!, atMs, {
      status: "skipped",
      completionStatus: "failed",
      admissionDeferred: true,
      admissionDeferredReason: "busy",
      executionStarted: false,
    });
    expect(scheduler.tick(atMs + 2_000, atMs + 2_000 - now).launches).toEqual([]);
    atMs += delay;
    expect(scheduler.job(id).state).toMatchObject({
      nextRunAtMs: dueAt,
      admissionDeferred: { retryAtMs: atMs },
    });
  }
});

it("wakes a deferred restart resume before unrelated scheduled work", async () => {
  const due = now + 1_000;
  const scheduler = storedScheduler("deferred-resume", [
    job("report", due, {
      sessionTarget: "isolated",
      idleOnly: true,
      payload: { kind: "agentTurn", message: "Prepare the report" },
    }),
    job("later", now + 10 * minute, {
      schedule: { kind: "at", at: new Date(now + 10 * minute).toISOString() },
    }),
  ]);
  scheduler.start();
  vi.setSystemTime(due);
  const original = scheduler.tick(due, due - now).launches[0]!;
  finishRun(scheduler.storeKey, original, due, {
    status: "error",
    completionStatus: "failed",
    interruptedByRestart: true,
    sessionId: "report-session",
  });
  const recovery = withinWorker(() =>
    recoverCronRunsInWorker(database, { storeKey: scheduler.storeKey, nowMs: due }),
  );
  const resumed = await scheduler.restart(due, { skipJobIds: recovery.skipJobIds });
  finishRun(scheduler.storeKey, resumed.launches[0]!, due, {
    status: "skipped",
    completionStatus: "failed",
    admissionDeferred: true,
    admissionDeferredReason: "busy",
    executionStarted: false,
  });
  const retry = scheduler.job("report").state.admissionDeferred!.retryAtMs;
  using wakes = observeWakes(scheduler.channelName);
  scheduler.refresh({ nowMs: due });
  await vi.advanceTimersByTimeAsync(retry - due - 1);
  expect(wakes.posted).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(wakes.posted).toHaveBeenCalledTimes(1);
  const retried = scheduler.tick(retry, retry - due);
  expect(retried.launches.map(({ runReceipt }) => runReceipt.receiptId)).toEqual([
    original.runReceipt.receiptId,
  ]);
});

it("backs off one deferred occurrence through restart and runs it once when admission clears", async () => {
  const dueAt = now + 1_000;
  const scheduler = singleJobScheduler("waiting", dueAt, {
    payload: { kind: "agentTurn", message: "Synthetic pending occurrence" },
    state: { nextRunAtMs: dueAt, lastRunStatus: "ok", consecutiveErrors: 0 },
  });
  scheduler.start();
  let atMs = dueAt;
  let launch = scheduler.tick(atMs, atMs - now).launches[0]!;
  const busy = {
    status: "skipped",
    completionStatus: "failed",
    admissionDeferred: true,
    executionStarted: false,
    summary: "Agent is busy",
  } as const;
  for (const [index, delay] of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000].entries()) {
    finishRun(scheduler.storeKey, launch, atMs, busy);
    expect(scheduler.tick(atMs + 2_000, atMs + 2_000 - now).launches).toEqual([]);
    expect(scheduler.job("waiting").state).toMatchObject({
      nextRunAtMs: dueAt,
      lastRunStatus: "ok",
      consecutiveErrors: 0,
      admissionDeferred: {
        reason: "Agent is busy",
        sinceMs: dueAt,
        attempts: index + 1,
        retryAtMs: atMs + delay,
      },
    });
    expect(scheduler.receipts()).toHaveLength(1);
    atMs += delay;
    if (index === 5) {
      await scheduler.restart(atMs + 1, { deferAgentWork: true });
      expect(scheduler.job("waiting").state.nextRunAtMs).toBe(dueAt);
      atMs += 2;
    }
    launch = scheduler.tick(atMs, atMs - now).launches[0]!;
    expect(launch).toBeDefined();
  }
  finishRun(scheduler.storeKey, launch, atMs);
  expect(scheduler.job("waiting").state.admissionDeferred).toBeUndefined();
  expect(scheduler.job("waiting").state.lastRunStatus).toBe("ok");
  expect(scheduler.tick(atMs + 2_000, atMs + 2_000 - now).launches).toEqual([]);
  expect(scheduler.receipts()).toHaveLength(1);
});

it("keeps committed launches when post-claim timer maintenance fails", () => {
  const scheduler = storedScheduler("maintenance-failure", [
    job("due", now),
    job("repair", now, {
      schedule: { kind: "cron", expr: "0 7 * * *", tz: "UTC", staggerMs: 0 },
      state: {},
    }),
  ]);
  maintenanceFailure.enabled = true;
  let started: ReturnType<typeof scheduler.start>;
  try {
    started = scheduler.start(now);
  } finally {
    maintenanceFailure.enabled = false;
  }
  expect(jobIds(started.launches)).toEqual(["due"]);
  expect(scheduler.job("due").state.runningAtMs).toBe(now);
  expect(scheduler.receipts().map((receipt) => receipt.job_id)).toEqual(["due"]);
  expect(scheduler.job("repair").state.nextRunAtMs).toBeUndefined();
  expect(started.logs).toContainEqual({
    level: "warn",
    fields: { err: "Error: database is locked" },
    message: "cron timer maintenance failed after claims committed; retrying on a later tick",
  });
  const ticked = scheduler.tick(now + minute, minute);
  expect(jobIds(ticked.launches)).toEqual([]);
  expect(scheduler.receipts()).toHaveLength(1);
  expect(scheduler.job("repair").state.nextRunAtMs).toBe(Date.parse("2026-10-12T07:00:00.000Z"));
});

it("still rejects maintenance failures when no launches were committed", () => {
  const repair = job("repair", now, {
    schedule: { kind: "cron", expr: "0 7 * * *", tz: "UTC", staggerMs: 0 },
    state: {},
  });
  const scheduler = storedScheduler("maintenance-only-failure", [repair]);
  expect(jobIds(scheduler.start(now).launches)).toEqual([]);
  scheduler.save([repair]);
  maintenanceFailure.enabled = true;
  try {
    expect(() => scheduler.tick(now + minute, minute)).toThrow("database is locked");
    expect(() => scheduler.refresh()).toThrow("database is locked");
  } finally {
    maintenanceFailure.enabled = false;
  }
  expect(scheduler.receipts()).toHaveLength(0);
  expect(scheduler.job("repair").state.nextRunAtMs).toBeUndefined();
  const recovered = scheduler.tick(now + 2 * minute, 2 * minute);
  expect(jobIds(recovered.launches)).toEqual([]);
  expect(scheduler.job("repair").state.nextRunAtMs).toBe(Date.parse("2026-10-12T07:00:00.000Z"));
});
