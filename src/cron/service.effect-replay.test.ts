import { expect, it, vi } from "vitest";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import {
  createCronServiceWithStateForTest,
  setupCronServiceSuite,
} from "./service.test-harness.js";
import type { CronServiceDeps } from "./service/state.js";
import { onTimer } from "./service/timer.test-support.js";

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
      if (firstAttemptWrote && paused !== "no") {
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
  ["command", true],
  ["command", false],
  ["evaluation", true],
  ["evaluation", false],
  ["replacement", false],
  ["returned replacement", false],
] as const)("keeps trigger effect evidence on %s rejection (wrote: %s)", async (stage, wrote) => {
  const store = await makeStorePath();
  const start = Date.parse("2026-08-20T12:00:00Z");
  const clock = createGatewaySchedulerClock(start);
  const sendCronWebhook = vi.fn(async () => ({ status: "delivered" as const }));
  const runCommandJob = vi.fn(async () => {
    throw new GatewayOperatorAccessUnavailableError();
  });
  const { cron, state } = createCronServiceWithStateForTest(
    cronTestDeps({
      storePath: store.storePath,
      nowMs: () => start,
      scheduler: createTestGatewayScheduler(clock.clock),
      cronConfig: { triggers: { enabled: true } },
      evaluateCronTrigger: async ({ onPotentialSideEffects }) => {
        if (wrote) {
          onPotentialSideEffects?.();
        }
        if (stage === "evaluation") {
          throw new GatewayOperatorAccessUnavailableError();
        }
        return { kind: "evaluated", fire: true };
      },
      runCommandJob,
      runIsolatedAgentJob: async ({ waitForReplacement }) => {
        const failure = new Error("publication rejected");
        const wait = waitForReplacement?.(Promise.reject(failure));
        if (stage === "returned replacement") {
          await wait?.catch(() => undefined);
          return {
            status: "error",
            executionStarted: false,
            error: String(failure),
            errorClassification: { kind: "reason", reason: "unknown" },
          };
        }
        await wait;
        return { status: "ok" };
      },
      sendCronWebhook,
    }),
  );
  try {
    await cron.start();
    const job = await cron.add(
      cronTestInput({
        schedule: stage.endsWith("replacement")
          ? { kind: "at", at: new Date(start).toISOString() }
          : { kind: "every", everyMs: 3_600_000, anchorMs: start },
        ...(stage.endsWith("replacement")
          ? { payload: { kind: "agentTurn" as const, message: "check" } }
          : {
              trigger: { script: "return {fire:true}" },
              payload: { kind: "command" as const, argv: ["true"] },
            }),
        delivery: { mode: "webhook", to: "https://example.invalid/primary" },
        failureAlert: false,
      }),
    );
    await onTimer(state);
    expect(sendCronWebhook).not.toHaveBeenCalled();
    expect(runCommandJob).toHaveBeenCalledTimes(stage === "command" ? 1 : 0);
    expect(cron.getJob(job.id)?.state.nextRunAtMs).toBe(start + (wrote ? 3_600_000 : 30_000));
    expect(cron.getJob(job.id)?.state.triggerEvalCount ?? 0).toBe(stage === "command" ? 1 : 0);
  } finally {
    cron.stop();
    await cron.waitForIdle();
    await store.cleanup();
  }
});
