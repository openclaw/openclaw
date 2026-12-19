import { expect, it, vi } from "vitest";
import {
  createCronRegressionState,
  createIsolatedRegressionJob,
  noopLogger,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { requestActiveCronJobCancellation } from "../active-jobs.js";
import { saveCronStore } from "../store.js";
import { inspectActiveCronRunReceipt } from "../store/run-receipt-store.test-support.js";
import type { CronJobExecutionResult } from "../types.js";
import { locked } from "./locked.js";
import { stop } from "./ops-lifecycle.js";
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

async function fixture() {
  const { storePath } = fixtures.makeStorePath();
  const job = createIsolatedRegressionJob({
    id: `settlement-cap-${fixtureId++}`,
    name: "settlement cap",
    scheduledAt: SCHEDULED_AT,
    schedule: { kind: "every", everyMs: 300_000, anchorMs: SCHEDULED_AT },
    payload: { kind: "agentTurn", message: "synthetic work", timeoutSeconds: 1 },
    state: { nextRunAtMs: SCHEDULED_AT },
  });
  job.delivery = { mode: "none" };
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

it("releases an execution receipt as soon as execution settles before grace", async () => {
  const f = await fixture();
  const timer = onTimer(f.state);
  try {
    await f.started.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    await timer;
    expect(f.receipt()).toBeDefined();
    f.execution.resolve(done);
    await vi.waitFor(() => expect(f.receipt()).toBeUndefined());
    await vi.advanceTimersByTimeAsync(SETTLEMENT_GRACE_MS);
    expect(f.finished()).toHaveLength(1);
    expect(f.runner).toHaveBeenCalledOnce();
    expect(f.log.info).not.toHaveBeenCalledWith(
      { jobId: f.job.id },
      "cron: execution settled after settlement grace",
    );
  } finally {
    await f.cleanup();
    await timer;
  }
});

it.each([false, true])(
  "releases the receipt after grace with known effects (cancel: %s)",
  async (cancel) => {
    const f = await fixture();
    const timer = onTimer(f.state);
    const release = createDeferred();
    const writeDelayMs = 30_000;
    try {
      await f.started.promise;
      f.runner.mock.calls[0]![0].onPotentialSideEffects?.();
      const write = locked(f.state, () => release.promise);
      if (cancel) {
        requestActiveCronJobCancellation(f.job.id, "synthetic cancellation");
      }
      await vi.advanceTimersByTimeAsync((cancel ? 0 : 1_000) + writeDelayMs);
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
      f.execution.resolve(done);
      await vi.waitFor(() =>
        expect(f.log.info).toHaveBeenCalledWith(
          { jobId: f.job.id },
          "cron: execution settled after settlement grace",
        ),
      );
      expect(f.finished()).toHaveLength(1);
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
  },
);
