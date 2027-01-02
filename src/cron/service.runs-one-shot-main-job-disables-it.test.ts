import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { advanceCronActiveJobGeneration } from "./active-jobs.js";
import { runCronCommandJob } from "./command-runner.js";
import { resolveStaleCronDeliveryError } from "./isolated-agent/delivery-dispatch-policy.js";
import { readCronRunHistoryPageForTests } from "./run-history.test-support.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import type { CronEvent } from "./service.js";
import {
  createCronServiceWithStateForTest,
  setupCronServiceSuite,
} from "./service.test-harness.js";
import { createHeldCronRunner } from "./service/ops.test-support.js";
import type { CronServiceDeps } from "./service/state.js";
import { onTimer } from "./service/timer.test-support.js";
import { cronStoreKey } from "./store/key.js";
import type { CronJobCreate, CronJobExecutionResult } from "./types.js";

const { makeStorePath } = setupCronServiceSuite({ prefix: "cron-one-shot-" });
const atMs = Date.parse("2025-12-13T00:00:02.000Z");
const mainJob = (overrides: Partial<CronJobCreate> = {}) =>
  cronTestInput({
    name: "one-shot",
    schedule: { kind: "at", at: new Date(atMs).toISOString() },
    sessionTarget: "main",
    wakeMode: "now",
    payload: { kind: "systemEvent", text: "hello" },
    ...overrides,
  });
const isolatedJob = (overrides: Partial<CronJobCreate> = {}) =>
  mainJob({
    sessionTarget: "isolated",
    payload: { kind: "agentTurn", message: "do it" },
    delivery: { mode: "announce" },
    ...overrides,
  });

async function fixture(
  options: Partial<
    Pick<
      CronServiceDeps,
      "runIsolatedAgentJob" | "runSessionEvent" | "runCommandJob" | "sendCronFailureAlert" | "nowMs"
    >
  > = {},
) {
  const store = await makeStorePath();
  const clock = createGatewaySchedulerClock(Date.now());
  const finished = createDeferred<CronEvent>();
  const runSessionEvent = vi.fn<NonNullable<CronServiceDeps["runSessionEvent"]>>(
    options.runSessionEvent ?? (async () => ({ status: "ok" })),
  );
  const deps = cronTestDeps({
    ...options,
    storePath: store.storePath,
    runSessionEvent,
    scheduler: createTestGatewayScheduler(clock.clock),
    nowMs: options.nowMs,
    onEvent: (event) => {
      if (event.action === "finished") {
        finished.resolve(event);
      }
    },
  });
  let owner = createCronServiceWithStateForTest(deps);
  const interruptedOwners: (typeof owner)[] = [];
  await owner.cron.start();
  const tick = async (at: number) => {
    clock.setTime(at);
    await onTimer(owner.state);
  };
  return {
    deps,
    tick,
    finished: finished.promise,
    get cron() {
      return owner.cron;
    },
    async run(input: CronJobCreate) {
      const job = await owner.cron.add(input);
      expect(job.state.nextRunAtMs).toBe(atMs);
      await tick(atMs);
      return { job, event: await finished.promise };
    },
    history: (jobId: string) =>
      readCronRunHistoryPageForTests({ storeKey: cronStoreKey(store.storePath), jobId }).entries,
    async restart(scheduler = createTestGatewayScheduler(clock.clock), interrupted = false) {
      owner.cron.stop();
      if (interrupted) {
        interruptedOwners.push(owner);
        advanceCronActiveJobGeneration();
      } else {
        await owner.cron.waitForIdle();
      }
      owner = createCronServiceWithStateForTest({ ...deps, scheduler });
      await owner.cron.start();
    },
    async [Symbol.asyncDispose]() {
      await owner.cron.status();
      owner.cron.stop();
      await owner.cron.waitForIdle();
      await Promise.all(interruptedOwners.map(({ cron }) => cron.waitForIdle()));
      await store.cleanup();
    },
  };
}

it.each(["temporary", "lasting"] as const)(
  "retains a successful %s one-shot across restart",
  async (lifetime) => {
    await using f = await fixture();
    await expect(f.cron.add(mainJob({ lifetime, deleteAfterRun: true }))).rejects.toThrow(
      /deleteAfterRun.*lifetime/,
    );
    const { job } = await f.run(mainJob({ lifetime }));
    await f.restart();
    const saved = f.cron.getJob(job.id);
    expect(saved).toMatchObject({ lifetime, enabled: false });
    expect(saved?.state.retiredAtMs).toBe(lifetime === "temporary" ? atMs : undefined);
    expect(saved?.state.nextRunAtMs).toBeUndefined();
    if (lifetime === "temporary") {
      await f.cron.update(job.id, { lifetime: "lasting" });
      expect(await f.cron.run(job.id, "force")).toMatchObject({ ran: false, reason: "disabled" });
      await f.cron.update(job.id, { enabled: true });
      expect(f.cron.getJob(job.id)?.state.retiredAtMs).toBeUndefined();
    }
    await f.tick(atMs + 1_000);
    expect(f.deps.runSessionEvent).toHaveBeenCalledOnce();
  },
);

it("disables a retained one-shot after success and does not replay it when re-enabled", async () => {
  await using f = await fixture();
  const { job } = await f.run(mainJob({ deleteAfterRun: false }));
  expect(f.cron.getJob(job.id)?.enabled).toBe(false);
  expect(f.deps.enqueueSystemEvent).not.toHaveBeenCalled();
  expect((await f.cron.update(job.id, { enabled: true })).state.nextRunAtMs).toBeUndefined();
  await f.tick(atMs + 1_000);
  expect(f.deps.runSessionEvent).toHaveBeenCalledOnce();
});

function retryDelivery(now: () => number, failure: { error: string; rateLimitResetAt?: number }) {
  return vi
    .fn<CronServiceDeps["runIsolatedAgentJob"]>()
    .mockResolvedValueOnce({ status: "error", ...failure })
    .mockImplementation(async ({ job }) => {
      const deliveryError = resolveStaleCronDeliveryError({
        job,
        runStartedAt: now(),
      });
      return { status: "ok", delivered: !deliveryError, deliveryError };
    });
}

it.each([
  [120_000, false],
  [4 * 60 * 60_000, false],
  [120_000, true],
  [4 * 60 * 60_000, true],
] as const)(
  "delivers a late one-shot retry once across restart (delay %s, interrupted %s)",
  async (delayMs, interrupted) => {
    let now = atMs;
    const retryAt = atMs + 4 * 60 * 60_000;
    const run = retryDelivery(() => now, { error: "429 rate limited", rateLimitResetAt: retryAt });
    const entered = createDeferred();
    const release = createDeferred();
    if (interrupted) {
      run.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return { status: "skipped" };
      });
    }
    await using f = await fixture({ nowMs: () => now, runIsolatedAgentJob: run });
    let abandoned: Promise<void> | undefined;
    try {
      const { job } = await f.run(isolatedJob({ deleteAfterRun: false }));
      expect(f.cron.getJob(job.id)?.state.nextRunAtMs).toBe(retryAt);
      if (interrupted) {
        now = retryAt;
        abandoned = f.tick(now);
        await awaitGateBeforeSettlement(entered.promise, abandoned, "retry did not start");
        await f.restart(undefined, true);
        now += delayMs;
      } else {
        now = retryAt + delayMs;
        await f.restart();
        now += 60_000;
        await f.restart();
        expect(run).toHaveBeenCalledOnce();
        now += 60_001;
      }
      await f.tick(now);
      expect(f.history(job.id).map((entry) => entry.status)).toEqual(
        interrupted ? ["ok", "error", "error"] : ["ok", "error"],
      );
      expect(f.history(job.id)[0]?.delivered).toBe(true);
      expect(f.cron.getJob(job.id)?.enabled).toBe(false);
      await f.restart();
      await f.tick(++now);
      expect(run).toHaveBeenCalledTimes(interrupted ? 3 : 2);
    } finally {
      release.resolve();
      await abandoned;
    }
  },
);

it.each([120_000, 4 * 60 * 60_000])(
  "delivers a late re-enabled one-shot across restart (delay %s)",
  async (delayMs) => {
    let now = atMs;
    const run = retryDelivery(() => now, { error: "command failed" });
    await using f = await fixture({ nowMs: () => now, runIsolatedAgentJob: run });
    const { job } = await f.run(isolatedJob({ deleteAfterRun: false }));
    now += 4 * 60 * 60_000;
    expect((await f.cron.update(job.id, { enabled: true })).state.nextRunAtMs).toBe(now);
    now += delayMs;
    await f.restart();
    now += 120_000;
    await f.tick(++now);
    expect(f.history(job.id).map((entry) => entry.status)).toEqual(["ok", "error"]);
    expect(f.history(job.id)[0]?.delivered).toBe(true);
    expect(f.cron.getJob(job.id)?.enabled).toBe(false);
  },
);

it.each(["scheduled", "manual", "paused manual", "manual enabled mid-run"] as const)(
  "does not replay a stopped %s one-shot when enabled",
  async (mode) => {
    let now = atMs;
    const held = createHeldCronRunner();
    await using f = await fixture({ nowMs: () => now, runIsolatedAgentJob: held.runner });
    const job = await f.cron.add(
      isolatedJob({
        enabled: mode === "scheduled" || mode === "manual",
        deleteAfterRun: false,
        delivery: { mode: "none" },
      }),
    );
    now += 1_000;
    const running = mode === "scheduled" ? f.tick(now) : f.cron.run(job.id, "force");
    try {
      await held.started;
      if (mode === "manual enabled mid-run") {
        await f.cron.update(job.id, { enabled: true });
      }
      now += 1_000;
      await f.cron.update(job.id, { enabled: false });
    } finally {
      held.release.resolve({ status: "ok" });
      await running;
    }
    expect(await f.finished).toMatchObject({ jobId: job.id, status: "error" });
    expect(f.history(job.id).map((entry) => entry.status)).toEqual(["error"]);
    expect((await f.cron.update(job.id, { enabled: true })).state.nextRunAtMs).toBeUndefined();
  },
);

it("keeps the re-enable attempt after Run now is skipped outside active hours", async () => {
  let now = atMs;
  const run = vi
    .fn<CronServiceDeps["runIsolatedAgentJob"]>()
    .mockResolvedValueOnce({ status: "error", error: "command failed" })
    .mockResolvedValue({ status: "ok" });
  await using f = await fixture({ nowMs: () => now, runIsolatedAgentJob: run });
  const { job } = await f.run(
    isolatedJob({
      deleteAfterRun: false,
      delivery: { mode: "none" },
      activeHours: { start: "23:00", end: "01:00", timezone: "UTC" },
    }),
  );
  now = atMs + 2 * 60 * 60_000;
  await f.cron.run(job.id, "force");
  now = atMs + 24 * 60 * 60_000;
  const enabled = await f.cron.update(job.id, { enabled: true });
  expect(enabled.state.nextRunAtMs).toBe(now);
  await f.tick(now);
  expect(run).toHaveBeenCalledTimes(2);
  expect(f.cron.getJob(job.id)?.state.lastRunStatus).toBe("ok");
});

it("keeps the re-enable attempt after Run now fails to start a command", async () => {
  let now = atMs;
  const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(
    async ({ onDeliverySettled }) => {
      await onDeliverySettled({ delivered: true, status: "delivered" });
    },
  );
  await using f = await fixture({
    nowMs: () => now,
    runCommandJob: runCronCommandJob,
    sendCronFailureAlert: send,
  });
  const { job } = await f.run(
    isolatedJob({
      deleteAfterRun: false,
      delivery: { mode: "none" },
      payload: { kind: "command", argv: ["openclaw-command-that-does-not-exist"] },
      failureAlert: {
        mode: "webhook",
        to: "https://example.test/alert",
        after: 1,
        cooldownMs: 3_600_000,
      },
    }),
  );
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    mode: "webhook",
    to: "https://example.test/alert",
  });
  now += 60_000;
  await f.cron.run(job.id, "force");
  expect(send).toHaveBeenCalledOnce();
  expect(f.history(job.id).map((entry) => entry.error)).toEqual([
    expect.stringContaining("ENOENT"),
    expect.stringContaining("ENOENT"),
  ]);
  now += 1_000;
  await f.cron.update(job.id, {
    payload: { kind: "command", argv: [process.execPath, "-e", "console.log('recovered')"] },
  });
  expect((await f.cron.update(job.id, { enabled: true })).state.nextRunAtMs).toBe(now);
  await f.tick(now);
  expect(f.history(job.id).map((entry) => entry.status)).toEqual(["ok", "error", "error"]);
  expect(f.cron.getJob(job.id)?.state.lastRunStatus).toBe("ok");
});

it.each(["enabled", "restarted"] as const)(
  "does not replay a failed one-shot %s during its manual run",
  async (mode) => {
    let now = atMs;
    const held = createDeferred<CronJobExecutionResult>();
    const started = createDeferred();
    const run = vi
      .fn<CronServiceDeps["runIsolatedAgentJob"]>()
      .mockResolvedValueOnce({ status: "error", error: "command failed" })
      .mockImplementationOnce(() => {
        started.resolve();
        return held.promise;
      })
      .mockResolvedValue({ status: "ok" });
    await using f = await fixture({ nowMs: () => now, runIsolatedAgentJob: run });
    const { job } = await f.run(isolatedJob({ deleteAfterRun: false, delivery: { mode: "none" } }));
    now += 60_000;
    const running = f.cron.run(job.id, "force");
    try {
      await started.promise;
      if (mode === "restarted") {
        await f.restart(undefined, true);
      }
      expect((await f.cron.update(job.id, { enabled: true })).state.nextRunAtMs).toBeUndefined();
    } finally {
      held.resolve({ status: "ok" });
      await running.catch(() => {});
    }
    await f.tick((now += 60_000));
    expect(run).toHaveBeenCalledTimes(2);
  },
);

it("does not replay a stopped retry on enable, even after an earlier failure", async () => {
  let now = atMs;
  const run = vi
    .fn<CronServiceDeps["runIsolatedAgentJob"]>()
    .mockResolvedValueOnce({ status: "error", error: "429 rate limited" })
    .mockResolvedValue({ status: "error", errorClassification: { kind: "aborted" } });
  await using f = await fixture({ nowMs: () => now, runIsolatedAgentJob: run });
  const { job } = await f.run(isolatedJob({ delivery: { mode: "none" } }));
  now = f.cron.getJob(job.id)!.state.nextRunAtMs!;
  await f.tick(now);
  expect(f.cron.getJob(job.id)?.enabled).toBe(false);
  expect((await f.cron.update(job.id, { enabled: true })).state.nextRunAtMs).toBeUndefined();
});

it.each(["before pause", "while paused", "after deadline"] as const)(
  "runs only the unconsumed retry after a manual success %s",
  async (when) => {
    let now = atMs;
    const retry = now + 120_000;
    const run = vi
      .fn<CronServiceDeps["runIsolatedAgentJob"]>()
      .mockResolvedValueOnce({
        status: "error",
        error: "429 rate limited",
        rateLimitResetAt: retry,
      })
      .mockResolvedValue({ status: "ok" });
    await using f = await fixture({ nowMs: () => now, runIsolatedAgentJob: run });
    const { job } = await f.run(isolatedJob({ deleteAfterRun: false, delivery: { mode: "none" } }));
    expect(f.cron.getJob(job.id)?.state.nextRunAtMs).toBe(retry);
    now += 1_000;
    if (when === "before pause") {
      await f.cron.run(job.id, "force");
    }
    const paused = await f.cron.update(job.id, { enabled: false });
    expect(paused.state.nextRunAtMs).toBeUndefined();
    await f.restart();
    if (when !== "before pause") {
      now = when === "after deadline" ? retry + 1 : now;
      await f.cron.run(job.id, "force");
    }
    expect(f.cron.getJob(job.id)?.state.lastRunStatus).toBe("ok");
    const resumed = await f.cron.update(job.id, { enabled: true });
    expect(resumed.state.nextRunAtMs).toBe(when === "after deadline" ? undefined : retry);
    now = retry + 2;
    await f.tick(now);
    expect(run).toHaveBeenCalledTimes(when === "after deadline" ? 2 : 3);
  },
);

it.each([
  ["default delivery failure", undefined, false, undefined, "failed", false],
  ["delivery failure after failed Run now", undefined, false, undefined, "failed", true],
  ["best-effort delivery failure", true, false, undefined, "succeeded", false],
  ["unknown delivery", undefined, true, undefined, "unknown", false],
  ["silent suppression", false, false, "silent", "succeeded", false],
] as const)(
  "cleans up %s once across restart",
  async (_name, bestEffort, unknown, reason, completion, runNow) => {
    const run = vi.fn(async () => ({
      status: "ok" as const,
      summary: "payload completed",
      delivered: unknown ? undefined : false,
      deliveryError: unknown || reason ? undefined : "delivery rejected",
      deliverySuppressionReason: reason,
    }));
    await using f = await fixture({ runIsolatedAgentJob: run });
    const { job, event } = await f.run(isolatedJob({ delivery: { mode: "announce", bestEffort } }));
    expect(event).toMatchObject({
      status: "ok",
      completionStatus: completion,
      deliveryStatus: unknown ? "unknown" : "not-delivered",
      nextRunAtMs: undefined,
      ...(reason ? { deliverySuppressionReason: reason } : {}),
    });
    const expectRetained = () => {
      const retained = f.cron.getJob(job.id);
      if (completion === "succeeded") {
        expect(retained).toBeUndefined();
      } else {
        expect(retained).toMatchObject({
          enabled: false,
          state: { lastRunStatus: "ok", consecutiveErrors: 0 },
        });
      }
      expect(retained?.state.nextRunAtMs).toBeUndefined();
    };
    expectRetained();
    await f.restart();
    await f.tick(atMs + 60_000);
    expectRetained();
    expect(run).toHaveBeenCalledOnce();
    expect(f.deps.enqueueSystemEvent).not.toHaveBeenCalled();
    if (completion !== "succeeded") {
      vi.setSystemTime(atMs + 60_000);
      if (runNow) {
        await f.cron.run(job.id, "force");
        expectRetained();
      }
      run.mockResolvedValueOnce({
        status: "ok",
        summary: "payload recovered",
        delivered: true,
        deliveryError: undefined,
        deliverySuppressionReason: undefined,
      });
      vi.setSystemTime(atMs + 60_001);
      await f.cron.update(job.id, { enabled: true });
      await f.tick(atMs + 60_001);
      expect(f.history(job.id)).toHaveLength(completion === "failed" ? (runNow ? 3 : 2) : 1);
      if (completion === "failed") {
        expect(f.cron.getJob(job.id)).toBeUndefined();
      }
    }
  },
);

it.each([
  ["legacy session", { sessionKey: "agent:ops:telegram:direct:123:thread:123:456" }],
  ["owner session", { owner: { sessionKey: "agent:ops:telegram:direct:123:thread:123:456" } }],
] as const)(
  "records a refused main-session event for the %s without enqueuing a replay",
  async (_name, origin) => {
    await using f = await fixture({
      runSessionEvent: async () => ({
        status: "error",
        error: "session admission refused",
        executionStarted: false,
      }),
    });
    const job = await f.cron.add(
      mainJob({
        ...origin,
        failureAlert: false,
        schedule: { kind: "at", at: new Date(1).toISOString() },
      }),
    );
    await f.cron.run(job.id, "force");
    expect(f.deps.enqueueSystemEvent).not.toHaveBeenCalled();
    expect(f.deps.enqueueSessionEvent).not.toHaveBeenCalled();
    expect(f.cron.getJob(job.id)?.state).toMatchObject({
      lastRunStatus: "error",
      lastError: "session admission refused",
    });
    expect(f.cron.getJob(job.id)?.state.autoDisabled).toBeUndefined();
    expect(f.history(job.id)).toMatchObject([{ status: "error", completionStatus: "failed" }]);
  },
);

it("consumes a scratch-empty one-shot without replaying it after restart", async () => {
  let now = atMs;
  await using f = await fixture({ nowMs: () => now });
  const job = await f.cron.add(
    mainJob({
      deleteAfterRun: false,
      payload: { kind: "agentTurn", message: "Check the scratch", skipIfScratchEmpty: true },
    }),
  );
  await f.cron.writeScratch(job.id, { content: "" });
  await f.cron.run(job.id, "due");
  expect(f.cron.getJob(job.id)).toMatchObject({
    enabled: false,
    state: {
      lastStatus: "ok",
      lastError: undefined,
      consecutiveSkipped: 0,
      nextRunAtMs: undefined,
    },
  });
  now += 90_000;
  await f.restart(createTestGatewayScheduler());
  await f.cron.writeScratch(job.id, { content: "Check the newly populated scratch" });
  await f.tick(now);
  expect(f.deps.runSessionEvent).not.toHaveBeenCalled();
  expect(f.deps.enqueueSystemEvent).not.toHaveBeenCalled();
  expect(f.history(job.id)).toMatchObject([
    {
      status: "ok",
      completionStatus: "succeeded",
      summary: "Automation scratch is explicitly empty",
    },
  ]);
});

it.each([false, true])(
  "retries lifecycle claim conflicts only before execution starts (started=%s)",
  async (executionStarted) => {
    const run = vi.fn(async () => ({
      status: "error" as const,
      summary: "last output",
      executionStarted,
      errorClassification: { kind: "session-conflict" as const },
      error: "Synthetic admission conflict",
    }));
    await using f = await fixture({ runIsolatedAgentJob: run });
    const { job, event } = await f.run(isolatedJob());
    expect(event).toMatchObject({ jobId: job.id, status: "error" });
    const stored = f.cron.getJob(job.id);
    expect(stored).toMatchObject({ enabled: !executionStarted, state: { consecutiveErrors: 1 } });
    if (executionStarted) {
      expect(stored?.state.autoDisabled).toBeUndefined();
      expect(stored?.state.nextRunAtMs).toBeUndefined();
      expect(f.deps.enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('Automation "one-shot" failed'),
        expect.objectContaining({ contextKey: `cron:${job.id}:failure-alert` }),
      );
    } else {
      expect(stored?.state.nextRunAtMs).toBeTypeOf("number");
      expect(f.deps.enqueueSystemEvent).not.toHaveBeenCalled();
    }
    expect(run).toHaveBeenCalledOnce();
  },
);
