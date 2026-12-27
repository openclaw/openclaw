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
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { isCronJobActive } from "../active-jobs.js";
import { createCronMutationCompletion } from "../mutation-completion.js";
import {
  readCronRunHistoryPageForTests,
  readCronRunRecordsForTests,
} from "../run-history.test-support.js";
import { loadCronStore, saveCronStore } from "../store.js";
import { cronStoreKey } from "../store/key.js";
import { maintainCronRunHistory } from "../store/run-history.js";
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

async function pruneHistoryRetainingAutomaticError(
  storePath: string,
  jobId: string,
  nowMs: number,
  startedAtMs: number,
) {
  vi.setSystemTime(nowMs);
  const context = captureOpenClawStateWorkerContext();
  await maintainCronRunHistory(context, context.admission.assertCurrent);
  expect(readCronRunRecordsForTests(jobId)).toEqual([]);
  expect(
    openOpenClawStateDatabase()
      .db.prepare(
        "SELECT status, started_at_ms AS startedAtMs FROM cron_run_receipts WHERE store_key = ? AND job_id = ? AND request_run_id IS NULL",
      )
      .all(cronStoreKey(storePath), jobId),
  ).toEqual([{ status: "error", startedAtMs }]);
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

it.each(["interval", "condition", "quiet-interval", "quiet-condition"])(
  "cancels the %s retry after Run Now recovers",
  async (kind) => {
    const anchorMs = Date.parse("2026-03-02T09:00:00Z");
    const retry = anchorMs + 2 * 60 * 60_000;
    const everyMs = 24 * 60 * 60_000;
    let now = anchorMs;
    const quiet = kind.startsWith("quiet-");
    const job = recurringJob("retry-after-skip", anchorMs, {
      schedule: kind.endsWith("interval")
        ? { kind: "every", everyMs, anchorMs }
        : { kind: "cron", expr: "0 9 * * *", tz: "UTC", staggerMs: 0 },
      trigger: kind !== "interval" ? { script: "return { fire: true }" } : undefined,
      delivery: { mode: "none" },
    });
    const state = await prepareJob(job, {
      nowMs: () => now,
      evaluateCronTrigger: async () => ({
        kind: "evaluated",
        fire: !quiet || now !== retry - 10_000,
      }),
      runIsolatedAgentJob: vi
        .fn()
        .mockResolvedValueOnce({
          status: "error",
          error: "429 rate limited",
          provider: "openai",
          rateLimitResetAt: retry,
        })
        .mockResolvedValueOnce(
          quiet ? { status: "ok" } : { status: "skipped", error: "Local model offline" },
        )
        .mockResolvedValue({ status: "ok" }),
    });
    const saved = async () => (await loadCronStore(state.deps.storePath)).jobs[0]?.state;
    await onTimer(state);
    now = retry - 10_000;
    await run(state, job.id, "force");
    expect(await saved()).toMatchObject({
      lastRunStatus: quiet ? "error" : "skipped",
      nextRunAtMs: retry,
    });
    now += 5_000;
    await run(state, job.id, "force");
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + everyMs);
    now = retry;
    await onTimer(state);
    expect(state.deps.runIsolatedAgentJob).toHaveBeenCalledTimes(quiet ? 2 : 3);
  },
);

it.each([
  { label: "", triggered: true, expiredHistory: false },
  { label: " (trigger: false, expired early history)", triggered: false, expiredHistory: true },
  { label: " (trigger: true, expired early history)", triggered: true, expiredHistory: true },
])(
  "restores a parked interval after required manual delivery recovers$label",
  async ({ triggered, expiredHistory }) => {
    const anchorMs = Date.parse("2026-03-02T09:00:00Z");
    const everyMs = expiredHistory ? 14 * 24 * 60 * 60_000 : 24 * 60 * 60_000;
    const retry = anchorMs + (expiredHistory ? 10 * 24 * 60 * 60_000 : 3 * everyMs);
    let now = anchorMs;
    const job = recurringJob(
      expiredHistory ? `delivery-recovery-expired-${triggered}` : "delivery-recovery",
      anchorMs,
      {
        schedule: { kind: "every", everyMs, anchorMs },
        trigger: triggered ? { script: "return { fire: true }" } : undefined,
        delivery: { mode: "announce", channel: "telegram", to: "synthetic-recipient" },
      },
    );
    const state = await prepareJob(job, {
      nowMs: () => now,
      evaluateCronTrigger: async () => ({ kind: "evaluated", fire: true }),
      runIsolatedAgentJob: vi
        .fn()
        .mockResolvedValueOnce({
          status: "error",
          error: "429 rate limited",
          provider: "openai",
          rateLimitResetAt: retry,
        })
        .mockResolvedValueOnce({
          status: "ok",
          delivered: false,
          deliveryAttempted: true,
          deliveryError: "HTTP 500",
        })
        .mockResolvedValue({ status: "ok", delivered: true }),
    });
    const saved = async () => (await loadCronStore(state.deps.storePath)).jobs[0]?.state;
    await onTimer(state);
    if (expiredHistory) {
      state.deps.cronEnabled = false;
    }
    now += 30 * 60_000;
    await run(state, job.id, "force");
    expect(await saved()).toMatchObject({
      lastDeliveryStatus: "not-delivered",
      nextRunAtMs: retry,
    });
    if (expiredHistory) {
      expect(
        readCronRunRecordsForTests(job.id).map(({ status, startedAt }) => ({ status, startedAt })),
      ).toEqual([
        { status: "failed", startedAt: anchorMs },
        { status: "failed", startedAt: anchorMs + 30 * 60_000 },
      ]);
      now = anchorMs + 8 * 24 * 60 * 60_000;
      await pruneHistoryRetainingAutomaticError(state.deps.storePath, job.id, now, anchorMs);
      now += 5 * 60_000;
    } else {
      now += 30 * 60_000;
    }
    await run(state, job.id, "force");
    if (expiredHistory) {
      const recovered = await saved();
      expect(recovered?.lastDeliveryStatus).toBe("delivered");
      expect(recovered?.nextRunAtMs).toBe(anchorMs + everyMs);
    } else {
      expect(await saved()).toMatchObject({
        lastDeliveryStatus: "delivered",
        nextRunAtMs: anchorMs + everyMs,
      });
    }
  },
);

it("restores backoff after a due run and a failed forced attempt", async () => {
  const anchorMs = Date.parse("2026-03-02T00:00:00Z");
  const everyMs = 60 * 60_000;
  const retry = anchorMs + 3 * everyMs;
  let now = anchorMs;
  const job = recurringJob("due-recovery", anchorMs, {
    schedule: { kind: "every", everyMs, anchorMs },
    delivery: { mode: "none" },
  });
  const failure = {
    status: "error",
    error: "429 rate limited",
    provider: "openai",
    rateLimitResetAt: retry,
  };
  const state = await prepareJob(job, {
    cronEnabled: false,
    nowMs: () => now,
    runIsolatedAgentJob: vi
      .fn()
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce(failure)
      .mockResolvedValue({ status: "ok" }),
  });
  const saved = async () => (await loadCronStore(state.deps.storePath)).jobs[0]?.state;
  await run(state, job.id, "due");
  expect((await saved())?.nextRunAtMs).toBe(retry);
  now += 10 * 60_000;
  await run(state, job.id, "force");
  expect((await saved())?.nextRunAtMs).toBe(retry);
  now += 10 * 60_000;
  await run(state, job.id, "force");
  expect((await saved())?.nextRunAtMs).toBe(anchorMs + everyMs);
});

it.each([false, true])(
  "recovers settled scheduled backoff after manual errors (trigger: %s)",
  async (triggered) => {
    const anchorMs = Date.parse("2026-03-02T00:00:00Z");
    const everyMs = 60 * 60_000;
    let now = anchorMs;
    let attempts = 0;
    const job = recurringJob("settled-backoff", anchorMs, {
      schedule: { kind: "every", everyMs, anchorMs },
      trigger: triggered ? { script: "return { fire: true }" } : undefined,
      delivery: { mode: "none" },
    });
    const state = await prepareJob(job, {
      nowMs: () => now,
      evaluateCronTrigger: async () => ({ kind: "evaluated", fire: true }),
      runIsolatedAgentJob: vi.fn(async () => {
        attempts += 1;
        if (attempts === 5) {
          now += 10 * 60_000;
        }
        return attempts <= 6
          ? { status: "error" as const, error: "temporary timeout" }
          : { status: "ok" as const };
      }),
    });
    const saved = async () => (await loadCronStore(state.deps.storePath)).jobs[0]?.state;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      now = (await saved())!.nextRunAtMs!;
      await onTimer(state);
    }
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + 130 * 60_000);
    now = anchorMs + 80 * 60_000;
    await run(state, job.id, "force");
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + 130 * 60_000);
    now = anchorMs + 85 * 60_000;
    await run(state, job.id, "force");
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + 120 * 60_000);
  },
);

it.each([
  { label: "trigger: false", triggered: false, everyMs: 60 * 60_000, expiredHistory: false },
  { label: "trigger: true", triggered: true, everyMs: 60 * 60_000, expiredHistory: false },
  {
    label: "trigger: true, expired history",
    triggered: true,
    everyMs: 14 * 24 * 60 * 60_000,
    expiredHistory: true,
  },
])(
  "does not revive an old error after successful due runs ($label)",
  async ({ triggered, everyMs, expiredHistory }) => {
    const anchorMs = Date.parse("2026-03-02T00:00:00Z");
    let now = anchorMs;
    const job = recurringJob(
      expiredHistory ? "completed-retry-expired" : "completed-retry",
      anchorMs,
      {
        schedule: { kind: "every", everyMs, anchorMs },
        trigger: triggered ? { script: "return { fire: true }" } : undefined,
        delivery: { mode: "none" },
      },
    );
    const runIsolatedAgentJob = vi
      .fn()
      .mockResolvedValueOnce({
        status: "error",
        error: "429 rate limited",
        provider: "openai",
        rateLimitResetAt: anchorMs + 30 * 60_000,
      })
      .mockResolvedValue({ status: "ok" });
    const state = await prepareJob(job, {
      nowMs: () => now,
      evaluateCronTrigger: async () => ({ kind: "evaluated", fire: true }),
      runIsolatedAgentJob,
    });
    const saved = async () => (await loadCronStore(state.deps.storePath)).jobs[0]?.state;
    await onTimer(state);
    state.deps.cronEnabled = false;
    now = anchorMs + 30 * 60_000;
    await run(state, job.id, "due");
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + everyMs);
    now = anchorMs + 65 * 60_000;
    if (expiredHistory) {
      now = anchorMs + everyMs + 5 * 60_000;
    }
    await run(state, job.id, "due");
    if (expiredHistory) {
      const healthyDeadline = anchorMs + 2 * everyMs + 5 * 60_000;
      expect((await saved())?.nextRunAtMs).toBe(healthyDeadline);
      expect(
        readCronRunRecordsForTests(job.id).map(({ status, startedAt }) => ({ status, startedAt })),
      ).toEqual([
        { status: "failed", startedAt: anchorMs },
        { status: "succeeded", startedAt: anchorMs + 30 * 60_000 },
        { status: "succeeded", startedAt: anchorMs + everyMs + 5 * 60_000 },
      ]);
      now = anchorMs + 22 * 24 * 60 * 60_000;
      await pruneHistoryRetainingAutomaticError(state.deps.storePath, job.id, now, anchorMs);
      runIsolatedAgentJob.mockResolvedValueOnce({ status: "error", error: "temporary timeout" });
      await run(state, job.id, "force");
      expect((await saved())?.nextRunAtMs).toBe(healthyDeadline);
      now += 5 * 60_000;
      await run(state, job.id, "force");
      expect((await saved())?.nextRunAtMs).toBe(healthyDeadline);
      return;
    }
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + 125 * 60_000);
    now = anchorMs + 70 * 60_000;
    await run(state, job.id, "force");
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + 125 * 60_000);
    if (triggered) {
      runIsolatedAgentJob.mockResolvedValueOnce({ status: "error", error: "temporary timeout" });
      now = anchorMs + 72 * 60_000;
      await run(state, job.id, "force");
      now = anchorMs + 75 * 60_000;
      await run(state, job.id, "force");
      expect((await saved())?.nextRunAtMs).toBe(anchorMs + 125 * 60_000);
    }
  },
);

it.each([false, true])(
  "keeps a late interval slot across manual failures (trigger: %s)",
  async (triggered) => {
    const anchorMs = Date.parse("2026-03-02T00:00:00Z");
    const everyMs = 60 * 60_000;
    let now = anchorMs + 50 * 60_000;
    const job = recurringJob("preserved-interval", now, {
      schedule: { kind: "every", everyMs, anchorMs },
      trigger: triggered ? { script: "return { fire: true }" } : undefined,
      delivery: { mode: "none" },
    });
    const state = await prepareJob(job, {
      nowMs: () => now,
      evaluateCronTrigger: async () => ({ kind: "evaluated", fire: true }),
      runIsolatedAgentJob: vi
        .fn()
        .mockResolvedValueOnce({ status: "ok" })
        .mockResolvedValueOnce({ status: "error", error: "temporary timeout" })
        .mockResolvedValue({ status: "ok" }),
    });
    const saved = async () => (await loadCronStore(state.deps.storePath)).jobs[0]?.state;
    await onTimer(state);
    state.deps.cronEnabled = false;
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + 110 * 60_000);
    now = anchorMs + 65 * 60_000;
    await run(state, job.id, "force");
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + 110 * 60_000);
    now = anchorMs + 70 * 60_000;
    await run(state, job.id, "force");
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + 110 * 60_000);
  },
);

it.each([
  {
    label: "natural slot",
    failedForceBeforeDue: false,
    cron: false,
    quietOffsetMs: 30 * 60_000,
    forceOffsetMs: 59 * 60_000 + 50_000,
    nextOffsetMs: 60 * 60_000,
  },
  {
    label: "trigger floor",
    failedForceBeforeDue: false,
    cron: false,
    quietOffsetMs: 59 * 60_000 + 50_000,
    forceOffsetMs: 59 * 60_000 + 55_000,
    nextOffsetMs: 60 * 60_000 + 20_000,
  },
  {
    label: "cron natural slot",
    failedForceBeforeDue: false,
    cron: true,
    quietOffsetMs: 30 * 60_000,
    forceOffsetMs: 59 * 60_000 + 50_000,
    nextOffsetMs: 60 * 60_000,
  },
  {
    label: "cron trigger floor",
    failedForceBeforeDue: false,
    cron: true,
    quietOffsetMs: 59 * 60_000 + 50_000,
    forceOffsetMs: 59 * 60_000 + 55_000,
    nextOffsetMs: 60 * 60_000 + 20_000,
  },
  {
    label: "previous-error trigger floor",
    failedForceBeforeDue: true,
    cron: false,
    quietOffsetMs: 59 * 60_000 + 50_000,
    forceOffsetMs: 59 * 60_000 + 55_000,
    nextOffsetMs: 60 * 60_000 + 20_000,
  },
])(
  "keeps the $label after quiet due advances and Run Now crosses the hour",
  async ({ cron, failedForceBeforeDue, quietOffsetMs, forceOffsetMs, nextOffsetMs }) => {
    const anchorMs = Date.parse("2026-03-02T09:00:00Z");
    const endedAt = anchorMs + 60 * 60_000 + 10_000;
    let now = anchorMs;
    let quietDue = false;
    const job = recurringJob(
      `quiet-due-${cron ? "cron-" : ""}${quietOffsetMs}${failedForceBeforeDue ? "-failed" : ""}`,
      anchorMs,
      {
        schedule: cron
          ? { kind: "cron", expr: "0 * * * *", tz: "UTC", staggerMs: 0 }
          : { kind: "every", everyMs: 60 * 60_000, anchorMs },
        trigger: { script: "return { fire: true }" },
        delivery: { mode: "none" },
      },
    );
    const runner = vi.fn().mockResolvedValueOnce({
      status: "error",
      error: "429 rate limited",
      provider: "openai",
      rateLimitResetAt: anchorMs + 30 * 60_000,
    });
    if (failedForceBeforeDue) {
      runner.mockResolvedValueOnce({ status: "error", error: "temporary timeout" });
    }
    runner
      .mockImplementationOnce(async () => {
        now = endedAt;
        return { status: "ok" };
      })
      .mockResolvedValue({ status: "ok" });
    const state = await prepareJob(job, {
      nowMs: () => now,
      evaluateCronTrigger: async () => ({ kind: "evaluated", fire: !quietDue }),
      runIsolatedAgentJob: runner,
    });
    const saved = async () => (await loadCronStore(state.deps.storePath)).jobs[0]?.state;
    await onTimer(state);
    state.deps.cronEnabled = false;
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + 30 * 60_000);
    if (failedForceBeforeDue) {
      now = anchorMs + 10 * 60_000;
      await run(state, job.id, "force");
      expect(runner).toHaveBeenCalledTimes(2);
      expect((await saved())?.lastRunAtMs).toBe(now);
      expect((await saved())?.nextRunAtMs).toBe(anchorMs + 30 * 60_000);
    }
    const runsBeforeRecovery = failedForceBeforeDue ? 2 : 1;
    quietDue = true;
    now = anchorMs + quietOffsetMs;
    await run(state, job.id, "due");
    quietDue = false;
    expect(runner).toHaveBeenCalledTimes(runsBeforeRecovery);
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + nextOffsetMs);
    now = anchorMs + forceOffsetMs;
    await run(state, job.id, "force");
    expect(runner).toHaveBeenCalledTimes(runsBeforeRecovery + 1);
    expect((await saved())?.nextRunAtMs).toBe(anchorMs + nextOffsetMs);
    now = endedAt + 30_000;
    state.deps.cronEnabled = true;
    await onTimer(state);
    expect(runner).toHaveBeenCalledTimes(runsBeforeRecovery + 2);
    await onTimer(state);
    expect(runner).toHaveBeenCalledTimes(runsBeforeRecovery + 2);
  },
);

it("cancels a near-slot cron retry after quiet Run Now preserves it", async () => {
  const anchorMs = Date.parse("2026-03-02T09:00:00Z");
  const automaticStartedAt = anchorMs + 59 * 60_000 + 50_000;
  const retry = anchorMs + 60 * 60_000 + 20_000;
  const endedAt = anchorMs + 60 * 60_000 + 10_000;
  let now = automaticStartedAt;
  let quietRunNow = false;
  const job = recurringJob("near-slot-cron-retry", anchorMs, {
    schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC", staggerMs: 0 },
    trigger: { script: "return { fire: true }" },
    delivery: { mode: "none" },
  });
  const runner = vi
    .fn()
    .mockResolvedValueOnce({
      status: "error",
      error: "429 rate limited",
      provider: "openai",
      rateLimitResetAt: retry,
    })
    .mockImplementationOnce(async () => {
      now = endedAt;
      return { status: "ok" };
    })
    .mockResolvedValue({ status: "ok" });
  const state = await prepareJob(job, {
    nowMs: () => now,
    evaluateCronTrigger: async () => ({ kind: "evaluated", fire: !quietRunNow }),
    runIsolatedAgentJob: runner,
  });
  const saved = async () => (await loadCronStore(state.deps.storePath)).jobs[0]?.state;
  await onTimer(state);
  state.deps.cronEnabled = false;
  expect(runner).toHaveBeenCalledTimes(1);
  expect((await saved())?.lastRunAtMs).toBe(automaticStartedAt);
  expect((await saved())?.nextRunAtMs).toBe(retry);
  now = anchorMs + 59 * 60_000 + 55_000;
  quietRunNow = true;
  await run(state, job.id, "force");
  quietRunNow = false;
  expect(runner).toHaveBeenCalledTimes(1);
  expect((await saved())?.nextRunAtMs).toBe(retry);
  now = anchorMs + 60 * 60_000 + 5_000;
  await run(state, job.id, "force");
  expect(runner).toHaveBeenCalledTimes(2);
  expect((await saved())?.nextRunAtMs).toBe(anchorMs + 2 * 60 * 60_000);
  now = retry + 30_000;
  state.deps.cronEnabled = true;
  await onTimer(state);
  expect(runner).toHaveBeenCalledTimes(2);
  now = anchorMs + 2 * 60 * 60_000;
  await onTimer(state);
  expect(runner).toHaveBeenCalledTimes(3);
  await onTimer(state);
  expect(runner).toHaveBeenCalledTimes(3);
});

it("keeps an aligned retry slot when Run Now finishes after it", async () => {
  const anchorMs = Date.parse("2026-03-02T00:00:00Z");
  const everyMs = 60 * 60_000;
  const retry = anchorMs + 3 * everyMs;
  const endedAt = retry + 10_000;
  let now = anchorMs;
  const job = recurringJob("aligned-retry", anchorMs, {
    schedule: { kind: "every", everyMs, anchorMs },
    trigger: { script: "return { fire: true }" },
    delivery: { mode: "none" },
  });
  const runner = vi
    .fn()
    .mockResolvedValueOnce({
      status: "error",
      error: "429 rate limited",
      provider: "openai",
      rateLimitResetAt: retry,
    })
    .mockResolvedValueOnce({ status: "error", error: "temporary timeout" })
    .mockImplementationOnce(async () => {
      now = endedAt;
      return { status: "ok" };
    })
    .mockResolvedValue({ status: "ok" });
  const state = await prepareJob(job, {
    nowMs: () => now,
    evaluateCronTrigger: async () => ({ kind: "evaluated", fire: true }),
    runIsolatedAgentJob: runner,
  });
  const saved = async () => (await loadCronStore(state.deps.storePath)).jobs[0]?.state;
  await onTimer(state);
  state.deps.cronEnabled = false;
  expect((await saved())?.nextRunAtMs).toBe(retry);
  now = anchorMs + 170 * 60_000;
  await run(state, job.id, "force");
  expect((await saved())?.nextRunAtMs).toBe(retry);
  now = retry - 10_000;
  await run(state, job.id, "force");
  expect(runner).toHaveBeenCalledTimes(3);
  expect((await saved())?.nextRunAtMs).toBe(retry);
  now = endedAt + 30_000;
  state.deps.cronEnabled = true;
  await onTimer(state);
  expect(runner).toHaveBeenCalledTimes(4);
  await onTimer(state);
  expect(runner).toHaveBeenCalledTimes(4);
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
