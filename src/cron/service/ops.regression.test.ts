import { expect, it, vi } from "vitest";
import {
  createAbortAwareIsolatedRunner,
  createCronRegressionState,
  createDueIsolatedJob,
  createIsolatedRegressionJob,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import {
  captureGatewayDeviceRevocation,
  closeGatewayDeviceRevocation,
} from "../../gateway/device-revocation.js";
import { resolveCronMutationCommitGuard } from "../../gateway/server-methods/cron-caller-scope.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import {
  enqueueCommandInLane,
  getTotalQueueSize,
  setCommandLaneConcurrency,
} from "../../process/command-queue.js";
import {
  getActiveGatewayRootWorkCount,
  isGatewaySubordinateWorkAdmissionClosed,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { isCronJobActive } from "../active-jobs.js";
import { createCronMutationCompletion } from "../mutation-completion.js";
import {
  readCronRunHistoryPageForTests,
  readCronRunRecordsForTests,
} from "../run-history.test-support.js";
import { loadCronStore, saveCronStore } from "../store.js";
import { cronStoreKey } from "../store/key.js";
import type { CronEvent, CronJob } from "../types.js";
import { remove, update } from "./ops-mutations.js";
import { enqueueRun, run, runOnExit, waitForManualRun } from "./ops-run.js";
import type { CronServiceDeps } from "./state.js";
import { ensureLoaded } from "./store.js";
import { onTimer } from "./timer.test-support.js";

const FAST_TIMEOUT_SECONDS = 1;
const opsRegressionFixtures = setupCronRegressionFixtures({
  prefix: "cron-service-ops-regressions-",
});

async function prepareJob(
  job: CronJob,
  deps: Omit<Parameters<typeof createCronRegressionState>[0], "storePath">,
) {
  const { storePath } = opsRegressionFixtures.makeStorePath();
  await saveCronStore(storePath, { version: 1, jobs: [job] });
  return createCronRegressionState({ storePath, ...deps });
}

function dueJob(id: string, nowMs: number, nextRunAtMs = nowMs) {
  return createDueIsolatedJob({ id, nowMs, nextRunAtMs });
}

function recurringJob(id: string, scheduledAt: number, overrides: Partial<CronJob> = {}): CronJob {
  return {
    ...createIsolatedRegressionJob({
      id,
      name: id,
      scheduledAt,
      schedule: { kind: "every", everyMs: 60_000, anchorMs: scheduledAt },
      payload: { kind: "agentTurn", message: id },
      state: { nextRunAtMs: scheduledAt },
    }),
    ...overrides,
  };
}

function terminalEvents(jobId: string, status?: CronEvent["status"], clone = false) {
  const finished = createDeferred<CronEvent>();
  const events: CronEvent[] = [];
  return {
    finished: finished.promise,
    events,
    onEvent: (event: CronEvent) => {
      events.push(clone ? structuredClone(event) : event);
      if (
        event.jobId === jobId &&
        event.action === "finished" &&
        (!status || event.status === status)
      ) {
        finished.resolve(event);
      }
    },
  };
}

function waitForAbort(abortSignal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (abortSignal.aborted) {
      resolve();
    } else {
      abortSignal.addEventListener("abort", () => resolve(), { once: true });
    }
  });
}

function expectQueuedRunAck(result: unknown) {
  const ack = result as { ok?: unknown; enqueued?: unknown; runId?: unknown };
  expect(ack.ok).toBe(true);
  expect(ack.enqueued).toBe(true);
  expect(typeof ack.runId).toBe("string");
  return ack.runId as string;
}

function latestRunReceipt(storePath: string, jobId: string) {
  return openOpenClawStateDatabase()
    .db.prepare(
      "SELECT status, error_text AS error FROM cron_run_receipts WHERE store_key = ? AND job_id = ? ORDER BY started_at_ms DESC, receipt_id DESC LIMIT 1",
    )
    .get(cronStoreKey(storePath), jobId) as { status: string; error: string | null };
}

function expectSingleEvent(events: readonly unknown[], expected: object) {
  expect(events).toEqual([expect.objectContaining(expected)]);
}

it("transfers queued manual runs out of the released request root", async () => {
  vi.useRealTimers();
  resetGatewayWorkAdmission();

  const childLane = "cron-manual-admission-child";
  setCommandLaneConcurrency(childLane, 1);
  const now = Date.parse("2026-02-06T10:05:00.000Z");
  const job = dueJob("manual-admission-continuation", now);

  const enterRunner = createDeferred();
  const runnerStarted = createDeferred();
  const terminal = terminalEvents(job.id);
  const state = await prepareJob(job, {
    nowMs: () => now,
    runIsolatedAgentJob: vi.fn(async () => {
      runnerStarted.resolve();
      await enterRunner.promise;
      expect(isGatewaySubordinateWorkAdmissionClosed()).toBe(false);
      await enqueueCommandInLane(childLane, async () => undefined);
      return { status: "ok" as const };
    }),
    onEvent: terminal.onEvent,
  });
  const requestRoot = tryBeginGatewayRootWorkAdmission();
  expect(requestRoot?.ownsRoot).toBe(true);

  try {
    await requestRoot?.run(async () => {
      expectQueuedRunAck(await enqueueRun(state, job.id, "force"));
      await runnerStarted.promise;
      expect(getActiveGatewayRootWorkCount()).toBe(2);
    });
    requestRoot?.release();
    expect(getActiveGatewayRootWorkCount()).toBe(1);

    enterRunner.resolve();
    expect(await terminal.finished).toMatchObject({ status: "ok" });
    await Promise.all(state.queuedManualRuns.values());
    await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
  } finally {
    requestRoot?.release();
    enterRunner.resolve();
    await Promise.allSettled(state.queuedManualRuns.values());
    resetGatewayWorkAdmission();
  }
});

it("rejects queueing when detached admission is already closed", async () => {
  vi.useRealTimers();
  resetGatewayWorkAdmission();
  const now = Date.parse("2026-02-06T10:05:00.000Z");
  const job = dueJob("manual-admission-closed", now);

  const onEvent = vi.fn();
  const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const }));
  const state = await prepareJob(job, {
    nowMs: () => now,
    runIsolatedAgentJob,
    onEvent,
  });
  const context = {} as GatewayRequestContext;
  const caller = captureGatewayDeviceRevocation(
    context,
    { deviceId: "closed-admission-device", role: "operator" },
    () => true,
  );
  const commitGuard = resolveCronMutationCommitGuard({
    req: { type: "req", id: "closed-admission", method: "cron.run" },
    client: null,
    context,
    hasCurrentClientAuthority: caller.isCurrent,
  });
  const completion = createCronMutationCompletion("cron.run");
  if (!completion) {
    throw new Error("Expected Cron completion owner");
  }

  try {
    markGatewayRestartDraining();
    await expect(
      completion.run(() => enqueueRun(state, job.id, "force", { commitGuard })),
    ).rejects.toThrow("Gateway is restarting. Please try again shortly.");
    expect(completion.isCommitted()).toBe(false);
    expect(getTotalQueueSize()).toBe(0);
    expect(getActiveGatewayRootWorkCount()).toBe(0);
    expect(onEvent).not.toHaveBeenCalled();
    expect(runIsolatedAgentJob).not.toHaveBeenCalled();
    caller.release();
    expect(caller.isCurrent()).toBe(false);
  } finally {
    caller.release();
    closeGatewayDeviceRevocation(context);
    resetGatewayWorkAdmission();
  }
});

it("keeps an acknowledged manual run ahead of a later timer tick", async ({ signal }) => {
  vi.useRealTimers();

  const dueAt = Date.now() - 1;
  const job = recurringJob("timer-overlap", dueAt, {
    schedule: { kind: "at", at: new Date(dueAt).toISOString() },
  });
  const result = createDeferred<{ status: "ok"; summary: string }>();
  const started = createDeferred();
  const terminal = terminalEvents(job.id, "ok");
  const runIsolatedAgentJob = vi.fn(async () => {
    started.resolve();
    return await result.promise;
  });

  const state = await prepareJob(job, {
    runIsolatedAgentJob,
    onEvent: terminal.onEvent,
  });

  try {
    const runId = expectQueuedRunAck(await enqueueRun(state, job.id, "force"));
    await withinTest(started.promise, signal);

    await onTimer(state);
    expect(runIsolatedAgentJob).toHaveBeenCalledTimes(1);

    result.resolve({ status: "ok", summary: "done" });
    await withinTest(terminal.finished, signal);
    await expect(waitForManualRun(state, runId, 5_000, signal)).resolves.toBe(true);
    const finished = terminal.events.filter((event) => event.action === "finished");
    expectSingleEvent(finished, { jobId: job.id, action: "finished", status: "ok", runId });
  } finally {
    result.resolve({ status: "ok", summary: "done" });
    await Promise.allSettled(state.queuedManualRuns.values());
  }
});

it("cancels the retry when Run Now succeeds after a skipped attempt", async () => {
  const anchorMs = Date.parse("2026-03-02T09:00:00Z");
  const retry = anchorMs + 2 * 60 * 60_000;
  const everyMs = 24 * 60 * 60_000;
  let now = anchorMs;
  const job = recurringJob("retry-after-skip", anchorMs, {
    schedule: { kind: "every", everyMs, anchorMs },
    delivery: { mode: "none" },
  });
  const state = await prepareJob(job, {
    nowMs: () => now,
    runIsolatedAgentJob: vi
      .fn()
      .mockResolvedValueOnce({
        status: "error",
        error: "429 rate limited",
        provider: "openai",
        rateLimitResetAt: retry,
      })
      .mockResolvedValueOnce({ status: "skipped", error: "Local model offline" })
      .mockResolvedValueOnce({ status: "ok" }),
  });
  const saved = async () => (await loadCronStore(state.deps.storePath)).jobs[0]?.state;
  await onTimer(state);
  now = retry - 10_000;
  await run(state, job.id, "force");
  expect(await saved()).toMatchObject({ lastRunStatus: "skipped", nextRunAtMs: retry });
  now += 5_000;
  await run(state, job.id, "force");
  expect((await saved())?.nextRunAtMs).toBe(anchorMs + everyMs);
});

it.each([
  { name: "delivered", delivered: true, nextRun: "2026-03-03T09:00:00Z" },
  { name: "delivery failed", delivered: false, nextRun: "2026-03-02T11:00:00Z" },
  {
    name: "edited back",
    delivered: true,
    editName: true,
    nextRun: "2026-03-02T11:00:00Z",
  },
  {
    name: "late crossing",
    delivered: true,
    minutely: true,
    manualStart: "2026-03-02T09:00:50Z",
    nextRun: "2026-03-02T09:01:15Z",
  },
  {
    name: "late start after",
    delivered: true,
    minutely: true,
    manualStart: "2026-03-02T09:01:01Z",
    nextRun: "2026-03-02T09:01:15Z",
  },
])(
  "settles the pending triggered cron slot after Run Now ($name)",
  async ({ delivered, nextRun, editName, minutely, manualStart }) => {
    let now = Date.parse("2026-03-02T09:00:00Z");
    const retry = Date.parse(minutely ? "2026-03-02T09:01:15Z" : "2026-03-02T11:00:00Z");
    const job = recurringJob("direct-cron-recovery", now, {
      schedule: {
        kind: "cron",
        expr: minutely ? "* * * * *" : "0 9 * * *",
        tz: "UTC",
        staggerMs: 0,
      },
      trigger: { script: "return { fire: true }" },
      delivery: { mode: "announce", channel: "telegram", to: "123" },
    });
    const runner = vi
      .fn()
      .mockImplementationOnce(async () => {
        if (minutely) {
          now = Date.parse("2026-03-02T09:00:45Z");
        }
        return {
          status: "error",
          error: "429 rate limited",
          provider: "openai",
          rateLimitResetAt: retry,
        };
      })
      .mockImplementation(async () => {
        if (minutely) {
          now = Date.parse("2026-03-02T09:01:05Z");
        }
        return { status: "ok", delivered, deliveryAttempted: true };
      });
    const state = await prepareJob(job, {
      nowMs: () => now,
      evaluateCronTrigger: vi.fn().mockResolvedValue({ kind: "evaluated", fire: true }),
      runIsolatedAgentJob: runner,
    });
    const saved = async () => (await loadCronStore(state.deps.storePath)).jobs[0]?.state;
    await onTimer(state);
    state.deps.cronEnabled = false;
    expect(await saved()).toMatchObject({ lastRunStatus: "error", nextRunAtMs: retry });

    if (editName) {
      now = Date.parse("2026-03-02T09:10:00Z");
      await update(state, job.id, { name: "edited" });
      now = Date.parse("2026-03-02T09:20:00Z");
      const restored = await update(state, job.id, { name: job.name });
      expect(restored).toMatchObject({ name: job.name, updatedAtMs: now });
      expect(await saved()).toMatchObject({ lastRunStatus: "error", nextRunAtMs: retry });
    }

    now = Date.parse(manualStart ?? "2026-03-02T09:30:00Z");
    await expect(run(state, job.id, "force")).resolves.toEqual({ ok: true, ran: true });
    const recovered = await saved();
    expect(recovered).toMatchObject({
      lastRunStatus: "ok",
      lastDeliveryStatus: delivered ? "delivered" : "not-delivered",
    });
    expect(recovered?.nextRunAtMs).toBe(Date.parse(nextRun));
    expect(runner).toHaveBeenCalledTimes(2);

    if (delivered && !minutely && !editName) {
      state.deps.cronEnabled = true;
      now = retry;
      await onTimer(state);
      expect(runner).toHaveBeenCalledTimes(2);
      now = Date.parse("2026-03-03T09:00:00Z");
      await onTimer(state);
      expect(runner).toHaveBeenCalledTimes(3);
    }
  },
);

it.each(["direct", "quiet", "undelivered", "edited"] as const)(
  "settles only the owned interval retry after Run Now (%s)",
  async (scenario) => {
    const start = Date.parse("2026-03-02T09:00:00Z");
    let now = start;
    const job = recurringJob("interval-retry", start, {
      delivery:
        scenario === "undelivered"
          ? { mode: "announce", channel: "telegram", to: "123" }
          : { mode: "none" },
      trigger: { script: "return { fire: true }" },
    });
    const runner = vi
      .fn<NonNullable<CronServiceDeps["runIsolatedAgentJob"]>>()
      .mockImplementationOnce(async ({ waitForReplacement }) => {
        await waitForReplacement?.(Promise.reject(new Error("publication rejected")));
        return { status: "ok" };
      });
    if (scenario === "undelivered") {
      runner.mockResolvedValueOnce({ status: "ok", delivered: false, deliveryAttempted: true });
    }
    if (scenario === "edited") {
      runner.mockResolvedValueOnce({
        status: "error",
        executionStarted: false,
        error: "safe failure",
      });
    }
    runner.mockResolvedValue({ status: "ok", delivered: true });
    const state = await prepareJob(job, {
      nowMs: () => now,
      evaluateCronTrigger: async () => ({
        kind: "evaluated",
        fire: scenario !== "quiet" || now !== start + 2000,
      }),
      runIsolatedAgentJob: runner,
    });
    const next = async () => (await loadCronStore(state.deps.storePath)).jobs[0]?.state.nextRunAtMs;
    await onTimer(state);
    expect(await next()).toBe(start + 30000);
    if (scenario === "edited") {
      now += 1000;
      await update(state, job.id, { state: { nextRunAtMs: start + 40000 } });
    }
    if (scenario !== "direct") {
      now = start + 2000;
      await run(state, job.id, "force");
      expect(await next()).toBe(start + (scenario === "edited" ? 40000 : 30000));
    }
    now = start + 5000;
    await run(state, job.id, "force");
    now = start + 30000;
    await onTimer(state);
    expect(runner).toHaveBeenCalledTimes(scenario === "direct" || scenario === "quiet" ? 2 : 3);
    expect(await next()).toBe(start + (scenario === "edited" ? 40000 : 60000));
  },
);

it("retires a busy retry after a successful Run Now", async () => {
  const start = Date.parse("2026-03-02T09:00:00Z");
  let now = start;
  const job = recurringJob("busy-retry", start, { delivery: { mode: "none" } });
  const runner = vi
    .fn<NonNullable<CronServiceDeps["runIsolatedAgentJob"]>>()
    .mockResolvedValueOnce({
      status: "error",
      executionStarted: false,
      error: "preflight failed",
      errorClassification: { kind: "transient-preflight" },
    })
    .mockResolvedValueOnce({ status: "skipped", admissionDeferred: true, executionStarted: false })
    .mockResolvedValue({ status: "ok" });
  const state = await prepareJob(job, { nowMs: () => now, runIsolatedAgentJob: runner });
  await onTimer(state);
  now += 30000;
  await onTimer(state);
  expect(
    (await loadCronStore(state.deps.storePath)).jobs[0]?.state.admissionDeferred,
  ).toBeDefined();
  now += 1000;
  await run(state, job.id, "force");
  now += 1000;
  await onTimer(state);
  expect(runner).toHaveBeenCalledTimes(3);
  expect((await loadCronStore(state.deps.storePath)).jobs[0]?.state.nextRunAtMs).toBe(
    start + 60000,
  );
});

it("preserves an unmarked early time from an older scheduler", async () => {
  const start = Date.parse("2026-03-02T09:00:00Z");
  const job = recurringJob("unmarked", start, {
    delivery: { mode: "none" },
    state: {
      nextRunAtMs: start + 30000,
      lastRunAtMs: start,
      lastRunStatus: "error",
      consecutiveErrors: 1,
    },
  });
  const state = await prepareJob(job, {
    nowMs: () => start + 5000,
    runIsolatedAgentJob: async () => ({ status: "ok" }),
  });
  await run(state, job.id, "force");
  expect((await loadCronStore(state.deps.storePath)).jobs[0]?.state.nextRunAtMs).toBe(
    start + 30000,
  );
});

it("manual due runs honor retry backoff while force can run the preserved occurrence", async () => {
  const nowMs = Date.parse("2026-09-30T09:00:00.000Z");
  const dueAt = nowMs - 2_000;
  const job = dueJob("manual-backoff", nowMs, dueAt);
  job.schedule = { kind: "every", everyMs: 60_000, anchorMs: dueAt };
  job.state = {
    nextRunAtMs: dueAt,
    forcePreservedNextRunAtMs: dueAt,
    lastRunAtMs: nowMs - 3_000,
    lastDurationMs: 2_500,
    lastRunStatus: "error",
    consecutiveErrors: 1,
  };
  const runIsolatedAgentJob = vi.fn().mockResolvedValue({ status: "ok", summary: "done" });
  const state = await prepareJob(job, {
    cronEnabled: false,
    nowMs: () => nowMs,
    runIsolatedAgentJob,
  });

  await expect(run(state, job.id, "due")).resolves.toEqual({
    ok: true,
    ran: false,
    reason: "not-due",
  });
  expect(runIsolatedAgentJob).not.toHaveBeenCalled();
  await expect(run(state, job.id, "force")).resolves.toEqual({ ok: true, ran: true });
  expect(runIsolatedAgentJob).toHaveBeenCalledOnce();
  expect((await loadCronStore(state.deps.storePath)).jobs[0]?.state.nextRunAtMs).toBe(dueAt);
});

it("force-runs a due paced job without consuming its pending slot", async () => {
  const nowMs = Date.parse("2026-07-19T09:00:00.000Z");
  const dueSlot = nowMs - 1_000;
  const job = recurringJob("manual-paced-due-slot", nowMs, {
    schedule: { kind: "every", everyMs: 60_000, anchorMs: nowMs - 60_000 },
    state: { nextRunAtMs: dueSlot, pacedNextRunAtMs: dueSlot, startupCatchupAtMs: dueSlot },
  });
  job.pacing = { min: "15m", max: "4h" };
  const state = await prepareJob(job, {
    cronEnabled: false,
    nowMs: () => nowMs,
    runIsolatedAgentJob: vi.fn().mockResolvedValue({ status: "ok", summary: "ok" }),
  });

  await expect(run(state, job.id, "force")).resolves.toEqual({ ok: true, ran: true });

  const stored = state.store?.jobs.find((entry) => entry.id === job.id);
  const preserved = {
    nextRunAtMs: dueSlot,
    pacedNextRunAtMs: dueSlot,
    forcePreservedNextRunAtMs: dueSlot,
    startupCatchupAtMs: dueSlot,
  };
  expect(stored?.state).toMatchObject(preserved);

  const restarted = createCronRegressionState({
    cronEnabled: false,
    storePath: state.deps.storePath,
    nowMs: () => nowMs + 5_000,
    runIsolatedAgentJob: vi.fn().mockResolvedValue({ status: "ok", summary: "ok" }),
  });
  await ensureLoaded(restarted);

  const reloaded = restarted.store?.jobs.find((entry) => entry.id === job.id);
  expect(reloaded?.state).toMatchObject(preserved);
});

it("applies timeoutSeconds to manual cron.run isolated executions", async () => {
  vi.useFakeTimers();
  try {
    const scheduledAt = Date.parse("2026-02-15T13:00:00.000Z");
    const job = recurringJob("manual-timeout", scheduledAt, {
      payload: { kind: "agentTurn", message: "work", timeoutSeconds: FAST_TIMEOUT_SECONDS },
    });
    const abortAwareRunner = createAbortAwareIsolatedRunner();
    const state = await prepareJob(job, {
      cronEnabled: false,
      runIsolatedAgentJob: abortAwareRunner.runIsolatedAgentJob,
    });

    const resultPromise = run(state, job.id, "force");
    await abortAwareRunner.waitForStart();
    await vi.advanceTimersByTimeAsync(Math.ceil(FAST_TIMEOUT_SECONDS * 1_000) + 10);
    const result = await resultPromise;
    expect(result).toEqual({ ok: true, ran: true });
    expect(abortAwareRunner.getObservedAbortSignal()?.aborted).toBe(true);

    await vi.waitFor(() =>
      expect(state.store?.jobs.find((entry) => entry.id === job.id)?.state.lastStatus).toBe(
        "error",
      ),
    );
    const updated = state.store?.jobs.find((entry) => entry.id === job.id);
    expect(updated?.state.lastStatus).toBe("error");
    expect(updated?.state.lastError).toContain("timed out");
    expect(updated?.state.runningAtMs).toBeUndefined();
    expect(readCronRunRecordsForTests().find((entry) => entry.jobId === job.id)).toMatchObject({
      status: "timed_out",
      detail: { kind: "cron-run", status: "error" },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("publishes a queued quiet run's next schedule in its one terminal event", async () => {
  vi.useRealTimers();

  const dueAt = Date.parse("2026-02-06T10:05:02.000Z");
  const job = recurringJob("queued-quiet-trigger", dueAt, {
    schedule: { kind: "every", everyMs: 60_000, anchorMs: dueAt - 60_000 },
    trigger: { script: "return false" },
  });
  const terminal = terminalEvents(job.id, undefined, true);
  let finishedContext: Parameters<NonNullable<CronServiceDeps["onEvent"]>>[1];
  const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const }));
  const state = await prepareJob(job, {
    cronConfig: { triggers: { enabled: true } },
    nowMs: () => dueAt,
    evaluateCronTrigger: vi.fn(async () => ({
      kind: "evaluated" as const,
      fire: false,
    })),
    runIsolatedAgentJob,
    onEvent: (event, context) => {
      if (event.action === "finished") {
        finishedContext = context;
      }
      terminal.onEvent(event);
    },
  });

  try {
    const runId = expectQueuedRunAck(await enqueueRun(state, job.id, "due"));
    await terminal.finished;
    await expect(waitForManualRun(state, runId, 5_000)).resolves.toBe(true);

    expect(runIsolatedAgentJob).not.toHaveBeenCalled();
    expect(terminal.events.map((event) => event.action)).toEqual(["started", "finished"]);
    const finished = terminal.events.filter((event) => event.action === "finished");
    expect(finished[0]?.triggerFired).toBe(false);
    expectSingleEvent(finished, {
      jobId: job.id,
      runId,
      status: "skipped",
      error: "queued manual run skipped: trigger condition not met",
      nextRunAtMs: dueAt + 60_000,
    });
    expect(finishedContext).toMatchObject({ quietTrigger: true });
  } finally {
    await Promise.allSettled(state.queuedManualRuns.values());
  }
});

it.each(["removed", "disabled"] as const)(
  "aborts and records a queued isolated job when it is %s",
  async (mutation) => {
    vi.useRealTimers();

    const dueAt = Date.parse("2026-02-06T10:05:04.000Z");
    const job = dueJob(`queued-${mutation}-manual`, dueAt);
    const reason = `Cron job ${mutation} by operator.`;

    const started = createDeferred<AbortSignal>();
    const releaseProvider = createDeferred();
    const providerExited = createDeferred();
    const events: CronEvent[] = [];
    const state = await prepareJob(job, {
      nowMs: () => dueAt,
      runIsolatedAgentJob: vi.fn(async ({ abortSignal, onExecutionStarted }) => {
        if (!abortSignal) {
          throw new Error("expected isolated cron abort signal");
        }
        onExecutionStarted?.();
        started.resolve(abortSignal);
        await Promise.race([releaseProvider.promise, waitForAbort(abortSignal)]);
        await releaseProvider.promise;
        providerExited.resolve();
        return { status: "ok" as const, summary: "late provider result" };
      }),
      onEvent: (evt) => events.push(evt),
    });

    const runId = expectQueuedRunAck(await enqueueRun(state, job.id, "force"));
    const abortSignal = await started.promise;

    try {
      if (mutation === "removed") {
        await expect(remove(state, job.id)).resolves.toEqual({
          ok: true,
          removed: true,
          activeRunCancellationRequested: true,
        });
      } else {
        await update(state, job.id, { enabled: false });
      }

      expect(abortSignal.aborted).toBe(true);
      expect(abortSignal.reason).toBe(reason);
      await expect(waitForManualRun(state, runId, 50)).resolves.toBe(false);
      expect(events.some((evt) => evt.action === "finished" && evt.runId === runId)).toBe(false);
      releaseProvider.resolve();
      await providerExited.promise;
      await expect(waitForManualRun(state, runId, 5_000)).resolves.toBe(true);

      const completedEvents = events.filter(
        (evt) => evt.action === "finished" && evt.runId === runId,
      );
      const expected = { jobId: job.id, status: "error" as const, error: reason };
      expectSingleEvent(completedEvents, expected);
      expectSingleEvent(
        readCronRunHistoryPageForTests({
          storeKey: cronStoreKey(state.deps.storePath),
          jobId: job.id,
          runId,
        }).entries,
        expected,
      );
      await vi.waitFor(() => {
        expect(latestRunReceipt(state.deps.storePath, job.id)).toEqual({
          status: "error",
          error: reason,
        });
      });
      const storedJob = state.store?.jobs.find((entry) => entry.id === job.id);
      if (mutation === "removed") {
        expect(storedJob).toBeUndefined();
      } else {
        expect(storedJob).toMatchObject({
          enabled: false,
          state: {
            lastStatus: "error",
            lastError: reason,
            runningAtMs: undefined,
          },
        });
      }
    } finally {
      releaseProvider.resolve();
      await Promise.allSettled(state.queuedManualRuns.values());
    }
  },
);

it("#102238 waits for a disabled run to abort before a re-enabled timer tick", async () => {
  let now = Date.parse("2026-07-09T12:00:00.000Z");
  const scheduledAt = now + 60_000;
  const job = dueJob("disable-enable-timer", now, scheduledAt);

  const firstRunStarted = createDeferred<AbortSignal>();
  let dispatchCount = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  const state = await prepareJob(job, {
    nowMs: () => now,
    runIsolatedAgentJob: vi.fn(async ({ abortSignal }) => {
      dispatchCount += 1;
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      if (dispatchCount === 1) {
        if (!abortSignal) {
          throw new Error("expected isolated cron abort signal");
        }
        firstRunStarted.resolve(abortSignal);
        await waitForAbort(abortSignal);
      }
      inFlight -= 1;
      return { status: "ok" as const, summary: "done" };
    }),
  });

  const firstRun = run(state, job.id, "force");
  const firstAbortSignal = await firstRunStarted.promise;
  expect(isCronJobActive(job.id)).toBe(true);

  now = scheduledAt;
  await update(state, job.id, { enabled: false });
  expect(firstAbortSignal.aborted).toBe(true);
  await firstRun;
  await update(state, job.id, { enabled: true });

  await onTimer(state);

  expect(dispatchCount).toBe(2);
  expect(peakInFlight).toBe(1);
});

it("keeps a manually run on-exit job armed until its watcher completes", async () => {
  const nowMs = Date.now();
  const schedule = { kind: "on-exit", command: 'sh -c "exit 0"' } as const;
  const job = recurringJob("onexit-delete-ok", nowMs, { schedule, state: {} });
  job.deleteAfterRun = true;
  const events: CronEvent[] = [];
  const state = await prepareJob(job, {
    cronEnabled: false,
    runIsolatedAgentJob: vi
      .fn()
      .mockResolvedValue({ status: "ok", summary: "ok", delivered: true }),
    onEvent: (event) => events.push(event),
  });
  await expect(run(state, job.id, "force")).resolves.toEqual({ ok: true, ran: true });
  expect(state.store?.jobs.find((entry) => entry.id === job.id)).toMatchObject({
    enabled: true,
    state: { lastRunStatus: "ok" },
  });
  expect(
    (await loadCronStore(state.deps.storePath)).jobs.find((entry) => entry.id === job.id),
  ).toMatchObject({ enabled: true });

  await expect(
    runOnExit(state, job.id, {
      schedule,
      signal: new AbortController().signal,
      commitGuard: () => {},
      onReserved: () => {},
    }),
  ).resolves.toEqual({ ok: true, ran: true });

  const memoryJob = state.store?.jobs.find((entry) => entry.id === job.id);
  const durableJob = (await loadCronStore(state.deps.storePath)).jobs.find(
    (entry) => entry.id === job.id,
  );
  expect(memoryJob).toBeUndefined();
  expect(durableJob).toBeUndefined();
  expect(events.map((event) => event.action)).toEqual([
    "started",
    "finished",
    "started",
    "finished",
    "removed",
  ]);
});
