import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cronTestDeps,
  cronTestInput,
  cronTestJob,
} from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import {
  createMockCronStateForJobs,
  setupCronServiceSuite,
  writeCronStoreSnapshot,
} from "./service.test-harness.js";
import { needsCronTimerMaintenance } from "./service/jobs-scheduling.js";
import { recomputeNextRunsForMaintenance } from "./service/jobs-scheduling.test-support.js";
import { loadCronJobsStore } from "./store.js";
import type { CronJob } from "./types.js";

const now = Date.parse("2026-05-05T12:00:00Z");
const badFuture = Date.parse("2026-05-12T16:00:00Z");
const startedAt = Date.parse("2026-03-01T12:00:00Z");

function checkMaintenance(
  overrides: Partial<CronJob>,
  nextRunAtMs: number | undefined,
  { nowMs = now, changed = false, recomputeExpired = false } = {},
) {
  const job = cronTestJob({
    id: "maintenance",
    schedule: { kind: "cron", expr: "0 0 21 * * *", tz: "Asia/Shanghai", staggerMs: 0 },
    sessionTarget: "main",
    payload: { kind: "systemEvent", text: "tick" },
    ...overrides,
  });
  const state = createMockCronStateForJobs({ jobs: [job], nowMs });
  expect(
    recomputeNextRunsForMaintenance(state, { recomputeExpired, deferredNotifications: [] }),
  ).toBe(changed);
  expect(job.state.nextRunAtMs).toBe(nextRunAtMs);
  expect(job.state.scheduleErrorCount).toBeUndefined();
  return { job, state };
}

it("schedules loaded every jobs without backfilling anchorMs", () => {
  const { job } = checkMaintenance(
    {
      createdAtMs: startedAt - 120_000,
      schedule: { kind: "every", everyMs: 60_000 },
    },
    startedAt + 60_000,
    { nowMs: startedAt, recomputeExpired: true, changed: true },
  );
  expect(job.schedule).toEqual({ kind: "every", everyMs: 60_000 });
});

it.each([12, 14])("realigns a saved %i:17 slot to the host's 13:17", (hour) => {
  const local = (h: number) => new Date(2026, 0, 15, h, 17).getTime();
  checkMaintenance(
    {
      schedule: { kind: "cron", expr: "17 13 * * *" },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "daily" },
      state: { nextRunAtMs: local(hour) },
    },
    local(13),
    { nowMs: local(11), changed: true },
  );
});

it.each(["pacedNextRunAtMs", "startupCatchupAtMs", "forcePreservedNextRunAtMs"] as const)(
  "skips maintenance for a host-local deadline matching %s",
  (marker) => {
    const nextRunAtMs = now + 30_000;
    const job = cronTestJob({
      id: marker,
      schedule: { kind: "cron", expr: "17 13 * * *" },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "daily" },
      state: { nextRunAtMs, [marker]: nextRunAtMs },
    });
    expect(needsCronTimerMaintenance(job, now)).toBe(false);
  },
);

it("preserves a provider reset beyond ordinary backoff on a host-local schedule", () => {
  const local = (minute: number) => new Date(2026, 0, 15, 9, minute).getTime();
  checkMaintenance(
    {
      schedule: { kind: "cron", expr: "0 9 * * *", staggerMs: 0 },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "daily" },
      state: {
        lastRunAtMs: local(0),
        lastRunStatus: "error",
        consecutiveErrors: 1,
        nextRunAtMs: local(45),
      },
    },
    local(45),
    { nowMs: local(1) },
  );
});

it.each([
  { name: "early system-event slots", state: { nextRunAtMs: now + 30 * 60_000 } },
  {
    name: "stale future slots after error backoff expires",
    state: {
      nextRunAtMs: badFuture,
      lastRunAtMs: Date.parse("2026-05-04T00:00:00Z"),
      lastStatus: "error" as const,
      consecutiveErrors: 1,
    },
  },
])("repairs $name", ({ state }) => {
  checkMaintenance({ state }, now + 60 * 60_000, { changed: true });
});

it.each([
  ["without duration", 120, 60, 600, undefined],
  ["from run end", 600, 90, 1230, 240_000],
] as const)(
  "preserves retry backoff %s",
  (_name, nowSeconds, runSeconds, retrySeconds, lastDurationMs) => {
    const at = (seconds: number) => Date.parse("2025-12-13T04:00:00Z") + seconds * 1000;
    checkMaintenance(
      {
        schedule: { kind: "cron", expr: "* * * * *", tz: "UTC" },
        state: {
          nextRunAtMs: at(retrySeconds),
          lastRunAtMs: at(runSeconds),
          lastDurationMs,
          lastStatus: "error",
          consecutiveErrors: 4,
        },
      },
      at(retrySeconds),
      { nowMs: at(nowSeconds) },
    );
  },
);

it.each([
  [
    "exact-second slots multiple intervals ahead (#81691)",
    "0 9 * * *",
    "Pacific/Honolulu",
    Date.parse("2026-05-08T19:00:00Z"),
  ],
  ["future slots while probing malformed schedules", "not a valid cron", "UTC", badFuture],
] as const)("preserves %s", (_name, expr, tz, nextRunAtMs) => {
  checkMaintenance(
    { schedule: { kind: "cron", expr, tz, staggerMs: 0 }, state: { nextRunAtMs } },
    nextRunAtMs,
  );
});

it.each([true, false])("preserves startup catch-up deferrals only while enabled=%s", (enabled) => {
  const deferred = now + 120_000;
  const { job, state } = checkMaintenance(
    { enabled, state: { nextRunAtMs: deferred, startupCatchupAtMs: deferred } },
    enabled ? deferred : undefined,
    { changed: !enabled },
  );
  expect(job.state.startupCatchupAtMs).toBe(enabled ? deferred : undefined);
  if (enabled) {
    expect(
      recomputeNextRunsForMaintenance(state, {
        deferredNotifications: [],
        nowMs: deferred,
        repairFutureCronNextRunAtMs: true,
      }),
    ).toBe(false);
    expect(job.state).toMatchObject({ nextRunAtMs: deferred, startupCatchupAtMs: deferred });
  }
});

describe("cold-store schedule maintenance", () => {
  const { makeStorePath } = setupCronServiceSuite();
  const base = Date.parse("2025-12-13T00:00:00.000Z");
  let storePath: string;
  let cron: CronService;
  let deps: ReturnType<typeof cronTestDeps>;
  beforeEach(async () => {
    ({ storePath } = await makeStorePath());
    deps = cronTestDeps({ storePath });
    cron = new CronService(deps);
  });
  afterEach(() => cron.stop());

  it("preserves a due every-job nextRunAtMs when an unrelated job is added", async () => {
    const lastRunAtMs = base;
    const dueSlot = base + 10_000;
    const nowDue = dueSlot + 50;
    const job = cronTestJob({
      id: "every-10s",
      name: "every 10s",
      createdAtMs: base - 10_000,
      updatedAtMs: base,
      schedule: { kind: "every", everyMs: 10_000, anchorMs: base - 10_000 },
      payload: { kind: "agentTurn", message: "tick" },
      delivery: { mode: "announce" },
      state: { lastRunAtMs, lastRunStatus: "ok", nextRunAtMs: dueSlot },
    });

    await writeCronStoreSnapshot({ storePath, jobs: [job] });
    vi.setSystemTime(new Date(nowDue));

    await cron.add(
      cronTestInput({
        name: "unrelated daily",
        schedule: { kind: "cron", expr: "0 9 * * *" },
        payload: { kind: "agentTurn", message: "daily" },
      }),
    );

    const current = (await cron.list({ includeDisabled: true })).find((j) => j.id === job.id)!;
    expect(current.state.lastRunAtMs).toBe(lastRunAtMs);
    expect(current.state.nextRunAtMs).toBe(current.state.lastRunAtMs! + 10_000);
    expect(current.state.nextRunAtMs).toBeLessThanOrEqual(nowDue);
    expect(current.state.nextRunAtMs).toBe(dueSlot);

    const persisted = await loadCronJobsStore(storePath);
    expect(persisted.jobs.find((j) => j.id === job.id)?.state).toMatchObject({
      lastRunAtMs,
      nextRunAtMs: dueSlot,
    });
    expect(deps.runIsolatedAgentJob).not.toHaveBeenCalled();
  });

  it("preserves a due sibling while backfilling another enabled sibling on cold-store remove", async () => {
    function createJob(id: string, schedule: CronJob["schedule"], nextRunAtMs?: number): CronJob {
      return cronTestJob({
        id,
        createdAtMs: base - 3_600_000,
        updatedAtMs: base - 10_000,
        schedule,
        payload: { kind: "agentTurn", message: "tick" },
        delivery: { mode: "none" },
        state: nextRunAtMs === undefined ? {} : { nextRunAtMs },
      });
    }

    await writeCronStoreSnapshot({
      storePath,
      jobs: [
        createJob("due-every", { kind: "every", everyMs: 10_000 }, base - 5_000),
        createJob("missing-next", { kind: "cron", expr: "0 9 * * *", tz: "UTC" }),
        createJob("to-remove", { kind: "cron", expr: "0 12 * * *", tz: "UTC" }, base + 3_600_000),
      ],
    });

    const result = await cron.remove("to-remove");
    expect(result).toEqual({ ok: true, removed: true });

    const persisted = await loadCronJobsStore(storePath);
    const byId = new Map(persisted.jobs.map((job) => [job.id, job]));

    expect(byId.has("to-remove")).toBe(false);
    expect(byId.get("due-every")?.state.nextRunAtMs).toBe(base - 5_000);
    expect(byId.get("missing-next")?.state.nextRunAtMs).toBeGreaterThan(base);
  });
});
