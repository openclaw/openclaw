import { expect, it, vi } from "vitest";
import {
  createCronRegressionState,
  createIsolatedRegressionJob,
  noopLogger,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { wrapSqliteWorkerError } from "../../infra/sqlite-worker-error.js";
import * as workerStore from "../../state/openclaw-state-worker-store.js";
import { requestActiveCronJobCancellation } from "../active-jobs.js";
import {
  readCronRunHistoryPageForTests,
  readCronRunRecordsForTests,
} from "../run-history.test-support.js";
import { loadCronStore, saveCronStore } from "../store.js";
import { inspectActiveCronRunReceipt } from "../store/run-receipt-store.test-support.js";
import type { CronJob, CronJobExecutionResult } from "../types.js";
import { abortActiveCronTaskRuns } from "./active-run-cancellation.js";
import { locked } from "./locked.js";
import { stop } from "./ops-lifecycle.js";
import { enqueueRun, waitForManualRun } from "./ops-run.js";
import { waitForCronJobRun } from "./run-queue.js";
import type { CronServiceDeps } from "./state.js";
import { onTimer } from "./timer.test-support.js";

const SCHEDULED_AT = Date.parse("2026-05-10T09:00:00.000Z");
const SETTLEMENT_GRACE_MS = 60_000;
const done = { status: "ok", summary: "done" } as const;
const fixtures = setupCronRegressionFixtures({
  prefix: "cron-settlement-cap-",
  baseTimeIso: new Date(SCHEDULED_AT).toISOString(),
});

let fixtureId = 0;

async function fixture(recurring = true, delivery: CronJob["delivery"] = { mode: "none" }) {
  const { storePath } = fixtures.makeStorePath();
  const job = createIsolatedRegressionJob({
    id: `settlement-cap-${fixtureId++}`,
    name: "settlement cap",
    scheduledAt: SCHEDULED_AT,
    schedule: recurring
      ? { kind: "every", everyMs: 300_000, anchorMs: SCHEDULED_AT }
      : { kind: "at", at: new Date(SCHEDULED_AT).toISOString() },
    payload: { kind: "agentTurn", message: "synthetic work", timeoutSeconds: 1 },
    state: { nextRunAtMs: SCHEDULED_AT },
  });
  job.delivery = delivery;
  job.failureAlert = { mode: "webhook", to: "https://example.invalid/alerts", after: 1 };
  await saveCronStore(storePath, { version: 1, jobs: [job] });
  const started = createDeferred();
  const execution = createDeferred<CronJobExecutionResult>();
  const runner = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>().mockResolvedValue(done);
  runner.mockImplementationOnce(async ({ onExecutionStarted }) => {
    onExecutionStarted?.({ jobId: job.id, phase: "tool_execution_started" });
    started.resolve();
    return await execution.promise;
  });
  const sendCronFailureAlert = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(
    async () => {},
  );
  const onEvent = vi.fn<NonNullable<CronServiceDeps["onEvent"]>>();
  const log = { ...noopLogger, info: vi.fn() };
  const state = createCronRegressionState({
    storePath,
    nowMs: Date.now,
    runIsolatedAgentJob: runner,
    sendCronFailureAlert,
    onEvent,
    log,
  });
  const current = () => state.store!.jobs.find((entry) => entry.id === job.id)!;
  const receipt = () => inspectActiveCronRunReceipt({ storePath, jobId: job.id });
  const finished = () => onEvent.mock.calls.filter(([event]) => event.action === "finished");
  const cleanup = async () => {
    execution.resolve(done);
    await runner.mock.results[0]?.value;
    await waitForCronJobRun(state, job.id);
    stop(state);
  };
  return {
    job,
    state,
    started,
    execution,
    runner,
    sendCronFailureAlert,
    log,
    current,
    receipt,
    finished,
    cleanup,
  };
}

it.each([
  { recurring: true, cancel: false, late: undefined },
  { recurring: true, cancel: true, late: undefined },
  { recurring: false, cancel: false, late: undefined },
  { recurring: true, cancel: false, late: false },
  { recurring: true, cancel: false, late: true },
])(
  "caps an unsettled run without retrying (recurring: $recurring, cancel: $cancel, late effects: $late)",
  async ({ recurring, cancel, late }) => {
    const f = await fixture(recurring);
    const timer = onTimer(f.state);
    try {
      await f.started.promise;
      if (cancel) {
        await vi.advanceTimersByTimeAsync(1);
        requestActiveCronJobCancellation(f.job.id, "synthetic cancellation");
      } else {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      await timer;
      await vi.advanceTimersByTimeAsync(SETTLEMENT_GRACE_MS - 1);
      expect(f.current().state.runningAtMs).toBeDefined();
      expect(f.receipt()).toBeDefined();
      expect(f.runner).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(f.current().state.runningAtMs).toBeUndefined());
      expect(f.receipt()).toBeUndefined();
      expect(f.current().state.consecutiveErrors ?? 0).toBe(cancel ? 0 : 1);
      expect(f.current().enabled).toBe(recurring);
      expect(f.current().state.nextRunAtMs).toBe(recurring ? SCHEDULED_AT + 300_000 : undefined);
      if (!recurring) {
        expect(f.current().state.oneShotEnded).toBe(true);
      }
      await vi.waitFor(() => expect(f.sendCronFailureAlert).toHaveBeenCalledOnce());
      expect(f.sendCronFailureAlert.mock.calls[0]?.[0].payload.text).toContain(
        "may have made changes",
      );
      expect(f.finished()).toHaveLength(1);
      const nextRunAtMs = f.current().state.nextRunAtMs;
      if (late !== undefined) {
        f.execution.resolve({ ...done, hadPotentialSideEffects: late });
        await vi.waitFor(() =>
          expect(f.log.info).toHaveBeenCalledWith(
            { jobId: f.job.id },
            "cron: execution settled after settlement grace",
          ),
        );
        expect(f.current().state.nextRunAtMs).toBe(nextRunAtMs);
        expect(f.current().state.consecutiveErrors ?? 0).toBe(cancel ? 0 : 1);
        expect(f.finished()).toHaveLength(1);
        expect(readCronRunRecordsForTests(f.job.id)).toHaveLength(1);
      }
      await vi.advanceTimersByTimeAsync(30_000);
      await onTimer(f.state);
      expect(f.runner).toHaveBeenCalledOnce();
      expect(f.sendCronFailureAlert).toHaveBeenCalledOnce();
      if (nextRunAtMs !== undefined) {
        await vi.advanceTimersByTimeAsync(nextRunAtMs - Date.now());
        await onTimer(f.state);
        expect(f.runner).toHaveBeenCalledTimes(2);
        expect(f.current().state.lastStatus).toBe("ok");
      }
    } finally {
      await f.cleanup();
      await timer;
    }
  },
);

it.each(["restart", "timeout", "cancellation"] as const)(
  "records a write reported after %s before the runner finishes cleanup",
  async (cause) => {
    const f = await fixture(false);
    const timer = onTimer(f.state);
    try {
      await f.started.promise;
      if (cause === "restart") {
        expect(abortActiveCronTaskRuns()).toBe(1);
      } else if (cause === "timeout") {
        await vi.advanceTimersByTimeAsync(1_000);
      } else {
        expect(requestActiveCronJobCancellation(f.job.id, "cancelled")).toBe(true);
      }
      await timer;
      expect(f.receipt()).toBeDefined();
      f.runner.mock.calls[0]![0].onPotentialSideEffects?.();
      await vi.waitFor(() => expect(f.current().state.oneShotEnded).toBe(true));
      expect(f.current().state.nextRunAtMs).toBeUndefined();
      expect(f.receipt()).toBeDefined();
      expect(readCronRunRecordsForTests(f.job.id)).toHaveLength(1);
      f.execution.resolve({ ...done, hadPotentialSideEffects: true });
      await waitForCronJobRun(f.state, f.job.id);
      expect(f.receipt()).toBeUndefined();
      expect(f.finished()).toHaveLength(1);
      expect(readCronRunRecordsForTests(f.job.id)).toHaveLength(1);
    } finally {
      await f.cleanup();
      await timer;
    }
  },
);

it("keeps completed prompt usage when the runner settles during timeout cleanup", async () => {
  const f = await fixture(false);
  const cleaning = createDeferred();
  const release = createDeferred();
  f.state.deps.cleanupTimedOutAgentRun = async () => {
    cleaning.resolve();
    await release.promise;
  };
  const timer = onTimer(f.state);
  try {
    await f.started.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    await cleaning.promise;
    const usage = { input_tokens: 180, output_tokens: 36, total_tokens: 216 };
    f.execution.resolve({ status: "error", error: "timeout", usage });
    await f.runner.mock.results[0]?.value;
    await vi.advanceTimersByTimeAsync(0);
    release.resolve();
    await timer;
    await waitForCronJobRun(f.state, f.job.id);
    expect(readCronRunRecordsForTests(f.job.id)).toMatchObject([
      { status: "timed_out", detail: { usage } },
    ]);
  } finally {
    release.resolve();
    await f.cleanup();
    await timer;
  }
});

it("keeps completed prompt usage when a stopped runner settles", async () => {
  const f = await fixture(false);
  const timer = onTimer(f.state);
  try {
    await f.started.promise;
    f.runner.mock.calls[0]![0].onSessionAbort?.(createAgentRunDirectAbortError("user-stop"));
    await timer;
    const usage = { input_tokens: 180, output_tokens: 36, total_tokens: 216 };
    f.execution.resolve({
      status: "error",
      error: "stopped",
      errorClassification: { kind: "aborted" },
      usage,
    });
    await waitForCronJobRun(f.state, f.job.id);
    expect(f.finished()[0]?.[0]).toMatchObject({
      error: expect.stringContaining("OPENCLAW_DIRECT_ABORT"),
      usage,
    });
  } finally {
    await f.cleanup();
    await timer;
  }
});

it.each(["clean", "reported", "reported before return", "settlement cap"] as const)(
  "keeps a cancelled one-shot stopped when shutdown overtakes cleanup (%s)",
  async (settlement) => {
    const f = await fixture(false);
    const timer = onTimer(f.state);
    try {
      await f.started.promise;
      expect(requestActiveCronJobCancellation(f.job.id, "cancelled")).toBe(true);
      await timer;
      expect(f.receipt()).toBeDefined();
      f.state.deps.scheduler.beginClose();
      await vi.waitFor(async () => {
        const stored = await loadCronStore(f.state.deps.storePath);
        expect(stored.jobs[0]?.enabled).toBe(false);
      });
      expect(f.receipt()).toBeDefined();
      const original = readCronRunRecordsForTests(f.job.id);
      expect(original).toHaveLength(1);
      const usage = { input_tokens: 120, output_tokens: 15, total_tokens: 135 };
      expect(f.sendCronFailureAlert).not.toHaveBeenCalled();
      if (settlement === "settlement cap") {
        await vi.advanceTimersByTimeAsync(SETTLEMENT_GRACE_MS);
      } else {
        if (settlement === "reported before return") {
          f.runner.mock.calls[0]![0].onPotentialSideEffects?.();
          await vi.waitFor(() => expect(f.sendCronFailureAlert).toHaveBeenCalledOnce());
          expect(f.receipt()).toBeDefined();
        }
        f.execution.resolve({ ...done, hadPotentialSideEffects: settlement !== "clean", usage });
      }
      await waitForCronJobRun(f.state, f.job.id);
      expect(f.receipt()).toBeUndefined();
      const records = readCronRunRecordsForTests(f.job.id);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        id: original[0]!.id,
        status: original[0]!.status,
        endedAt: original[0]!.endedAt,
      });
      if (settlement !== "settlement cap") {
        expect(records[0]?.detail).toMatchObject({ usage });
      }
      expect(f.finished()).toHaveLength(1);
      expect(f.sendCronFailureAlert).toHaveBeenCalledTimes(settlement === "clean" ? 0 : 1);
      if (settlement !== "clean") {
        expect(f.sendCronFailureAlert.mock.calls[0]?.[0].payload.text).toContain(
          "may have made changes",
        );
      }
    } finally {
      await f.cleanup();
      await timer;
    }
  },
);

it("records an effectful result while its webhook is still pending", async () => {
  const f = await fixture(false, { mode: "webhook", to: "https://example.invalid/report" });
  const entered = createDeferred();
  const release = createDeferred();
  f.state.deps.sendCronWebhook = async ({ onDeliveryState }) => {
    onDeliveryState?.({ status: "unknown" });
    entered.resolve();
    await release.promise;
    return { status: "delivered" };
  };
  const timer = onTimer(f.state);
  try {
    await f.started.promise;
    f.execution.resolve({
      status: "error",
      error: "reported failure",
      hadPotentialSideEffects: true,
    });
    await entered.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    await timer;
    expect(f.finished()).toHaveLength(1);
    expect(f.current().state.oneShotEnded).toBe(true);
    expect(f.receipt()).toBeDefined();
  } finally {
    release.resolve();
    await f.cleanup();
    await timer;
  }
});

it("saves a stopped Run now before shutdown without consuming its scheduled occurrence", async () => {
  const f = await fixture(false);
  vi.setSystemTime(SCHEDULED_AT - 300_000);
  try {
    const result = await enqueueRun(f.state, f.job.id, "force");
    if (!("runId" in result)) {
      throw new Error("manual run was not enqueued");
    }
    const completion = waitForManualRun(f.state, result.runId, 30_000);
    await f.started.promise;
    f.runner.mock.calls[0]![0].onSessionAbort?.(createAgentRunDirectAbortError("user-stop"));
    await vi.advanceTimersByTimeAsync(0);
    f.state.deps.scheduler.beginClose();
    await vi.waitFor(() =>
      expect(
        readCronRunHistoryPageForTests({ storeKey: f.state.deps.storeKey, jobId: f.job.id })
          .entries,
      ).toMatchObject([
        { runId: result.runId, error: expect.stringContaining("OPENCLAW_DIRECT_ABORT") },
      ]),
    );
    const stored = await loadCronStore(f.state.deps.storePath);
    expect(stored.jobs[0]).toMatchObject({ enabled: true, state: { nextRunAtMs: SCHEDULED_AT } });
    expect(stored.jobs[0]?.state.consecutiveErrors ?? 0).toBe(0);
    expect(f.receipt()).toBeDefined();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await completion).toBe(true);
    f.execution.resolve(done);
    await waitForCronJobRun(f.state, f.job.id);
    expect(f.receipt()).toBeUndefined();
    expect(f.finished()).toHaveLength(1);
    expect(readCronRunRecordsForTests(f.job.id)).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});

it("settles Run now when a late write is recorded without releasing the execution receipt", async () => {
  const f = await fixture(false);
  try {
    const result = await enqueueRun(f.state, f.job.id, "force");
    if (!("runId" in result)) {
      throw new Error("manual run was not enqueued");
    }
    const completion = waitForManualRun(f.state, result.runId, 30_000);
    await f.started.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    f.runner.mock.calls[0]![0].onPotentialSideEffects?.();
    await vi.waitFor(() => expect(f.finished()).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await completion).toBe(true);
    expect(f.receipt()).toBeDefined();
  } finally {
    await f.cleanup();
  }
});

it("releases the receipt after grace when a timed-out run already reported changes", async () => {
  const f = await fixture();
  const timer = onTimer(f.state);
  const release = createDeferred();
  const writeDelayMs = 30_000;
  try {
    await f.started.promise;
    f.runner.mock.calls[0]![0].onPotentialSideEffects?.();
    const write = locked(f.state, () => release.promise);
    await vi.advanceTimersByTimeAsync(1_000 + writeDelayMs);
    expect(f.finished()).toHaveLength(0);
    release.resolve();
    await write;
    await timer;
    expect(f.finished()).toHaveLength(1);
    expect(f.sendCronFailureAlert.mock.calls[0]?.[0].payload.text).toContain(
      "may have made changes",
    );
    await vi.advanceTimersByTimeAsync(SETTLEMENT_GRACE_MS - writeDelayMs - 1);
    expect(f.receipt()).toBeDefined();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(f.receipt()).toBeUndefined());
    expect(f.current().state.nextRunAtMs).toBe(SCHEDULED_AT + 300_000);
    await vi.advanceTimersByTimeAsync(SCHEDULED_AT + 300_000 - Date.now());
    await onTimer(f.state);
    expect(f.runner).toHaveBeenCalledTimes(2);
    expect(f.current().state.lastStatus).toBe("ok");
    expect(f.sendCronFailureAlert).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    await f.cleanup();
    await timer;
  }
});

it.each([false, true])(
  "resolves manual Run now at the settlement cap (cancel: %s)",
  async (cancel) => {
    const f = await fixture(false);
    const completed = vi.fn();
    let completion: Promise<void> | undefined;
    try {
      const result = await enqueueRun(f.state, f.job.id, "force");
      expect(result).toMatchObject({ ok: true, enqueued: true });
      if (!("runId" in result)) {
        throw new Error("manual run was not enqueued");
      }
      completion = waitForManualRun(f.state, result.runId, 120_000).then((settled) => {
        completed(settled);
      });
      await f.started.promise;
      if (cancel) {
        requestActiveCronJobCancellation(f.job.id, "synthetic cancellation");
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      await vi.advanceTimersByTimeAsync(SETTLEMENT_GRACE_MS - 1);
      expect(completed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(completed).toHaveBeenCalledExactlyOnceWith(true));
      expect(f.current().state.runningAtMs).toBeUndefined();
      expect(f.receipt()).toBeUndefined();
      expect(f.runner).toHaveBeenCalledOnce();
      expect(f.finished()).toHaveLength(1);
    } finally {
      await f.cleanup();
      await completion;
    }
  },
);

it.each([false, true])("preserves settlement before the cap (effects: %s)", async (effects) => {
  const f = await fixture(false);
  const timer = onTimer(f.state);
  try {
    await f.started.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    await timer;
    await vi.advanceTimersByTimeAsync(SETTLEMENT_GRACE_MS - 1);
    f.execution.resolve({ ...done, hadPotentialSideEffects: effects });
    await waitForCronJobRun(f.state, f.job.id);
    expect(f.current().state.runningAtMs).toBeUndefined();
    expect(f.receipt()).toBeUndefined();
    expect(f.current().enabled).toBe(!effects);
    expect(f.current().state.nextRunAtMs).toBe(effects ? undefined : SCHEDULED_AT + 31_000);
    await vi.advanceTimersByTimeAsync(SETTLEMENT_GRACE_MS);
    expect(f.finished()).toHaveLength(1);
    expect(f.runner).toHaveBeenCalledOnce();
    expect(
      f.log.info.mock.calls.some(
        ([, message]) => message === "cron: execution settled after settlement grace",
      ),
    ).toBe(false);
  } finally {
    await f.cleanup();
    await timer;
  }
});

it("releases the receipt after the storage worker runs out of memory once during release", async () => {
  const f = await fixture();
  const execute = workerStore.executeOpenClawStateWorker;
  let receiptReleases = 0;
  const mutation = vi
    .spyOn(workerStore, "executeOpenClawStateWorker")
    .mockImplementation((context, command) => {
      if (
        command.type === "cron.finalizeRuns" &&
        command.input.snapshot.receiptOnly &&
        ++receiptReleases === 1
      ) {
        return Promise.reject(
          wrapSqliteWorkerError(
            "SQLite worker stopped before its result was received",
            "outcome-unknown",
            Object.assign(new Error("Worker terminated due to reaching memory limit"), {
              code: "ERR_WORKER_OUT_OF_MEMORY",
            }),
          ),
        );
      }
      return execute(context, command);
    });
  const timer = onTimer(f.state);
  try {
    await f.started.promise;
    f.runner.mock.calls[0]![0].onPotentialSideEffects?.();
    await vi.advanceTimersByTimeAsync(1_000);
    await timer;
    expect(f.receipt()).toBeDefined();
    f.execution.resolve({ ...done, hadPotentialSideEffects: true });
    await vi.waitFor(() => expect(f.receipt()).toBeUndefined());
    expect(receiptReleases).toBe(2);
    expect(f.current().state.nextRunAtMs).toBe(SCHEDULED_AT + 300_000);
    await vi.advanceTimersByTimeAsync(SCHEDULED_AT + 300_000 - Date.now());
    await onTimer(f.state);
    expect(f.runner).toHaveBeenCalledTimes(2);
  } finally {
    mutation.mockRestore();
    await f.cleanup();
    await timer;
  }
});
