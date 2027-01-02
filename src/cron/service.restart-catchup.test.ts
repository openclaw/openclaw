import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveStaleCronDeliveryError } from "./isolated-agent/delivery-dispatch-policy.js";
import { cronTestDeps, cronTestJob } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import {
  createCronServiceWithStateForTest,
  setupCronServiceSuite,
} from "./service.test-harness.js";
import { waitForCronRunQueue } from "./service/run-queue.js";
import { createCronServiceState, type CronServiceDeps } from "./service/state.js";
import { onTimer, runMissedJobs } from "./service/timer.test-support.js";
import { loadCronStore, saveCronStore } from "./store.js";
import type { CronJob } from "./types.js";

const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "openclaw-cron-restart-",
  baseTimeIso: "2025-12-13T17:00:00.000Z",
});
const time = (value: string) => Date.parse(value);
type RestartDeps = Awaited<ReturnType<typeof fixture>>["deps"];

function expectInterrupted(deps: RestartDeps, runningAtMs: number) {
  expect(deps.runSessionEvent).not.toHaveBeenCalled();
  expect(deps.onEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      jobId: "restart-job",
      action: "finished",
      status: "error",
      error: "cron: job interrupted by gateway restart",
      runAtMs: runningAtMs,
    }),
  );
}

function job(overrides: Partial<CronJob>): CronJob {
  return cronTestJob({
    id: "restart-job",
    name: "restart job",
    createdAtMs: time("2025-12-10T12:00:00Z"),
    updatedAtMs: time("2025-12-13T04:01:00Z"),
    schedule: { kind: "cron", expr: "* * * * *", tz: "UTC" },
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    payload: { kind: "systemEvent", text: "tick" },
    ...overrides,
  });
}

async function fixture(jobs: CronJob[], overrides: Partial<CronServiceDeps> = {}) {
  const store = await makeStorePath();
  await saveCronStore(store.storePath, { version: 1, jobs });
  const deps = cronTestDeps({
    storePath: store.storePath,
    log: logger,
    enqueueSessionEvent: undefined,
    onEvent: vi.fn(),
    runCommandJob: vi.fn(async () => ({ status: "ok" as const })),
    ...overrides,
  });
  return { store, deps };
}

async function restartFixture(jobs: Partial<CronJob> | CronJob[]) {
  const { store, deps } = await fixture(Array.isArray(jobs) ? jobs : [job(jobs)]);
  const { cron, state } = createCronServiceWithStateForTest(deps);
  const dispose = async () => {
    cron.stop();
    await store.cleanup();
  };
  try {
    await cron.start();
    await waitForCronRunQueue(state);
    return { cron, deps, state, [Symbol.asyncDispose]: dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

describe("CronService restart catch-up", () => {
  it.each(["ok", "error"] as const)(
    "starts before a catch-up command settles with %s",
    async (status) => {
      const entered = createDeferred();
      const release = createDeferred<{ status: "ok" | "error"; error?: string }>();
      const { store, deps } = await fixture(
        [
          job({
            sessionTarget: "isolated",
            payload: { kind: "command", argv: ["synthetic-command"] },
            state: { nextRunAtMs: Date.now() - 60_000 },
          }),
        ],
        {
          runCommandJob: async () => {
            entered.resolve();
            return await release.promise;
          },
        },
      );
      const cron = new CronService(deps);
      let started = false;
      const starting = cron.start().then(() => {
        started = true;
      });
      try {
        await entered.promise;
        await vi.waitFor(() => expect(started).toBe(true));
        expect(deps.onEvent).not.toHaveBeenCalledWith(
          expect.objectContaining({ action: "finished" }),
        );
        release.resolve({ status, ...(status === "error" ? { error: "synthetic failure" } : {}) });
        await vi.waitFor(() =>
          expect(deps.onEvent).toHaveBeenCalledWith(
            expect.objectContaining({
              jobId: "restart-job",
              action: "finished",
              status,
              ...(status === "error" ? { error: "synthetic failure" } : {}),
            }),
          ),
        );
        expect((await loadCronStore(store.storePath)).jobs).toMatchObject([
          {
            id: "restart-job",
            state: {
              lastRunStatus: status,
              ...(status === "error" ? { lastError: "synthetic failure" } : {}),
            },
          },
        ]);
      } finally {
        release.resolve({ status: "ok" });
        await starting;
        cron.stop();
        await cron.waitForIdle();
        await store.cleanup();
      }
    },
  );

  it.each([
    ["isolated", "due"],
    ["isolated", "force"],
    ["current", "due"],
    ["current", "force"],
  ] as const)(
    "delivers a late %s one-shot once after restart (%s)",
    async (sessionTarget, mode) => {
      const restartedAt = Date.now();
      const scheduledAt = restartedAt - 4 * 60 * 60_000;
      let stale: string | undefined;
      const { store, deps } = await fixture(
        [
          job({
            schedule: { kind: "at", at: new Date(scheduledAt).toISOString() },
            sessionTarget,
            sessionKey: "agent:main:main",
            payload: { kind: "agentTurn", message: "Appointment starts now" },
            delivery: { mode: "announce", channel: "telegram", to: "123" },
            state: { nextRunAtMs: scheduledAt },
          }),
        ],
        {
          runIsolatedAgentJob: vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(
            async ({ job: executionJob }) => {
              stale = resolveStaleCronDeliveryError({
                job: executionJob,
                runStartedAt: Date.now(),
              });
              return { status: "ok", delivered: stale === undefined };
            },
          ),
        },
      );
      const { cron, state } = createCronServiceWithStateForTest(deps);
      try {
        await cron.start();
        if (mode === "force") {
          await cron.run("restart-job", "force");
        } else {
          vi.setSystemTime(restartedAt + 120_000);
          await onTimer(state);
        }
        await cron.waitForIdle();
        expect(deps.onEvent).toHaveBeenCalledWith(
          expect.objectContaining({ action: "finished", delivered: true }),
        );
        expect(stale).toBeUndefined();
        vi.setSystemTime(restartedAt + 120_000);
        await onTimer(state);
        await cron.waitForIdle();
        expect(deps.runIsolatedAgentJob).toHaveBeenCalledOnce();
      } finally {
        cron.stop();
        await cron.waitForIdle();
        await store.cleanup();
      }
    },
  );

  it("defers an overdue immediate event without waiting for its session turn", async () => {
    const now = Date.now();
    const entered = createDeferred<"session turn">();
    const release = createDeferred<{ status: "ok" }>();
    const runSessionEvent = vi.fn<NonNullable<CronServiceDeps["runSessionEvent"]>>(async () => {
      entered.resolve("session turn");
      return await release.promise;
    });
    const { store, deps } = await fixture(
      [
        job({
          createdAtMs: now - 120_000,
          updatedAtMs: now - 120_000,
          schedule: { kind: "every", everyMs: 60_000, anchorMs: now - 120_000 },
          wakeMode: "now",
          state: { nextRunAtMs: now - 60_000 },
        }),
      ],
      { runSessionEvent },
    );
    const cron = new CronService(deps);
    const starting = cron.start();
    try {
      expect(await Promise.race([starting.then(() => "started"), entered.promise])).toBe("started");
      expect(runSessionEvent).not.toHaveBeenCalled();
      expect((await loadCronStore(store.storePath)).jobs).toMatchObject([
        {
          enabled: true,
          state: { nextRunAtMs: now + 120_000, startupCatchupAtMs: now + 120_000 },
        },
      ]);
    } finally {
      release.resolve({ status: "ok" });
      await starting;
      cron.stop();
      await cron.waitForIdle();
      await store.cleanup();
    }
  });

  it.each<[string, "ok" | "skipped", number, "due" | "force"]>([
    ["successful scheduled", "ok", 190_000, "due"],
    ["skipped scheduled", "skipped", 180_000, "due"],
    ["forced", "ok", 190_000, "force"],
  ])(
    "preserves scheduled-slot ownership after a long %s run on restart",
    async (_label, status, durationMs, mode) => {
      const startedAt = time("2025-12-13T12:00:00Z");
      vi.setSystemTime(startedAt - 60_000);
      const runCommandJob = vi
        .fn<NonNullable<CronServiceDeps["runCommandJob"]>>()
        .mockImplementationOnce(async () => {
          vi.setSystemTime(startedAt + durationMs);
          return { status };
        })
        .mockResolvedValue({ status: "ok", summary: "next occurrence" });
      const { store, deps } = await fixture([], { runCommandJob });
      const original = new CronService(deps);
      const { cron: restarted, state } = createCronServiceWithStateForTest(deps);
      try {
        await original.start();
        const added = await original.add({
          name: "long cron command",
          enabled: true,
          schedule: { kind: "cron", expr: "* * * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-heartbeat",
          payload: { kind: "command", argv: ["synthetic-long-command"] },
          delivery: { mode: "none" },
        });
        vi.setSystemTime(startedAt);
        await expect(original.run(added.id, mode)).resolves.toMatchObject({ ok: true, ran: true });
        expect(original.getJob(added.id)?.state).toMatchObject({
          nextRunAtMs: mode === "force" ? startedAt : startedAt + 240_000,
          lastRunAtMs: startedAt,
          lastDurationMs: durationMs,
        });
        original.stop();
        await original.waitForIdle();
        vi.setSystemTime(startedAt + 200_000);
        await restarted.start();
        await waitForCronRunQueue(state);
        const expectedRuns = mode === "force" ? 2 : 1;
        expect(runCommandJob).toHaveBeenCalledTimes(expectedRuns);
        expect(restarted.getJob(added.id)?.state.nextRunAtMs).toBe(startedAt + 240_000);
        restarted.stop();
        await restarted.waitForIdle();
        vi.setSystemTime(startedAt + 240_000);
        await restarted.start();
        await waitForCronRunQueue(state);
        expect(runCommandJob).toHaveBeenCalledTimes(expectedRuns + 1);
        expect(restarted.getJob(added.id)?.state.nextRunAtMs).toBe(startedAt + 300_000);
      } finally {
        original.stop();
        restarted.stop();
        await Promise.all([original.waitForIdle(), restarted.waitForIdle()]);
        await store.cleanup();
      }
    },
  );

  it("does not replay a completed stale slot during a long run's covered interval", async () => {
    vi.setSystemTime(time("2025-12-13T04:03:20Z"));
    await using h = await restartFixture({
      state: {
        nextRunAtMs: time("2025-12-13T04:00:00Z"),
        lastRunAtMs: time("2025-12-13T04:00:00Z"),
        lastDurationMs: 190_000,
        lastRunStatus: "ok",
      },
    });
    const { cron, deps } = h;
    expect(deps.runSessionEvent).not.toHaveBeenCalled();
    expect(cron.getJob("restart-job")?.state.nextRunAtMs).toBe(time("2025-12-13T04:04:00Z"));
  });

  it("preserves delivery target writeback from a startup catch-up run", async () => {
    const target = job({
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "run" },
      delivery: { mode: "announce", channel: "telegram", to: "https://t.me/obviyus" },
      state: { nextRunAtMs: Date.now() - 60_000 },
    });
    const { store, deps } = await fixture([target]);
    const state = createCronServiceState({
      ...deps,
      runIsolatedAgentJob: async () => {
        const persisted = await loadCronStore(store.storePath);
        const current = persisted.jobs.find((entry) => entry.id === target.id);
        if (current?.delivery) {
          current.delivery.to = "-10012345/6789";
        }
        await saveCronStore(store.storePath, persisted);
        return { status: "ok", delivered: true };
      },
    });
    await runMissedJobs(state);
    expect((await loadCronStore(store.storePath)).jobs[0]).toMatchObject({
      delivery: { to: "-10012345/6789" },
      state: { lastRunStatus: "ok", lastDelivered: true },
    });
  });

  it("does not resurrect a job removed during startup catch-up", async () => {
    const { store, deps } = await fixture([
      job({
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: "run" },
        state: { nextRunAtMs: Date.now() - 60_000 },
      }),
    ]);
    const state = createCronServiceState({
      ...deps,
      runIsolatedAgentJob: async () => {
        await saveCronStore(store.storePath, { version: 1, jobs: [] });
        return { status: "ok", summary: "removed", delivered: false };
      },
    });
    await runMissedJobs(state);
    expect((await loadCronStore(store.storePath)).jobs).toStrictEqual([]);
    expect(state.store?.jobs).toStrictEqual([]);
    expect(deps.onEvent).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: "restart-job", action: "finished", status: "ok" }),
    );
  });

  it.each(["2026-12-24T03:00Z", "2026-12-25T00:00Z"])(
    "repairs a saved daily slot for a monthly agent job before admission at %s",
    async (restart) => {
      vi.setSystemTime(time(restart));
      const schedule = { kind: "cron", expr: "0 9 1 * ?", tz: "Asia/Tokyo" } as const;
      await using h = await restartFixture({
        schedule,
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: "monthly" },
        state: { nextRunAtMs: time("2026-12-25T00:00Z") },
      });
      expect(h.cron.getJob("restart-job")).toMatchObject({
        schedule,
        state: { nextRunAtMs: time("2027-01-01T00:00Z") },
      });
      expect(h.deps.runIsolatedAgentJob).not.toHaveBeenCalled();
    },
  );

  it.each([
    { scenario: "provider reset", errors: 3, keep: true },
    { scenario: "edited after a 429", errors: 1, edited: true },
    { scenario: "exhausted retries", errors: 4 },
    { scenario: "exhausted at admission", errors: 4, due: true },
    { scenario: "exhausted at the backoff floor", errors: 4, secondsBefore: 900 },
    { scenario: "third retry at the backoff floor", errors: 3, secondsBefore: 300, keep: true },
    {
      scenario: "authentication error at the floor",
      errors: 1,
      secondsBefore: 30,
      reason: "auth" as const,
    },
    {
      scenario: "overload retry at the floor",
      errors: 1,
      secondsBefore: 30,
      reason: "overloaded" as const,
      keep: true,
    },
  ])(
    "recovers a monthly job after a failure: $scenario",
    async ({ errors, edited, secondsBefore, due, keep, reason }) => {
      const slot = time("2026-12-25T00:00Z");
      vi.setSystemTime(due ? slot : slot - 10_000);
      const lastRunAtMs = secondsBefore ? slot - secondsBefore * 1_000 : time("2026-12-24T00:00Z");
      await using h = await restartFixture({
        schedule: { kind: "cron", expr: "0 9 1 * ?", tz: "Asia/Tokyo" },
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: "retry" },
        state: {
          lastRunAtMs,
          lastRunStatus: "error",
          lastErrorReason: reason ?? "rate_limit",
          consecutiveErrors: errors,
          scheduleActivatedAtMs: edited ? time("2026-12-24T03:00Z") : undefined,
          nextRunAtMs: slot,
        },
      });
      expect(h.cron.getJob("restart-job")?.state).toMatchObject({
        lastRunAtMs,
        lastErrorReason: reason ?? "rate_limit",
        consecutiveErrors: errors,
        nextRunAtMs: keep ? slot : time("2027-01-01T00:00Z"),
      });
      expect(h.deps.runIsolatedAgentJob).not.toHaveBeenCalled();
    },
  );

  it.each([
    { day: 24, result: "auth", duration: 45_000, delay: 75_000, repair: true },
    { day: 24, result: "overloaded", duration: 45_000, delay: 75_000, repair: false },
    { day: 1, result: "auth", duration: 45_000, delay: 75_000, repair: false },
    { day: 24, result: "ok", duration: 59_500, delay: 61_500, repair: true },
    { day: 24, result: "skipped", duration: 59_000, delay: 61_000, repair: true },
    { day: 1, result: "ok", duration: 59_500, delay: 61_500, repair: false },
  ] as const)(
    "checks the calendar for a delayed deadline after $result on Dec $day",
    async ({ day, result, duration, delay, repair }) => {
      const lastRunAtMs = Date.UTC(2026, 11, day);
      const failed = result === "auth" || result === "overloaded";
      const deadline = lastRunAtMs + delay;
      vi.setSystemTime(repair ? deadline : deadline - 1_000);
      await using h = await restartFixture({
        schedule: { kind: "cron", expr: "0,1 9 1 * ?", tz: "Asia/Tokyo" },
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: "monthly" },
        state: {
          lastRunAtMs,
          lastDurationMs: duration,
          lastRunStatus: failed ? "error" : result,
          lastErrorReason: failed ? result : undefined,
          consecutiveErrors: failed ? 1 : 0,
          nextRunAtMs: deadline,
        },
      });
      expect(h.deps.runIsolatedAgentJob).not.toHaveBeenCalled();
      expect(h.cron.getJob("restart-job")?.state.nextRunAtMs).toBe(
        repair ? time("2027-01-01T00:00Z") : deadline,
      );
    },
  );

  it.each([
    { day: 24, history: "no fire", duration: 45_500, delay: 75_500, repair: true },
    { day: 24, history: "rename", duration: 45_500, delay: 75_500, repair: true },
    { day: 1, history: "rename", duration: 45_500, delay: 75_500, repair: false },
    { day: 24, history: "schedule edit", duration: 45_500, delay: 60_000, repair: true },
    { day: 24, history: "old 429", duration: 29_999, delay: 60_000, repair: true },
    { day: 24, history: "new 429", duration: 45_500, delay: 75_500, repair: false },
    { day: 24, history: "skipped", duration: 45_500, delay: 75_500, repair: true },
  ])(
    "checks a monthly trigger after $history on Dec $day",
    async ({ day, history, duration, delay, repair }) => {
      const start = Date.UTC(2026, 11, day, 9);
      const evaluatedAt = start + duration;
      const nextRunAtMs = start + delay;
      vi.setSystemTime(nextRunAtMs - 1_000);
      const updatedAtMs = history === "no fire" ? evaluatedAt : evaluatedAt + 10_000;
      const edited = history === "schedule edit";
      const state: CronJob["state"] = {
        nextRunAtMs,
        lastTriggerEvalAtMs: history === "skipped" ? undefined : evaluatedAt,
        scheduleActivatedAtMs: edited ? updatedAtMs : start - 2 * 86_400_000,
      };
      if (history === "skipped") {
        state.lastRunAtMs = start;
        state.lastDurationMs = duration;
        state.lastRunStatus = "skipped";
      } else if (history === "old 429" || history === "new 429") {
        state.lastRunAtMs = history === "new 429" ? start : start - 86_400_000;
        state.lastDurationMs = duration;
        state.lastRunStatus = "error";
        state.lastErrorReason = "rate_limit";
        state.consecutiveErrors = history === "new 429" ? 1 : 0;
      }
      await using h = await restartFixture({
        schedule: { kind: "cron", expr: edited ? "1 9 1 * ?" : "0,1 9 1 * ?", tz: "UTC" },
        trigger: { script: "json({ fire: false })" },
        updatedAtMs,
        state,
      });
      const stored = h.cron.getJob("restart-job")?.state;
      expect(stored?.lastTriggerEvalAtMs).toBe(history === "skipped" ? undefined : evaluatedAt);
      const corrected = edited ? time("2027-01-01T09:01Z") : time("2027-01-01T09:00Z");
      expect(stored?.nextRunAtMs).toBe(repair ? corrected : nextRunAtMs);
    },
  );

  it("does not defer an isolated cron job whose persisted due slot finished as skipped", async () => {
    vi.setSystemTime(time("2025-12-13T11:00:00Z"));
    await using h = await restartFixture({
      schedule: { kind: "cron", expr: "10 9 * * *", tz: "UTC" },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "daily reminder" },
      state: {
        nextRunAtMs: time("2025-12-13T09:10:00Z"),
        lastRunAtMs: time("2025-12-13T09:10:30Z"),
        lastRunStatus: "skipped",
      },
    });
    const { cron, deps } = h;
    expect(deps.runIsolatedAgentJob).not.toHaveBeenCalled();
    expect(deps.runSessionEvent).not.toHaveBeenCalled();
    expect(cron.getJob("restart-job")?.state).toMatchObject({
      lastRunStatus: "skipped",
      nextRunAtMs: time("2025-12-14T09:10:00Z"),
    });
  });

  it("replays a cron slot due exactly at restart behind a completed persisted slot", async () => {
    vi.setSystemTime(time("2025-12-13T04:02:00Z"));
    await using h = await restartFixture({
      state: {
        nextRunAtMs: time("2025-12-13T04:01:00Z"),
        lastRunAtMs: time("2025-12-13T04:01:00Z"),
        lastRunStatus: "ok",
      },
    });
    const { cron, deps, state } = h;
    expect(deps.runSessionEvent).not.toHaveBeenCalled();
    expect(cron.getJob("restart-job")?.state.nextRunAtMs).toBe(time("2025-12-13T04:04:00Z"));
    vi.setSystemTime(time("2025-12-13T04:04:00Z"));
    await onTimer(state);
    expect(deps.runSessionEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        text: "tick",
        job: expect.objectContaining({ sessionTarget: "main" }),
      }),
    );
  });

  it("keeps a rate-limit retry preserved by a manual run until its scheduled time", async () => {
    const retryAt = time("2025-12-13T04:30:00Z");
    vi.setSystemTime(time("2025-12-13T04:05:01Z"));
    await using h = await restartFixture({
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "retry" },
      state: {
        lastRunAtMs: time("2025-12-13T04:01:00Z"),
        lastRunStatus: "error",
        lastErrorReason: "rate_limit",
        nextRunAtMs: retryAt,
        forcePreservedNextRunAtMs: retryAt,
      },
    });
    expect(h.cron.getJob("restart-job")?.state.nextRunAtMs).toBe(retryAt);
    vi.setSystemTime(retryAt);
    await onTimer(h.state);
    expect(h.deps.runIsolatedAgentJob).toHaveBeenCalledOnce();
  });

  it("marks interrupted recurring jobs failed instead of replaying them on startup", async () => {
    const runningAtMs = time("2025-12-13T16:30:00Z");
    await using h = await restartFixture({
      schedule: { kind: "cron", expr: "0 16 * * *", tz: "UTC" },
      state: { nextRunAtMs: time("2025-12-13T16:00:00Z"), runningAtMs },
    });
    const { cron, deps } = h;
    expectInterrupted(deps, runningAtMs);
    const stored = cron.getJob("restart-job");
    expect(stored?.state.runningAtMs).toBeUndefined();
    expect(stored?.state).toMatchObject({
      lastStatus: "error",
      lastRunStatus: "error",
      lastRunAtMs: runningAtMs,
      lastError: "cron: job interrupted by gateway restart",
    });
    expect(stored?.state.nextRunAtMs).toBeGreaterThan(Date.now());
  });

  it.each([
    { kind: "every", everyMs: 300_000, anchorMs: time("2025-12-13T16:54:00Z") },
    { kind: "cron", expr: "59 16 * * *", tz: "UTC" },
  ] satisfies CronJob["schedule"][])(
    "catches up a $kind slot edited during an interrupted run",
    async (schedule) => {
      const editedAt = time("2025-12-13T16:54:00Z");
      await using h = await restartFixture({
        schedule,
        sessionTarget: "isolated",
        payload: { kind: "command", argv: ["echo", "replacement"] },
        state: {
          runningAtMs: editedAt - 1_000,
          runningScheduleChangeId: "schedule-edit",
          scheduleActivatedAtMs: editedAt,
          nextRunAtMs: time("2025-12-13T16:59:00Z"),
        },
      });
      expectInterrupted(h.deps, editedAt - 1_000);
      expect(h.deps.runCommandJob).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { kind: "every", everyMs: 15_000 },
    { kind: "cron", expr: "15 * * * * *", tz: "UTC" },
  ] satisfies CronJob["schedule"][])(
    "launches the advertised slot after a second edit to $kind",
    async (schedule) => {
      const now = Date.now();
      await using h = await restartFixture({
        schedule: { kind: "every", everyMs: 300_000, anchorMs: now - 1_000 },
        sessionTarget: "isolated",
        payload: { kind: "command", argv: ["echo", "edited twice"] },
        state: {
          runningAtMs: now - 2_000,
          runningScheduleChangeId: "first-edit",
          nextRunAtMs: now + 299_000,
        },
      });
      const edited = await h.cron.update("restart-job", { schedule });
      expect(edited.state.nextRunAtMs).toBe(now + 15_000);
      vi.setSystemTime(now + 15_000);
      await onTimer(h.state);
      expect(h.deps.runCommandJob).toHaveBeenCalledOnce();
    },
  );

  it("releases queued reservations and runs due jobs after restart", async () => {
    const dueAt = time("2025-12-13T16:30:00Z");
    const persistedState = { nextRunAtMs: dueAt, queuedAtMs: time("2025-12-13T16:45:00Z") };
    await using h = await restartFixture([
      job({
        id: "recurring",
        schedule: { kind: "every", everyMs: 60_000 },
        state: persistedState,
      }),
      job({
        id: "one-shot",
        deleteAfterRun: true,
        schedule: { kind: "at", at: new Date(dueAt).toISOString() },
        state: persistedState,
      }),
    ]);
    const { cron, deps, state } = h;
    expect(deps.runSessionEvent).not.toHaveBeenCalled();
    const firstAt = time("2025-12-13T17:02:00Z");
    expect(cron.getJob("recurring")?.state.nextRunAtMs).toBe(firstAt);
    vi.setSystemTime(firstAt);
    await onTimer(state);
    expect(deps.runSessionEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ job: expect.objectContaining({ id: "recurring" }) }),
    );
    vi.setSystemTime(firstAt + 5_000);
    await onTimer(state);
    expect(deps.runSessionEvent).toHaveBeenCalledTimes(2);
    expect(cron.getJob("recurring")).toMatchObject({
      enabled: true,
      state: { lastRunStatus: "ok" },
    });
    expect(cron.getJob("recurring")?.state.queuedAtMs).toBeUndefined();
    expect(cron.getJob("one-shot")).toBeUndefined();
    expect(deps.onEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({
        action: "finished",
        error: "cron: job interrupted by gateway restart",
      }),
    );
  });

  it("does not mistake a future retry for a rescheduled one-shot on restart", async () => {
    const runningAtMs = time("2025-12-13T16:30:00Z");
    await using h = await restartFixture({
      deleteAfterRun: true,
      schedule: { kind: "at", at: "2025-12-13T16:00:00Z" },
      updatedAtMs: runningAtMs,
      state: { nextRunAtMs: time("2025-12-13T18:00:00Z"), runningAtMs },
    });
    const { cron, deps } = h;
    const recovered = cron.getJob("restart-job");
    expect(recovered).toMatchObject({
      enabled: false,
      deleteAfterRun: true,
      schedule: { kind: "at", at: "2025-12-13T16:00:00.000Z" },
      state: {
        lastRunAtMs: runningAtMs,
        lastRunStatus: "error",
        lastDeliveryStatus: "unknown",
      },
    });
    expect(recovered?.state).toMatchObject({
      runningAtMs: undefined,
      nextRunAtMs: undefined,
      startupCatchupAtMs: undefined,
    });
    expectInterrupted(deps, runningAtMs);
  });

  it("keeps missed cron slots paused until run-end error backoff expires after restart", async () => {
    vi.setSystemTime(time("2025-12-13T04:01:59Z"));
    await using h = await restartFixture({
      state: {
        nextRunAtMs: time("2025-12-13T04:10:00Z"),
        lastRunAtMs: time("2025-12-13T04:00:00Z"),
        lastDurationMs: 90_000,
        lastStatus: "error",
        consecutiveErrors: 1,
      },
    });
    const { cron, deps, state } = h;
    expect(deps.runSessionEvent).not.toHaveBeenCalled();
    expect(cron.getJob("restart-job")?.state.nextRunAtMs).toBe(time("2025-12-13T04:02:00Z"));
    cron.stop();
    vi.setSystemTime(time("2025-12-13T04:02:00Z"));
    await cron.start();
    expect(deps.runSessionEvent).not.toHaveBeenCalled();
    expect(cron.getJob("restart-job")?.state.nextRunAtMs).toBe(time("2025-12-13T04:04:00Z"));
    vi.setSystemTime(time("2025-12-13T04:04:00Z"));
    await onTimer(state);
    expect(deps.runSessionEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "tick" }),
    );
  });

  it("keeps past-due retries paused with lastRunStatus-only history and run-end backoff", async () => {
    vi.setSystemTime(time("2025-12-13T04:01:59Z"));
    await using h = await restartFixture({
      schedule: { kind: "every", everyMs: 60_000, anchorMs: time("2025-12-13T04:00:00Z") },
      state: {
        nextRunAtMs: time("2025-12-13T04:00:30Z"),
        lastRunAtMs: time("2025-12-13T04:00:00Z"),
        lastDurationMs: 90_000,
        lastRunStatus: "error",
        consecutiveErrors: 1,
      },
    });
    const { cron, deps } = h;
    expect(deps.runSessionEvent).not.toHaveBeenCalled();
    expect(cron.getJob("restart-job")?.state.nextRunAtMs).toBe(time("2025-12-13T04:02:00Z"));
    expect(cron.getJob("restart-job")?.state.lastRunStatus).toBe("error");
    expect(cron.getJob("restart-job")?.state.lastStatus).toBeUndefined();
  });

  it.each([
    {
      label: "the first second of a slot",
      restart: "2025-12-13T04:02:00.500Z",
      last: "2025-12-13T04:01:00Z",
      next: "2025-12-13T04:03:00Z",
    },
    {
      label: "a slot after a long completed run",
      restart: "2025-12-13T04:04:20Z",
      last: "2025-12-13T04:00:00Z",
      next: "2025-12-13T04:05:00Z",
      durationMs: 190_000,
    },
    {
      label: "a daylight-saving fold",
      restart: "2026-11-01T06:05:00Z",
      last: "2026-10-31T07:30:00Z",
      next: "2026-11-01T08:30:00Z",
      expr: "30 1,3 * * *",
      tz: "America/New_York",
    },
    {
      label: "a spring-forward gap",
      restart: "2027-03-14T07:05:00Z",
      last: "2027-03-13T08:45:00Z",
      next: "2027-03-14T07:45:00Z",
      expr: "45 1,2,3 * * *",
      tz: "America/New_York",
    },
  ])(
    "replays a missed slot across $label only once",
    async ({ restart, last, next, expr = "* * * * *", tz = "UTC", durationMs }) => {
      vi.setSystemTime(time(restart));
      await using h = await restartFixture({
        schedule: { kind: "cron", expr, tz },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "command", argv: ["echo", "FIRED"] },
        state: {
          nextRunAtMs: time(next),
          lastRunAtMs: time(last),
          lastStatus: "ok",
          lastDurationMs: durationMs,
        },
      });
      const { cron, deps } = h;
      expect(deps.runCommandJob).toHaveBeenCalledOnce();
      expect(cron.getJob("restart-job")?.state).toMatchObject({
        lastRunAtMs: time(restart),
        nextRunAtMs: time(next),
      });
      cron.stop();
      await cron.start();
      expect(deps.runCommandJob).toHaveBeenCalledOnce();
    },
  );
});
