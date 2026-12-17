import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { requestActiveCronJobCancellation } from "./active-jobs.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import {
  createCronServiceWithStateForTest,
  setupCronServiceSuite,
} from "./service.test-harness.js";
import type { CronServiceDeps } from "./service/state.js";
import { onTimer } from "./service/timer.test-support.js";
import { inspectActiveCronRunReceipt } from "./store/run-receipt-store.test-support.js";

const { makeStorePath } = setupCronServiceSuite({ prefix: "cron-effect-replay-" });

it.each([
  { firstAttemptWrote: false, paused: "no" },
  { firstAttemptWrote: true, paused: "no" },
  { firstAttemptWrote: true, paused: "due" },
  { firstAttemptWrote: true, paused: "future" },
] as const)(
  "does not repeat a synthetic write after overload (first attempt wrote: $firstAttemptWrote, paused: $paused)",
  async ({ firstAttemptWrote, paused }) => {
    const store = await makeStorePath();
    let now = Date.parse("2026-08-20T12:00:00.000Z");
    const clock = createGatewaySchedulerClock(now);
    let writes = 0;
    let attempts = 0;
    const runner = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async () => {
      attempts++;
      if (attempts > 1 || firstAttemptWrote) {
        writes++;
      }
      return attempts === 1
        ? {
            status: "error",
            error: "synthetic provider overloaded",
            errorClassification: { kind: "reason", reason: "overloaded" },
            executionStarted: true,
            hadPotentialSideEffects: firstAttemptWrote,
          }
        : { status: "ok", summary: "synthetic write complete" };
    });
    const { cron, state } = createCronServiceWithStateForTest(
      cronTestDeps({
        storePath: store.storePath,
        nowMs: () => now,
        scheduler: createTestGatewayScheduler(clock.clock),
        runIsolatedAgentJob: runner,
      }),
    );
    try {
      await cron.start();
      const due = now + 1_000;
      const job = await cron.add(
        cronTestInput({
          name: "synthetic effect replay",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "at", at: new Date(due).toISOString() },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "synthetic write" },
          delivery: { mode: "none" },
          failureAlert: false,
        }),
      );
      if (paused !== "no") {
        await cron.update(job.id, { enabled: false });
      }
      if (paused !== "future") {
        now = due;
        clock.setTime(now);
      }
      if (paused === "no") {
        await onTimer(state);
      } else {
        await cron.run(job.id, "force");
      }
      expect(runner).toHaveBeenCalledOnce();
      const retryAt = cron.getJob(job.id)?.state.nextRunAtMs;
      if (retryAt !== undefined) {
        expect(retryAt).toBeGreaterThan(now);
        now = retryAt;
        clock.setTime(now);
        await onTimer(state);
      }
      expect(writes).toBe(1);
      expect(runner).toHaveBeenCalledTimes(firstAttemptWrote ? 1 : 2);
      if (firstAttemptWrote) {
        await cron.update(job.id, { enabled: true });
        if (paused === "future") {
          expect(cron.getJob(job.id)?.state.nextRunAtMs).toBe(due);
          now = due;
          clock.setTime(now);
          await onTimer(state);
        } else {
          now += 60_000;
          clock.setTime(now);
          await onTimer(state);
          expect(writes).toBe(1);
          expect(runner).toHaveBeenCalledOnce();
          await cron.run(job.id, "force");
        }
        expect(writes).toBe(2);
        expect(runner).toHaveBeenCalledTimes(2);
      }
    } finally {
      cron.stop();
      await cron.waitForIdle();
      await store.cleanup();
    }
  },
);

it.each([
  { late: false, future: false },
  { late: true, future: false },
  { late: false, future: true },
  { late: true, future: true },
])(
  "consumes a cancelled effectful occurrence (late: $late, future: $future)",
  async ({ late, future }) => {
    const store = await makeStorePath();
    let now = Date.parse("2026-08-20T12:00:00.000Z");
    const clock = createGatewaySchedulerClock(now);
    const entered = createDeferred();
    const release = createDeferred();
    let writes = 0;
    const runner = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(
      async ({ onPotentialSideEffects }) => {
        writes++;
        if (!late) {
          onPotentialSideEffects?.();
        }
        entered.resolve();
        await release.promise;
        if (late) {
          onPotentialSideEffects?.();
        }
        return { status: "ok", hadPotentialSideEffects: true };
      },
    );
    const { cron, state } = createCronServiceWithStateForTest(
      cronTestDeps({
        storePath: store.storePath,
        nowMs: () => now,
        scheduler: createTestGatewayScheduler(clock.clock),
        runIsolatedAgentJob: runner,
      }),
    );
    let run: Promise<unknown> | undefined;
    try {
      await cron.start();
      const due = now + 1_000;
      const job = await cron.add(
        cronTestInput({
          name: "cancelled synthetic write",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "at", at: new Date(due).toISOString() },
          payload: { kind: "agentTurn", message: "synthetic write" },
          delivery: { mode: "none" },
          failureAlert: false,
        }),
      );
      await cron.update(job.id, { enabled: false });
      if (!future) {
        now = due;
      }
      clock.setTime(now);
      run = cron.run(job.id, "force");
      await entered.promise;
      requestActiveCronJobCancellation(job.id, "Cancelled by operator.");
      await run;
      release.resolve();
      await vi.waitFor(() =>
        expect(
          inspectActiveCronRunReceipt({ storePath: store.storePath, jobId: job.id }),
        ).toBeUndefined(),
      );
      await cron.update(job.id, { enabled: true });
      now = due + 60_000;
      clock.setTime(now);
      await onTimer(state);
      expect(writes).toBe(future ? 2 : 1);
    } finally {
      release.resolve();
      await run;
      cron.stop();
      await cron.waitForIdle();
      await store.cleanup();
    }
  },
);
