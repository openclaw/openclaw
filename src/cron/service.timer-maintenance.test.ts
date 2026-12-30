import { Cron } from "croner";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { runWithSqliteWorkerStateContext } from "../infra/sqlite-worker-state-context.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { MIN_REFIRE_GAP_MS } from "./service/timer-constants.js";
import { loadCronStoreFromDatabase } from "./store/load.kernel.js";
import { ensureCronRunReceiptSchema } from "./store/run-receipt-store.js";
import { saveCronStoreInDatabase } from "./store/save.kernel.js";
import {
  runCronSchedulerInWorker,
  stopCronSchedulerInWorker,
} from "./store/scheduler-actor.worker.js";
import type { CronJob } from "./types.js";

const NOW = Date.parse("2026-08-30T12:00:00.000Z");
const CRON_SCHEDULE = { kind: "cron", expr: "0 * * * * *", tz: "UTC", staggerMs: 0 } as const;
let fixture: Awaited<ReturnType<typeof createOpenClawTestState>>;
let database: ReturnType<typeof openOpenClawStateDatabase>;
let caseId = 0;
const actors = new Map<string, string>();

beforeAll(async () => {
  fixture = await createOpenClawTestState({ label: "cron-timer-maintenance" });
  database = openOpenClawStateDatabase();
  ensureCronRunReceiptSchema(database.db);
});

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));

afterEach(() => {
  for (const [channelName, storeKey] of actors) {
    stopCronSchedulerInWorker({ storeKey, channelName });
  }
  actors.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

afterAll(async () => fixture?.cleanup());

function job(id: string, overrides: Partial<CronJob>): CronJob {
  return makeCronJob({
    id,
    name: id,
    createdAtMs: NOW - 60_000,
    updatedAtMs: NOW - 60_000,
    schedule: { kind: "every", everyMs: 60_000, anchorMs: NOW - 120_000 },
    payload: { kind: "agentTurn", message: id },
    ...overrides,
  });
}

function withinWorker<T>(run: () => T): T {
  return runWithSqliteWorkerStateContext(
    { environment: { ...fixture.env, OPENCLAW_STATE_DIR: fixture.stateDir } },
    run,
  );
}

function createScheduler(jobs: CronJob[]) {
  const storeKey = fixture.statePath("cron", `case-${caseId++}.json`);
  const channelName = `cron-maintenance-test:${storeKey}`;
  const send = (
    type: "cron.schedulerStart" | "cron.schedulerTick",
    at = { nowMs: NOW, monotonicMs: 0 },
  ) =>
    withinWorker(() =>
      runCronSchedulerInWorker(database, {
        type,
        input: {
          storeKey,
          channelName,
          snapshot: {
            config: { cronEnabled: type === "cron.schedulerTick", defaultAgentId: "main" },
          },
          nowMs: at.nowMs,
          monotonicMs: at.monotonicMs,
        },
      }),
    );
  withinWorker(() =>
    runOpenClawStateWriteTransaction(
      () => saveCronStoreInDatabase(database, storeKey, { version: 1, jobs }),
      { database, path: database.path, env: fixture.env },
    ),
  );
  send("cron.schedulerStart");
  actors.set(channelName, storeKey);
  return {
    read: () => loadCronStoreFromDatabase(database.db, storeKey).store,
    tick: (nowMs = NOW, monotonicMs = 0) =>
      send("cron.schedulerTick", { nowMs, monotonicMs }),
  };
}

function runTimer(overrides: Partial<CronJob>) {
  const scheduler = createScheduler([job("timer", overrides)]);
  scheduler.tick();
  return scheduler.read().jobs[0]!;
}

it("uses the claimed job postimage for maintenance and the next wake", () => {
  const scheduler = createScheduler([job("due", { state: { nextRunAtMs: NOW } })]);
  const result = scheduler.tick();
  expect(result.accepted).toHaveLength(1);
  expect(scheduler.read().jobs[0]?.state.runningAtMs).toBe(NOW);
  expect(result.nextWakeAtMs).toBeGreaterThan(NOW);
  expect(scheduler.tick().accepted).toEqual([]);
});

it("returns committed launches and retries maintenance when the post-claim write fails", () => {
  const staleRepair = NOW + 7 * 24 * 60 * 60_000 + 30_000;
  const scheduler = createScheduler([
    job("due", { state: { nextRunAtMs: NOW } }),
    job("repair", {
      schedule: CRON_SCHEDULE,
      state: { nextRunAtMs: staleRepair },
      payload: { kind: "systemEvent", text: "repair stale future slot" },
    }),
  ]);
  database.db.exec(`
    CREATE TRIGGER fail_repair_maintenance
    BEFORE UPDATE ON cron_jobs
    WHEN OLD.job_id = 'repair'
    BEGIN
      SELECT RAISE(ABORT, 'simulated maintenance write failure');
    END;
  `);
  try {
    const result = scheduler.tick();
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]?.job.id).toBe("due");
    expect(result.launches).toHaveLength(1);
    expect(result.nextWakeAtMs).toBe(NOW + MIN_REFIRE_GAP_MS);
    expect(result.logs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message:
          "cron: timer maintenance failed after run claims committed; retrying on the next wake",
      }),
    );
    const jobs = new Map(scheduler.read().jobs.map((entry) => [entry.id, entry]));
    expect(jobs.get("due")?.state.runningAtMs).toBe(NOW);
    expect(jobs.get("repair")?.state.nextRunAtMs).toBe(staleRepair);
  } finally {
    database.db.exec("DROP TRIGGER IF EXISTS fail_repair_maintenance");
  }

  const retry = scheduler.tick(NOW + MIN_REFIRE_GAP_MS, MIN_REFIRE_GAP_MS);
  expect(retry.accepted).toEqual([]);
  expect(retry.launches).toEqual([]);
  const jobs = new Map(scheduler.read().jobs.map((entry) => [entry.id, entry]));
  expect(jobs.get("repair")?.state.nextRunAtMs).toBe(NOW + 60_000);
  expect(jobs.get("due")?.state.runningAtMs).toBe(NOW);
});

it("skips a write sweep for an active due schedule", () => {
  const scheduler = createScheduler([
    job("active", { state: { nextRunAtMs: NOW - 60_000, runningAtMs: NOW } }),
  ]);
  const before = database.db.prepare("SELECT total_changes() AS changes").get();
  expect(scheduler.tick().accepted).toEqual([]);
  expect(database.db.prepare("SELECT total_changes() AS changes").get()).toEqual(before);
});

it("does not recheck natural-next slots during a 1000-job timer tick", () => {
  const nextRunAtMs = NOW + 60_000;
  const jobs = Array.from({ length: 1_000 }, (_, index) =>
    job(`natural-next-${index}`, { schedule: CRON_SCHEDULE, state: { nextRunAtMs } }),
  );
  const scheduler = createScheduler(jobs);
  const before = scheduler.read();
  expect(before.jobs).toHaveLength(1_000);
  const changes = database.db.prepare("SELECT total_changes() AS changes").get();
  const previousRuns = vi.spyOn(Cron.prototype, "previousRuns");
  const result = scheduler.tick();
  expect(scheduler.read()).toEqual(before);
  expect(database.db.prepare("SELECT total_changes() AS changes").get()).toEqual(changes);
  expect(result).toMatchObject({
    accepted: [],
    notifications: [],
    ownerless: [],
    nextWakeAtMs: nextRunAtMs,
  });
  expect(previousRuns).toHaveBeenCalledTimes(0);
});

it("starts an edited daily job while the previous schedule is backing off", () => {
  const result = runTimer({
    schedule: { kind: "cron", expr: "0 12 * * *", tz: "UTC", staggerMs: 0 },
    state: {
      lastRunAtMs: NOW - 60_000,
      lastRunStatus: "error",
      consecutiveErrors: 3,
      scheduleActivatedAtMs: NOW - 30_000,
      nextRunAtMs: NOW,
    },
  });
  expect(result.state.runningAtMs).toBe(NOW);
});

it("reschedules a stale backoff slot", () => {
  const result = runTimer({
    state: {
      nextRunAtMs: NOW - 20_000,
      lastRunAtMs: NOW - 10_000,
      lastRunStatus: "error",
      consecutiveErrors: 1,
    },
  });
  expect(result.state.nextRunAtMs).toBeGreaterThan(NOW);
});

it("repairs a stale future trigger cron slot", () => {
  const result = runTimer({
    schedule: CRON_SCHEDULE,
    state: { nextRunAtMs: NOW + 7 * 24 * 60 * 60_000 + 30_000 },
    payload: { kind: "systemEvent", text: "repair stale future slot" },
    trigger: { script: "json({ fire: false })" },
  });
  expect(result.state.nextRunAtMs).toBe(NOW + 60_000);
});

it("keeps retrying malformed timed schedules until the third failure disables them", () => {
  let current = job("malformed", {
    schedule: { kind: "cron", expr: "0 7 * * *", tz: "Invalid/Timezone" },
  });

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    current = runTimer(current);
    expect(current.state.scheduleErrorCount).toBe(attempt);
    expect(current.enabled).toBe(attempt < 3);
  }
});
