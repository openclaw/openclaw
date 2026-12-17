import { expect, it, vi } from "vitest";
import {
  createCronRegressionState,
  createIsolatedRegressionJob,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { AsyncWorkScope, trackAsyncWork } from "../../shared/async-work-scope.js";
import {
  clearCronJobActive,
  markCronJobActive,
  requestActiveCronJobCancellation,
} from "../active-jobs.js";
import { resolveCronRecoveryFailureDetail } from "../isolated-agent/run-finalize.js";
import { readCronRunRecordsForTests } from "../run-history.test-support.js";
import { saveCronStore } from "../store.js";
import { inspectActiveCronRunReceipt } from "../store/run-receipt-store.test-support.js";
import type { CronJob } from "../types.js";
import { getSuspensionVisibleCronTaskRunCount } from "./active-run-cancellation.js";
import { resetActiveCronTaskRunsForTests } from "./active-run-cancellation.test-support.js";
import { handOver, stop } from "./ops-lifecycle.js";
import { update } from "./ops-mutations.js";
import type { CronServiceDeps, CronServiceState } from "./state.js";
import { executeJobCoreWithTimeout } from "./timer-job-runner.js";
import { onTimer, runMissedJobs } from "./timer.test-support.js";

const SCHEDULED_AT = Date.parse("2026-05-10T09:00:00.000Z");
const fixtures = setupCronRegressionFixtures({
  prefix: "cron-service-timeout-watchdog-",
  baseTimeIso: new Date(SCHEDULED_AT).toISOString(),
});
type RunnerArgs = Parameters<CronServiceDeps["runIsolatedAgentJob"]>[0];
const agentIdentity = {
  provider: "deepseek",
  model: "deepseek-v4-pro",
  sessionId: "sess-attrib",
  sessionKey: "key-attrib",
} as const;
const done = { status: "ok", summary: "done" } as const;
type FixtureDeps = Partial<Parameters<typeof createCronRegressionState>[0]>;

function attribution(jobId: string) {
  return { jobId, phase: "tool_execution_started" as const, ...agentIdentity };
}

function dueJob(id: string, overrides?: Partial<CronJob>): CronJob {
  return {
    ...createIsolatedRegressionJob({
      id,
      name: id,
      scheduledAt: SCHEDULED_AT,
      schedule: { kind: "at", at: new Date(SCHEDULED_AT).toISOString() },
      payload: { kind: "agentTurn", message: "work", timeoutSeconds: 1_200 },
      state: { nextRunAtMs: SCHEDULED_AT },
    }),
    ...overrides,
  };
}

function agentJob(id: string, timeoutSeconds: number) {
  return dueJob(id, { payload: { kind: "agentTurn", message: "work", timeoutSeconds } });
}

function sessionEventJob(id: string, overrides: Partial<CronJob> = {}) {
  return dueJob(id, {
    sessionTarget: "main",
    wakeMode: "now",
    payload: { kind: "systemEvent", text: "check scheduled work" },
    schedule: { kind: "every", everyMs: 60_000, anchorMs: SCHEDULED_AT - 60_000 },
    ...overrides,
  });
}

async function fixture(job: CronJob, deps: FixtureDeps) {
  const { storePath } = fixtures.makeStorePath();
  await saveCronStore(storePath, { version: 1, jobs: [job] });
  let now = SCHEDULED_AT;
  const state = createCronRegressionState({
    storePath,
    nowMs: () => now,
    runIsolatedAgentJob: vi.fn(),
    ...deps,
  });
  return {
    state,
    jobState: () => requireJob(state, job.id).state,
    advance: async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      now += ms;
    },
  };
}

function requireJob(state: CronServiceState, id: string) {
  const job = state.store?.jobs.find((candidate) => candidate.id === id);
  if (!job) {
    throw new Error(`expected cron job ${id}`);
  }
  return job;
}

function pendingRunner(report?: (args: RunnerArgs) => void) {
  const started = createDeferred<AbortSignal | undefined>();
  const result = createDeferred<{ status: "ok"; summary: string }>();
  const run = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async (args) => {
    report?.(args);
    started.resolve(args.abortSignal);
    return await result.promise;
  });
  return { run, started, result };
}

async function drain(...runs: Promise<unknown>[]) {
  await Promise.allSettled(runs);
  await vi.waitFor(() => expect(getSuspensionVisibleCronTaskRunCount()).toBe(0));
}

it.each([false, true])(
  "bounds session adoption without charging lane wait to the payload (lane wait: %s)",
  async (waiting) => {
    const runner = pendingRunner();
    let admitLane: (() => void) | undefined;
    let waitAgain: (() => void) | undefined;
    const job = agentJob(`unstarted-session-${waiting}`, 1);
    job.sessionTarget = "main";
    const { state, advance, jobState } = await fixture(job, {
      runSessionEvent: async ({ onLaneWait, onExecutionStarted, abortSignal }) => {
        onLaneWait?.({ waiting });
        admitLane = () => onLaneWait?.({ waiting: false });
        waitAgain = () => {
          onExecutionStarted?.();
          onLaneWait?.({ waiting: true });
        };
        runner.started.resolve(abortSignal);
        return await runner.result.promise;
      },
    });
    const timer = onTimer(state);
    try {
      const signal = await runner.started.promise;
      if (waiting) {
        await advance(20 * 60_000);
        expect(signal?.aborted).toBe(false);
        expect(jobState().runningAtMs).toBeDefined();
        admitLane?.();
        await advance(250);
        waitAgain?.();
        await advance(20 * 60_000);
        expect(signal?.aborted).toBe(false);
        admitLane?.();
        await advance(749);
        expect(signal?.aborted).toBe(false);
      }
      await advance(waiting ? 1 : 1_000);
      expect(signal?.reason).toMatchObject({ name: "TimeoutError" });
      await timer;
      expect(jobState().runningAtMs).toBeUndefined();
      expect(readCronRunRecordsForTests(job.id)).toEqual([
        expect.objectContaining({ status: "timed_out", error: "cron: job execution timed out" }),
      ]);
    } finally {
      stop(state);
      runner.result.resolve(done);
      await drain(timer);
    }
  },
);

it("keeps a saved one-shot reminder when its outbound delivery times out", async () => {
  const job = sessionEventJob("saved-reminder", {
    schedule: { kind: "at", at: new Date(SCHEDULED_AT).toISOString() },
  });
  const runner = pendingRunner();
  const { state, advance, jobState } = await fixture(job, {
    runSessionEvent: async ({ onExecutionStarted, onReplyCommitted, abortSignal }) => {
      onExecutionStarted?.(attribution(job.id));
      onReplyCommitted?.(done);
      runner.started.resolve(abortSignal);
      return runner.result.promise;
    },
  });
  const timer = onTimer(state);
  try {
    await runner.started.promise;
    await advance(600_001);
    await timer;
    expect(jobState()).toMatchObject({ lastRunStatus: "ok", lastDeliveryStatus: "unknown" });
    expect(jobState().nextRunAtMs).toBeUndefined();
  } finally {
    stop(state);
    runner.result.resolve(done);
    await drain(timer, runner.result.promise);
  }
});

it.each(["announce", "webhook"] as const)(
  "states a confirmed scheduler deadline only on human alerts after a started run hangs (%s)",
  async (mode) => {
    const initial = agentJob("hung-after-start-" + mode, 1);
    const job = {
      ...initial,
      schedule: { kind: "every", everyMs: 10_000, anchorMs: SCHEDULED_AT - 10_000 } as const,
      failureAlert:
        mode === "webhook"
          ? { mode, to: "https://example.invalid/alerts", after: 1 }
          : { mode, channel: "matrix", to: "!confirmed-deadline:matrix-qa.test", after: 1 },
    };
    const runner = pendingRunner(({ onExecutionStarted }) =>
      onExecutionStarted?.({ jobId: job.id, phase: "model_call_started" }),
    );
    const sendCronFailureAlert = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(
      async () => {},
    );
    const { state, advance, jobState } = await fixture(job, {
      runIsolatedAgentJob: runner.run,
      sendCronFailureAlert,
    });
    const timer = onTimer(state);
    try {
      const signal = await runner.started.promise;
      await advance(999);
      expect(signal?.aborted).toBe(false);
      await advance(11);
      await timer;
      expect(signal?.reason).toMatchObject({ name: "TimeoutError" });
      expect(jobState().lastErrorReason).toBe("timeout");
      expect(requireJob(state, job.id).enabled).toBe(true);
      expect(jobState().nextRunAtMs).toBeGreaterThan(SCHEDULED_AT);
      expect(sendCronFailureAlert).toHaveBeenCalledOnce();
      const text = sendCronFailureAlert.mock.calls[0]?.[0].payload.text;
      if (mode === "webhook") {
        expect(text).toContain("Cause: timeout");
        expect(text).toContain(jobState().lastError);
        expect(text).not.toContain("The automation ran out of time.");
        expect(text).not.toContain("Check automation history");
      } else {
        expect(text).toContain(
          "The automation ran out of time.\nCheck automation history to see where it stopped.",
        );
        expect(text).not.toMatch(/retry|run it again/i);
      }
    } finally {
      stop(state);
      runner.result.resolve(done);
      await drain(timer, runner.result.promise);
    }
  },
);

it.each([
  { first: "proxy", latest: "scheduler", mode: "announce" },
  { first: "scheduler", latest: "proxy", mode: "announce" },
  { first: "proxy", latest: "scheduler", mode: "webhook" },
  { first: "scheduler", latest: "proxy", mode: "webhook" },
  { first: "proxy", latest: "agent", mode: "announce" },
  { first: "agent", latest: "proxy", mode: "announce" },
] as const)(
  "describes only the latest result in a timeout streak ($first → $latest, $mode)",
  async ({ first, latest, mode }) => {
    const job = agentJob("timeout-streak-" + first + "-" + latest + "-" + mode, 1);
    job.schedule = { kind: "every", everyMs: 10_000, anchorMs: SCHEDULED_AT - 10_000 };
    job.failureAlert =
      mode === "webhook"
        ? { mode, to: "https://example.invalid/alerts", after: 2 }
        : { mode, channel: "matrix", to: "!timeout-streak:matrix-qa.test", after: 2 };
    const pending = pendingRunner(({ onExecutionStarted }) =>
      onExecutionStarted?.({ jobId: job.id, phase: "model_call_started" }),
    );
    const run = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>();
    const runs = latest === "scheduler" ? [first, latest] : [first, latest, latest, latest];
    for (const kind of runs) {
      run.mockImplementationOnce(async (args) => {
        if (kind === "scheduler") {
          return await pending.run(args);
        }
        args.onExecutionStarted?.({ jobId: job.id, phase: "model_call_started" });
        return {
          status: "error",
          executionStarted: true,
          error:
            kind === "proxy"
              ? "Proxy notice: Status: Internal Server Error; code:500"
              : "execution_deadline",
          errorClassification: { kind: "reason", reason: "timeout" },
          ...(kind === "agent"
            ? { failureNotificationDetail: resolveCronRecoveryFailureDetail("execution_deadline") }
            : {}),
        };
      });
    }
    const sendCronFailureAlert = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(
      async () => {},
    );
    const { state, advance, jobState } = await fixture(job, {
      runIsolatedAgentJob: run,
      sendCronFailureAlert,
    });
    const running: Promise<void>[] = [];
    try {
      for (const [index, kind] of runs.entries()) {
        const round = onTimer(state);
        running.push(round);
        if (kind === "scheduler") {
          const signal = await Promise.race([
            pending.started.promise,
            round.then(() => {
              throw new Error("Watchdog run never began");
            }),
          ]);
          await advance(1_010);
          expect(signal?.reason).toMatchObject({ name: "TimeoutError" });
        }
        await round;
        if (kind === "scheduler") {
          pending.result.resolve(done);
          await drain(pending.result.promise);
        }
        expect(run).toHaveBeenCalledTimes(index + 1);
        expect(jobState()).toMatchObject({
          lastErrorReason: "timeout",
          consecutiveErrors: index + 1,
        });
        if (index < runs.length - 1) {
          expect(sendCronFailureAlert).not.toHaveBeenCalled();
          const next = jobState().nextRunAtMs;
          expect(next).toBeGreaterThan(state.deps.nowMs());
          await advance(next! - state.deps.nowMs());
        }
      }
      expect(requireJob(state, job.id).enabled).toBe(true);
      expect(jobState().nextRunAtMs).toBeGreaterThan(state.deps.nowMs());
      expect(sendCronFailureAlert).toHaveBeenCalledOnce();
      const alert = sendCronFailureAlert.mock.calls[0]?.[0];
      const headline = 'Automation "' + job.name + '" failed ' + runs.length + " times in a row";
      if (mode === "webhook") {
        expect(alert?.payload.text).toBe(
          [headline, "Cause: timeout", "Last error: " + jobState().lastError].join("\n"),
        );
      } else {
        const cause =
          latest === "proxy"
            ? "The run was interrupted before it finished."
            : "The automation ran out of time.";
        expect(alert?.payload.text).toContain(
          [
            headline,
            "Latest run: " + cause,
            "Check automation history to see where it stopped.",
          ].join("\n"),
        );
        expect(alert?.payload.text).not.toMatch(/retry|run it again/i);
      }
    } finally {
      stop(state);
      pending.result.resolve(done);
      await drain(...running, pending.result.promise);
    }
  },
);

it("keeps timed-out cron runs from being overwritten by late cancellation", async () => {
  resetActiveCronTaskRunsForTests();
  const job = agentJob("late-cancel-after-timeout", 1);
  const runner = pendingRunner(({ onExecutionStarted }) =>
    onExecutionStarted?.(attribution(job.id)),
  );
  const cleanupStarted = createDeferred();
  const releaseCleanup = createDeferred();
  const cleanupTimedOutAgentRun = vi.fn(async () => {
    cleanupStarted.resolve();
    await releaseCleanup.promise;
  });
  const { state, advance } = await fixture(job, {
    cleanupTimedOutAgentRun,
    runIsolatedAgentJob: runner.run,
  });
  const timer = onTimer(state);
  try {
    await runner.started.promise;
    await advance(1_010);
    await cleanupStarted.promise;
    const receipt = inspectActiveCronRunReceipt({
      storePath: state.deps.storePath,
      jobId: job.id,
    });
    if (!receipt) {
      throw new Error("Expected an admitted cron receipt");
    }
    const runId = `cron:${job.id}:${receipt.startedAtMs}:${receipt.receiptId}`;
    requestActiveCronJobCancellation(job.id, "Cancelled by operator.");
    expect(readCronRunRecordsForTests(job.id)).toEqual([]);
    releaseCleanup.resolve();
    await timer;
    const record = readCronRunRecordsForTests(job.id).find((entry) => entry.runId === runId);
    expect(cleanupTimedOutAgentRun).toHaveBeenCalledOnce();
    expect(record).toMatchObject({
      status: "timed_out",
      sessionKey: "key-attrib",
      detail: { provider: "deepseek", model: "deepseek-v4-pro", sessionId: "sess-attrib" },
    });
    expect(record?.error).toContain("timed out");
    expect(requireJob(state, job.id)).toMatchObject({
      enabled: true,
      state: { lastErrorReason: "timeout" },
    });
    expect(requireJob(state, job.id).state.autoDisabled).toBeUndefined();
    expect(requireJob(state, job.id).state.nextRunAtMs).toBeGreaterThan(SCHEDULED_AT);
  } finally {
    stop(state);
    runner.result.resolve(done);
    releaseCleanup.resolve();
    await drain(timer, runner.result.promise, releaseCleanup.promise);
    resetActiveCronTaskRunsForTests();
  }
});

it.each([false, true])(
  "retries a timed-out one-shot only without reported effects (effects: %s)",
  async (effects) => {
    const job = agentJob("prompt-settlement-timeout", 1);
    job.delivery = { mode: "none" };
    const runner = pendingRunner(({ onExecutionStarted, onPotentialSideEffects }) => {
      onExecutionStarted?.(attribution(job.id));
      if (effects) {
        onPotentialSideEffects?.();
      }
    });
    const { state, advance, jobState } = await fixture(job, { runIsolatedAgentJob: runner.run });
    const first = onTimer(state);
    try {
      await runner.started.promise;
      await advance(1_010);
      await first;
      expect(jobState().lastErrorReason).toBe("timeout");
      expect(requireJob(state, job.id).enabled).toBe(!effects);
      expect(jobState().nextRunAtMs).toBe(effects ? undefined : SCHEDULED_AT + 30_000);
    } finally {
      stop(state);
      runner.result.resolve(done);
      await drain(first, runner.result.promise);
    }
  },
);

it.each([
  { recurring: false, effects: false, edit: false, alert: false, pause: false },
  { recurring: false, effects: true, edit: false, alert: false, pause: false },
  { recurring: true, effects: false, edit: false, alert: false, pause: false },
  { recurring: true, effects: true, edit: false, alert: false, pause: false },
  { recurring: true, effects: true, edit: true, alert: false, pause: false },
  { recurring: true, effects: true, edit: false, alert: false, pause: true },
  { recurring: false, effects: true, edit: false, alert: true, pause: false },
  { recurring: false, effects: true, edit: false, alert: false, pause: true },
  { recurring: false, effects: true, edit: true, alert: false, pause: true },
])(
  "uses late effects before releasing a timeout retry (recurring: $recurring, effects: $effects, edited: $edit, alert: $alert, paused: $pause)",
  async ({ recurring, effects, edit, alert, pause }) => {
    const job = agentJob(
      `late-effect-timeout-${recurring}-${effects}-${edit}-${alert}-${pause}`,
      1,
    );
    job.delivery = { mode: "none" };
    job.failureAlert = alert ? { after: 1, channel: "telegram", to: "synthetic-owner" } : false;
    const sendAlert = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(async () => {});
    if (recurring) {
      job.schedule = { kind: "every", everyMs: 60_000, anchorMs: SCHEDULED_AT };
    }
    const runner = pendingRunner();
    runner.run
      .mockImplementationOnce(async (args) => {
        args.onExecutionStarted?.(attribution(job.id));
        runner.started.resolve(args.abortSignal);
        const result = await runner.result.promise;
        if (effects) {
          args.onPotentialSideEffects?.();
        }
        return { ...result, hadPotentialSideEffects: effects };
      })
      .mockResolvedValue(done);
    const { state, advance, jobState } = await fixture(job, {
      nowMs: Date.now,
      runIsolatedAgentJob: runner.run,
      sendCronFailureAlert: sendAlert,
      cleanupTimedOutAgentRun: async () => {
        throw new Error("cleanup unavailable");
      },
    });
    const first = onTimer(state);
    try {
      await runner.started.promise;
      await advance(recurring ? 21_010 : 1_010);
      await first;
      const retryAt = jobState().nextRunAtMs!;
      expect(retryAt).toBeGreaterThan(SCHEDULED_AT);
      vi.setSystemTime(retryAt + 1);
      await onTimer(state);
      expect(runner.run).toHaveBeenCalledTimes(1);
      if (pause) {
        await update(state, job.id, { enabled: false });
        if (recurring) {
          vi.setSystemTime(SCHEDULED_AT + 90_000);
          await update(state, job.id, { enabled: true });
        }
      }
      if (edit) {
        await update(state, job.id, {
          schedule: recurring
            ? { kind: "every", everyMs: 120_000, anchorMs: SCHEDULED_AT }
            : { kind: "at", at: new Date(SCHEDULED_AT + 120_000).toISOString() },
        });
      }
      const editedNext = jobState().nextRunAtMs;
      const expectedErrors = effects ? (jobState().consecutiveErrors ?? 0) : 0;
      const expectedReason = jobState().lastErrorReason;
      runner.result.resolve(done);
      await vi.waitFor(() =>
        expect(
          inspectActiveCronRunReceipt({ storePath: state.deps.storePath, jobId: job.id }),
        ).toBeUndefined(),
      );
      if (pause && !recurring) {
        if (!edit) {
          await vi.waitFor(() => expect(jobState().oneShotEnded).toBe(true));
        }
        expect(requireJob(state, job.id).enabled).toBe(false);
        expect(jobState().consecutiveErrors).toBe(expectedErrors);
        expect(jobState().lastErrorReason).toBe(expectedReason);
        await update(state, job.id, { enabled: true });
      }
      const expectedNext =
        pause && recurring
          ? editedNext
          : pause && edit
            ? SCHEDULED_AT + 120_000
            : edit
              ? editedNext
              : recurring
                ? SCHEDULED_AT + 60_000
                : undefined;
      if (effects) {
        await vi.waitFor(() => expect(jobState().nextRunAtMs).toBe(expectedNext));
      }
      await onTimer(state);
      expect(runner.run).toHaveBeenCalledTimes(effects ? 1 : 2);
      expect(jobState().consecutiveErrors).toBe(pause ? 0 : expectedErrors);
      expect(readCronRunRecordsForTests(job.id)).toHaveLength(effects ? 1 : 2);
      if (effects) {
        if (!pause) {
          expect(jobState().lastErrorReason).toBe(expectedReason);
        }
        expect(jobState().nextRunAtMs).toBe(expectedNext);
      }
      if (alert) {
        await vi.waitFor(() =>
          expect(sendAlert).toHaveBeenCalledWith(
            expect.objectContaining({
              payload: expect.objectContaining({
                text: expect.stringContaining("This run may have made changes"),
              }),
            }),
          ),
        );
      }
      if (pause && edit) {
        vi.setSystemTime(SCHEDULED_AT + 120_000);
        await onTimer(state);
        expect(runner.run).toHaveBeenCalledTimes(2);
      }
    } finally {
      stop(state);
      runner.result.resolve(done);
      await drain(first, runner.result.promise);
    }
  },
);

it.each([
  { effects: false, edit: false, recurring: false, direct: false, handover: false },
  { effects: true, edit: false, recurring: false, direct: false, handover: false },
  { effects: true, edit: true, recurring: false, direct: false, handover: false },
  { effects: true, edit: false, recurring: true, direct: false, handover: false },
  { effects: true, edit: false, recurring: true, direct: true, handover: false },
  { effects: false, edit: false, recurring: false, direct: false, handover: true },
  { effects: true, edit: false, recurring: false, direct: false, handover: true },
])(
  "waits for terminal execution settlement before owner repair (effects: $effects, edited: $edit, recurring: $recurring, direct: $direct, handover: $handover)",
  async ({ effects, edit, recurring, direct, handover }) => {
    const job = agentJob(
      `terminal-repair-settlement-${effects}-${edit}-${recurring}-${direct}-${handover}`,
      1,
    );
    if (recurring) {
      job.schedule = { kind: "every", everyMs: 60_000, anchorMs: SCHEDULED_AT };
    }
    job.state.consecutiveErrors = 3;
    job.owner = { agentId: "main", sessionKey: "agent:main:owner" };
    job.delivery = { mode: "announce", channel: "telegram", to: "synthetic-owner" };
    job.failureAlert = {
      after: 1,
      cooldownMs: 24 * 60 * 60_000,
      ...(direct ? { channel: "telegram", to: "synthetic-direct" } : {}),
    };
    const repair = vi.fn<NonNullable<CronServiceDeps["runCronFailureRepair"]>>(async () => {});
    const alert = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(async () => {});
    const runner = pendingRunner();
    runner.run.mockImplementationOnce(async (args) => {
      args.onExecutionStarted?.(attribution(job.id));
      runner.started.resolve(args.abortSignal);
      const result = await runner.result.promise;
      if (effects) {
        args.onPotentialSideEffects?.();
      }
      return { ...result, hadPotentialSideEffects: effects };
    });
    const { state, advance, jobState } = await fixture(job, {
      nowMs: Date.now,
      runIsolatedAgentJob: runner.run,
      runCronFailureRepair: repair,
      sendCronFailureAlert: alert,
      cleanupTimedOutAgentRun: async () => {
        throw new Error("cleanup unavailable");
      },
    });
    const first = onTimer(state);
    try {
      await runner.started.promise;
      await advance(1_010);
      await first;
      expect(jobState().consecutiveErrors).toBe(4);
      expect(requireJob(state, job.id).enabled).toBe(recurring);
      expect(repair).not.toHaveBeenCalled();
      if (direct) {
        await vi.waitFor(() => expect(alert).toHaveBeenCalledOnce());
      }
      if (handover) {
        handOver(state);
      }
      const replacementAt = Date.now() + 120_000;
      if (edit) {
        await update(state, job.id, {
          schedule: { kind: "at", at: new Date(replacementAt).toISOString() },
          enabled: true,
        });
      }
      const expectedErrors = jobState().consecutiveErrors;
      runner.result.resolve(done);
      await vi.waitFor(() =>
        expect(
          inspectActiveCronRunReceipt({
            storePath: state.deps.storePath,
            jobId: job.id,
          }),
        ).toBeUndefined(),
      );
      if (effects) {
        await vi.waitFor(() =>
          expect(alert).toHaveBeenCalledWith(
            expect.objectContaining({
              payload: expect.objectContaining({
                text: expect.stringContaining("This run may have made changes"),
              }),
            }),
          ),
        );
        expect(repair).not.toHaveBeenCalled();
      } else if (handover) {
        await vi.waitFor(() => expect(alert).toHaveBeenCalledOnce());
        expect(repair).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(repair).toHaveBeenCalledOnce());
        if (!handover) {
          await vi.waitFor(() =>
            expect(jobState().lastFailureNotificationDeliveryStatus).toBe("delivered"),
          );
        }
        expect(alert).not.toHaveBeenCalled();
      }
      expect(jobState().consecutiveErrors).toBe(expectedErrors);
      if (edit) {
        expect(jobState().nextRunAtMs).toBe(replacementAt);
        expect(requireJob(state, job.id).enabled).toBe(true);
      }
      expect(readCronRunRecordsForTests(job.id)).toHaveLength(1);
    } finally {
      stop(state);
      runner.result.resolve(done);
      await drain(first, runner.result.promise);
    }
  },
);

it.each(["one-shot", "recurring"])(
  "fences %s timeout retries until the original execution settles",
  async (mode) => {
    const job = agentJob(`timeout-retry-settlement-${mode}`, 1);
    job.delivery = { mode: "none" };
    if (mode === "recurring") {
      job.schedule = { kind: "every", everyMs: 60_000, anchorMs: SCHEDULED_AT };
    }
    const cleanup = createDeferred();
    const runner = pendingRunner();
    runner.run
      .mockImplementationOnce(async (args) => {
        args.onExecutionStarted?.(attribution(job.id));
        runner.started.resolve(args.abortSignal);
        return await runner.result.promise;
      })
      .mockResolvedValue(done);
    const { state, advance, jobState } = await fixture(job, {
      nowMs: Date.now,
      runIsolatedAgentJob: runner.run,
      cleanupTimedOutAgentRun: async () => {
        if (mode === "one-shot") {
          throw new Error("cleanup unavailable");
        }
        await cleanup.promise;
      },
    });
    const first = onTimer(state);
    try {
      await runner.started.promise;
      await advance(mode === "recurring" ? 21_010 : 1_010);
      await first;
      expect(jobState().lastStatus).toBe("error");
      expect(requireJob(state, job.id).enabled).toBe(true);
      const retryAt = jobState().nextRunAtMs;
      expect(retryAt).toBeGreaterThan(SCHEDULED_AT);
      if (retryAt === undefined) {
        throw new Error("Expected a retained timeout retry");
      }
      expect(
        inspectActiveCronRunReceipt({ storePath: state.deps.storePath, jobId: job.id }),
      ).toBeDefined();
      vi.setSystemTime(retryAt + 1);
      await onTimer(state);
      expect(runner.run).toHaveBeenCalledTimes(1);
      expect(jobState().nextRunAtMs).toBe(retryAt);
      runner.result.resolve(done);
      await vi.waitFor(() =>
        expect(
          inspectActiveCronRunReceipt({ storePath: state.deps.storePath, jobId: job.id }),
        ).toBeUndefined(),
      );
      expect(readCronRunRecordsForTests(job.id)).toHaveLength(1);
      expect(jobState().consecutiveErrors).toBe(1);
      await onTimer(state);
      expect(runner.run).toHaveBeenCalledTimes(2);
      expect(jobState().lastStatus).toBe("ok");
      expect(readCronRunRecordsForTests(job.id)).toHaveLength(2);
      expect(readCronRunRecordsForTests(job.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: "timed_out" }),
          expect.objectContaining({ status: "succeeded" }),
        ]),
      );
    } finally {
      stop(state);
      runner.result.resolve(done);
      cleanup.resolve();
      await drain(first);
    }
  },
);

it("returns cancellation attribution before the core finishes its owned cleanup (#95873)", async () => {
  resetActiveCronTaskRunsForTests();
  const job = agentJob("cancel-attribution", 0);
  const { storePath } = fixtures.makeStorePath();
  const activeJobMarker = markCronJobActive(job.id);
  const entered = createDeferred();
  const release = createDeferred<{ status: "ok"; summary: string }>();
  const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(
    async ({ onExecutionStarted }) => {
      onExecutionStarted?.(attribution(job.id));
      entered.resolve();
      const result = await release.promise;
      return await trackAsyncWork(() => result);
    },
  );
  const state = createCronRegressionState({
    storePath,
    nowMs: () => SCHEDULED_AT,
    runIsolatedAgentJob,
  });
  const work = new AsyncWorkScope();
  const resultPromise = work.run(() =>
    executeJobCoreWithTimeout(state, job, {
      activeJobMarker,
      runId: `cron:${job.id}:${SCHEDULED_AT}`,
    }),
  );
  try {
    await entered.promise;
    requestActiveCronJobCancellation(job.id, "Cancelled by operator.");
    const result = await resultPromise;
    expect(result).toMatchObject({
      status: "error",
      error: "Cancelled by operator.",
      ...agentIdentity,
    });
    const drained = work.drain();
    release.resolve(done);
    await expect(runIsolatedAgentJob.mock.results[0]?.value).resolves.toEqual({
      status: "ok",
      summary: "done",
    });
    await drained;
  } finally {
    stop(state);
    release.resolve(done);
    await drain(resultPromise, release.promise);
    await work.drain();
    clearCronJobActive(job.id, activeJobMarker);
    resetActiveCronTaskRunsForTests();
  }
});

it("gives CPU-starved isolated setup time to run but still bounds a hung runner", async () => {
  const job = agentJob("busy-setup", 600);
  const runner = pendingRunner();
  const { state, advance } = await fixture(job, { runIsolatedAgentJob: runner.run });
  const cpu = vi.spyOn(process, "threadCpuUsage").mockImplementation(() => ({
    user: performance.now() * 1_000,
    system: 0,
  }));
  const run = executeJobCoreWithTimeout(state, job);
  try {
    const signal = await runner.started.promise;
    await advance(175_000);
    expect(signal?.aborted).toBe(false);
    await advance(65_000);
    expect(signal?.aborted).toBe(true);
    expect((await run).isolatedAgentSetupTimeout?.timeoutMs).toBe(240_000);
  } finally {
    cpu.mockRestore();
    runner.result.resolve(done);
    await drain(run, runner.result.promise);
  }
});

it("notifies setup timeout after startup catch-up finalization", async () => {
  const job = agentJob("startup-setup-timeout", 120);
  const runner = pendingRunner();
  const onIsolatedAgentSetupTimeout = vi.fn();
  const { state, advance, jobState } = await fixture(job, {
    onIsolatedAgentSetupTimeout,
    runIsolatedAgentJob: runner.run,
  });
  const catchup = runMissedJobs(state);
  try {
    const signal = await runner.started.promise;
    await advance(60_100);
    await catchup;
    expect(signal?.aborted).toBe(true);
    expect(jobState()).toMatchObject({
      lastStatus: "error",
      lastError: expect.stringContaining("setup timed out before runner start"),
    });
    expect(onIsolatedAgentSetupTimeout).toHaveBeenCalledWith({
      job: expect.objectContaining({ id: job.id }),
      error: expect.stringContaining("setup timed out before runner start"),
      timeoutMs: 60_000,
    });
  } finally {
    stop(state);
    runner.result.resolve(done);
    await drain(catchup, runner.result.promise);
  }
});

it.each(["finite", "unlimited", "trigger evaluating"] as const)(
  "keeps the correct execution deadline: %s",
  async (mode) => {
    const finite = mode === "finite";
    const unlimited = mode === "unlimited";
    const job =
      finite || unlimited
        ? dueJob(`session-deadline-${mode}`, {
            agentId: "ops",
            sessionKey: "agent:ops:main",
            sessionTarget: "main",
            wakeMode: "now",
            payload: {
              kind: "agentTurn",
              message: "check scheduled work",
              timeoutSeconds: finite ? 15 * 60 : 0,
            },
          })
        : sessionEventJob("session-trigger-watchdog", {
            trigger: { script: "return { fire: true };" },
          });
    const started = createDeferred<AbortSignal | undefined>();
    const release = createDeferred();
    const runSessionEvent = vi.fn<NonNullable<CronServiceDeps["runSessionEvent"]>>(
      async ({ abortSignal, onExecutionStarted }) => {
        onExecutionStarted?.({ jobId: job.id, phase: "model_call_started" });
        started.resolve(abortSignal);
        if (unlimited) {
          await release.promise;
        } else {
          await new Promise<void>((resolve) => {
            if (abortSignal?.aborted) {
              resolve();
            } else {
              abortSignal?.addEventListener("abort", () => resolve(), { once: true });
            }
          });
        }
        return finite ? { status: "error", error: "aborted" } : { status: "ok" };
      },
    );
    const { state, advance } = await fixture(job, {
      nowMs: Date.now,
      defaultAgentId: "main",
      runSessionEvent,
      ...(!finite && !unlimited
        ? {
            evaluateCronTrigger: vi.fn(async () => {
              started.resolve(undefined);
              return await new Promise<never>(() => {});
            }),
          }
        : {}),
    });
    const timer = onTimer(state);
    let settled = false;
    void timer.then(() => {
      settled = true;
    });
    try {
      const signal = await started.promise;
      await advance(unlimited ? 20 * 60_000 : 10 * 60_000 + 1);
      if (finite) {
        expect(signal?.aborted).toBe(false);
        expect(settled).toBe(false);
        await advance(5 * 60_000);
        await timer;
        expect(signal?.aborted).toBe(true);
        expect(settled).toBe(true);
        expect(runSessionEvent).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            job: expect.objectContaining({ agentId: "ops", sessionKey: "agent:ops:main" }),
          }),
        );
      } else if (unlimited) {
        expect(settled).toBe(false);
        release.resolve();
        await timer;
        expect(requireJob(state, job.id).state.lastStatus).toBe("ok");
        return;
      } else {
        await timer;
        expect(runSessionEvent).not.toHaveBeenCalled();
      }
      expect(requireJob(state, job.id).state.lastError).toContain(
        finite ? "job execution timed out" : "setup timed out before runner start",
      );
    } finally {
      if (unlimited) {
        release.resolve();
        await timer;
      }
    }
  },
);

it("gives setup progress the full configured timeout and cleans up an abort-ignoring runner (#93912, #29774)", async () => {
  const job = dueJob("isolated-pre-model-timeout");
  const execution = {
    jobId: job.id,
    agentId: "main",
    sessionId: "cron-run-session",
    sessionKey: `agent:main:cron:${job.id}:run:cron-run-session`,
  };
  const runner = pendingRunner(({ onExecutionStarted, onExecutionPhase }) => {
    onExecutionStarted?.({ ...execution, phase: "runner_entered" });
    for (const phase of [
      "workspace",
      "runtime_plugins",
      "before_agent_reply",
      "runtime_plugins",
      "model_resolution",
      "auth",
      "context_engine",
    ] as const) {
      onExecutionPhase?.({ ...execution, phase });
    }
  });
  const cleanupTimedOutAgentRun = vi.fn<NonNullable<CronServiceDeps["cleanupTimedOutAgentRun"]>>(
    async () => {},
  );
  const onIsolatedAgentSetupTimeout = vi.fn();
  const { state, advance } = await fixture(job, {
    cleanupTimedOutAgentRun,
    onIsolatedAgentSetupTimeout,
    runIsolatedAgentJob: runner.run,
  });
  const timer = onTimer(state);
  const signal = await runner.started.promise;
  for (const elapsed of [60_100, 539_900]) {
    await advance(elapsed);
    expect(signal?.aborted).toBe(false);
    expect(cleanupTimedOutAgentRun).not.toHaveBeenCalled();
  }
  await advance(600_000);
  await timer;
  expect(signal?.aborted).toBe(true);
  expect(signal?.reason).toMatchObject({
    name: "TimeoutError",
    message: expect.stringContaining("job execution timed out"),
  });
  expect(requireJob(state, job.id).state.lastStatus).toBe("error");
  expect(requireJob(state, job.id).state.lastError).toContain("job execution timed out");
  expect(requireJob(state, job.id).state.lastError).toContain("context-engine");
  expect(cleanupTimedOutAgentRun).toHaveBeenCalledExactlyOnceWith({
    job: expect.objectContaining({ id: job.id }),
    timeoutMs: 1_200_000,
    execution: { ...execution, phase: "context_engine" },
  });
  expect(onIsolatedAgentSetupTimeout).not.toHaveBeenCalled();
});

it("re-arms the pre-execution watchdog when a fallback runner returns to setup (#82811)", async () => {
  const job = dueJob("isolated-before-agent-reply-unhandled", {
    name: "before agent reply unhandled regression",
    delivery: { mode: "announce", channel: "telegram", to: "19098680", bestEffort: true },
    failureAlert: { after: 1, mode: "announce", channel: "telegram", to: "12345" },
  });
  const runner = pendingRunner(({ onExecutionStarted, onExecutionPhase }) => {
    onExecutionStarted?.({ jobId: job.id, phase: "runner_entered" });
    onExecutionPhase?.({ jobId: job.id, phase: "before_agent_reply" });
    onExecutionStarted?.({
      jobId: job.id,
      phase: "runner_entered",
      isFallback: true,
      provider: "fallback-provider",
      model: "fallback-model",
    });
    onExecutionPhase?.({ jobId: job.id, phase: "runtime_plugins" });
  });
  const cleanupTimedOutAgentRun = vi.fn(async () => {});
  const sendCronFailureAlert = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(
    async () => {},
  );
  const onIsolatedAgentSetupTimeout = vi.fn();
  const { state, advance } = await fixture(job, {
    cleanupTimedOutAgentRun,
    sendCronFailureAlert,
    onIsolatedAgentSetupTimeout,
    runIsolatedAgentJob: runner.run,
  });
  const timer = onTimer(state);
  const signal = await runner.started.promise;
  await advance(60_100);
  await timer;
  const diagnostic =
    "cron: agent run stalled before execution start (last phase: runtime-plugins) — check this automation's run history for a later attempt before retrying.";
  const result = requireJob(state, job.id);
  expect(signal?.aborted).toBe(true);
  expect(result.state.lastStatus).toBe("error");
  expect(result.state.lastError).toBe(diagnostic);
  expect(result.state.lastDiagnosticSummary).toBe(diagnostic);
  expect(result.state.lastDiagnostics).toEqual({
    summary: diagnostic,
    entries: [{ source: "cron-setup", severity: "error", message: diagnostic, ts: SCHEDULED_AT }],
  });
  expect(cleanupTimedOutAgentRun).toHaveBeenCalledOnce();
  expect(sendCronFailureAlert).toHaveBeenCalledOnce();
  expect(sendCronFailureAlert.mock.calls[0]?.[0].payload.text).toContain(
    "The run was interrupted before it finished.",
  );
  expect(onIsolatedAgentSetupTimeout).not.toHaveBeenCalled();
});
