import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";

// mock-isolation: this suite exercises process lifecycle/output; requester admission is covered

vi.mock("./cron-stream-source-authority.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cron-stream-source-authority.js")>()),
  prepareCronStreamSourceAuthority: async () => ({ isCurrent: () => true, release: () => {} }),
}));

import { createDeferred } from "../../test/helpers/promise.js";
import { CRON_AGENT_SELECTION_REQUIRED_MESSAGE } from "../cron/agent-id.js";
import type { CronJob } from "../cron/types.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { useSpawnBrokerTestFixture } from "../process/spawn-broker/host.test-support.js";
import type {
  ManagedRun,
  ProcessSupervisor,
  RunExit,
  SpawnInput,
} from "../process/supervisor/types.js";
import { AsyncWorkScope, trackAsyncWork } from "../shared/async-work-scope.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveStreamStopReason } from "./cron-stream-watchers.js";
import {
  createCronStreamWatcherFixture,
  createWatchers,
  exitResult,
  fakeSupervisor,
  job,
  settle,
} from "./cron-stream-watchers.test-helpers.js";
import { operatorRefusalText } from "./operator-refusal.js";

describe("cron stream watchers", () => {
  const createBroker = useSpawnBrokerTestFixture(afterEach);
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["delivery", "owner"])(
    "withholds a stream needing %s repair without blocking its healthy sibling",
    async (repair) => {
      const warn = vi.fn();
      const { fake, watchers } = createCronStreamWatcherFixture({
        logger: { info: vi.fn(), warn },
      });
      const invalid = job({ id: "invalid-delivery", delivery: { mode: "none" } });
      if (repair === "delivery") {
        Reflect.deleteProperty(invalid.delivery!, "mode");
      } else {
        delete invalid.agentId;
      }
      const error =
        repair === "owner" ? CRON_AGENT_SELECTION_REQUIRED_MESSAGE : "openclaw doctor --fix";
      try {
        await expect(watchers.start(invalid)).rejects.toThrow(error);
        await watchers.start({ ...invalid, agentId: "ops", delivery: { mode: "none" } });
        await settle();
        expect(watchers.inspect(invalid.id)?.processAlive).toBe(true);
        await watchers.reconcile([invalid, job({ id: "healthy-stream", agentId: "ops" })], true);
        await settle();
        expect(fake.spawn).toHaveBeenCalledTimes(2);
        expect(watchers.inspect("healthy-stream")?.state).toBe("running");
        expect(watchers.inspect("invalid-delivery")?.processAlive).toBe(false);
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({
            jobId: "invalid-delivery",
            err: expect.stringContaining(error),
          }),
          "cron-stream: reconcile start failed",
        );
      } finally {
        await watchers.stopAll("shutdown");
      }
    },
  );

  it("starts the other streams when one can't save its fresh start, and retries that one", async () => {
    const { fake, updateState, watchers } = createCronStreamWatcherFixture();
    const waiting = job({
      id: "waiting-stream",
      state: {
        streamRestartExhausted: true,
        streamError:
          "The operator authority that authorized this stream is no longer current; re-enable it from an authenticated turn.",
      },
    });
    const jobs = [waiting, job({ id: "healthy-stream" })];
    updateState.mockRejectedValueOnce(new Error("database is locked"));
    try {
      await watchers.reconcile(jobs, true);
      await settle();
      expect(watchers.inspect("healthy-stream")?.state).toBe("running");
      expect(watchers.activeJobIds()).toEqual(["healthy-stream"]);

      await watchers.reconcile(jobs, true);
      await settle();
      expect(watchers.inspect("waiting-stream")?.state).toBe("running");
      expect(fake.spawn).toHaveBeenCalledTimes(2);
    } finally {
      await watchers.stopAll("shutdown");
    }
  });

  it("rechecks ownership after persisting stream admission and before spawning", async () => {
    let defaultAgentId: string | undefined = "main";
    const { fake, updateState, watchers } = createCronStreamWatcherFixture({
      getDefaultAgentId: () => defaultAgentId,
    });
    updateState.mockImplementationOnce(async () => {
      defaultAgentId = undefined;
    });
    const ownerless = job();
    delete ownerless.agentId;
    try {
      await expect(watchers.start(ownerless)).rejects.toThrow(
        CRON_AGENT_SELECTION_REQUIRED_MESSAGE,
      );
      expect(fake.spawn).not.toHaveBeenCalled();
      expect(watchers.inspect(ownerless.id)?.state).toBe("stopped");
      defaultAgentId = "main";
      await watchers.start(ownerless);
      expect(fake.spawn).toHaveBeenCalledOnce();
    } finally {
      await watchers.stopAll("shutdown");
    }
  });

  it("withholds a stream source until its human owner is reassigned", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const missing = { ...job(), ownerProfileId: "removed-profile" };
      const owner = ensureProfileForEmail("stream-owner@example.test");
      const assigned = { ...missing, ownerProfileId: owner.id };
      let current = assigned;
      const { fake, recordFailure, watchers } = createCronStreamWatcherFixture({
        getJob: () => current,
      });
      const spawn = fake.spawn.getMockImplementation()!;
      fake.spawn.mockImplementationOnce((input) => {
        current = missing;
        return spawn(input);
      });
      try {
        await watchers.start(assigned);
        expect(fake.runs).toHaveLength(0);
        expect(recordFailure).toHaveBeenCalledExactlyOnceWith(
          missing.id,
          expect.stringContaining("human owner no longer exists"),
          expect.objectContaining({
            streamStatus: "error",
            streamError: expect.stringContaining("human owner no longer exists"),
          }),
          expect.any(String),
          expect.any(String),
        );

        current = assigned;
        await watchers.start(current);
        expect(watchers.inspect(missing.id)?.processAlive).toBe(true);
        current = missing;
        fake.inputs.at(-1)?.assertCurrent?.();
      } finally {
        await watchers.stopAll("shutdown");
      }
    });
  });

  it.each([
    { recorded: false, failures: 1 },
    { recorded: true, failures: 0 },
  ])(
    "reports a missing owner unless that failure is recorded (recorded: $recorded)",
    async ({ recorded, failures }) => {
      await withOpenClawTestState(
        { scenario: "minimal", prepareProfileCatalog: true },
        async () => {
          const message = operatorRefusalText("automation-owner-removed", "run this automation");
          const saved = job();
          const missing = {
            ...saved,
            ownerProfileId: "removed-profile",
            state: {
              ...saved.state,
              streamError: message,
              ...(recorded ? { lastError: message } : {}),
            },
          };
          const { fake, recordFailure, watchers } = createCronStreamWatcherFixture({
            getJob: () => missing,
          });
          try {
            await watchers.reconcile([missing], true);
            expect(recordFailure).toHaveBeenCalledTimes(failures);
            expect(fake.runs).toHaveLength(0);
          } finally {
            await watchers.stopAll("shutdown");
          }
        },
      );
    },
  );

  it("marks a source stable once after a late scheduler wake", async () => {
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const { fake, updateState, watchers } = createCronStreamWatcherFixture({ scheduler });
    try {
      await watchers.start(job({ state: { streamConsecutiveFailures: 4 } }));
      clock.setTime(180_000);
      await clock.wake();
      await clock.advanceBy(60_000);
      expect(watchers.inspect("stream-job")?.consecutiveFailures).toBe(0);
      expect(
        updateState.mock.calls.filter(([, patch]) => patch.streamConsecutiveFailures === 0),
      ).toHaveLength(1);
      expect(fake.spawn).toHaveBeenCalledOnce();
      expect(scheduler.nextWakeAtMs).toBeNull();
    } finally {
      await watchers.stopAll("shutdown");
      await scheduler.stop();
    }
  });

  it("restarts once after sleeping past source backoff and cancels the next deadline on stop", async () => {
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const { fake, watchers } = createCronStreamWatcherFixture({
      scheduler,
      retryBackoffMs: [1_000],
    });
    try {
      await watchers.start(job());
      fake.exits[0]?.(exitResult());
      await settle();
      await settle();
      expect(watchers.inspect("stream-job")?.state).toBe("backoff");
      clock.setTime(300_000);
      await clock.wake();
      await clock.advanceBy(0);
      expect(fake.spawn).toHaveBeenCalledTimes(2);
      expect(watchers.inspect("stream-job")?.state).toBe("running");
      await watchers.stopAll("shutdown");
      await clock.advanceBy(60_000);
      expect(fake.spawn).toHaveBeenCalledTimes(2);
      expect(scheduler.nextWakeAtMs).toBeNull();
    } finally {
      await watchers.stopAll("shutdown");
      await scheduler.stop();
    }
  });

  it("joins a scheduled stability write while the source owner stops", async () => {
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const writeGate = createEnteredGate();
    const { watchers } = createCronStreamWatcherFixture({
      scheduler,
      updateState: vi.fn(async (_id: string, patch: Partial<CronJob["state"]>) => {
        if (patch.streamStatus === "running" && patch.streamConsecutiveFailures === 0) {
          await writeGate.hold();
        }
      }),
    });
    await watchers.start(job({ state: { streamConsecutiveFailures: 4 } }));
    const wake = clock.advanceBy(60_000);
    await writeGate.entered;
    let stopped = false;
    const stoppingScheduler = scheduler.stop().then(() => {
      stopped = true;
    });
    const stoppingSource = watchers.stopAll("shutdown");
    try {
      await settle();
      expect(stopped).toBe(false);
    } finally {
      writeGate.release();
      await Promise.all([wake, stoppingSource, stoppingScheduler]);
    }
    expect(watchers.inspect("stream-job")?.state).toBe("stopped");
    expect(scheduler.nextWakeAtMs).toBeNull();
  });

  it("keeps lifecycle ownership when a diagnostic state write fails", async () => {
    const { fake, watchers } = createCronStreamWatcherFixture({
      updateState: vi.fn(async () => {
        throw new Error("state write failed");
      }),
    });

    await watchers.reconcile([job()], true);
    await settle();

    expect(fake.spawn).toHaveBeenCalledOnce();
    expect(watchers.inspect("stream-job")?.state).toBe("running");
    await watchers.stopAll("shutdown");
  });

  it("does not spawn after the cron store explicitly rejects schedule ownership", async () => {
    const { fake, watchers } = createCronStreamWatcherFixture({
      updateState: vi.fn(async () => false),
    });

    await watchers.start(job());

    expect(fake.spawn).not.toHaveBeenCalled();
    expect(watchers.inspect("stream-job")?.state).toBe("stopped");
  });

  it("preserves historical stream ownership and settlement after the creating request closes", async () => {
    const broker = await createBroker();
    const retainedBroker: boolean[] = [];
    vi.useFakeTimers();
    const creatorContext = new AsyncLocalStorage<string>();
    const creatorWork = new AsyncWorkScope();
    const inCreator = creatorContext.run("creator", () =>
      creatorWork.run(() => AsyncLocalStorage.snapshot()),
    );
    const observedContexts: Array<string | undefined> = [];
    const persistedStatuses: Array<CronJob["state"]["streamStatus"]> = [];
    const delivered: Array<{ agentId: string | undefined; batch: string }> = [];
    const fake = fakeSupervisor();
    const watchers = runWithSpawnBroker(broker, () =>
      createWatchers({
        getDefaultAgentId: () => "research",
        getProcessSupervisor: () => ({
          ...fake.supervisor,
          spawn: async (input: SpawnInput) => {
            observedContexts.push(creatorContext.getStore());
            retainedBroker.push(getSpawnBroker() === broker);
            return await fake.spawn(input);
          },
        }),
        minIntervalMs: 1,
        updateState: async (_jobId, patch) => {
          await trackAsyncWork(() => {
            observedContexts.push(creatorContext.getStore());
            persistedStatuses.push(patch.streamStatus);
          });
        },
        recordFailure: vi.fn(async () => {}),
        fireBatch: async (current, batch) =>
          await trackAsyncWork(() => {
            observedContexts.push(creatorContext.getStore());
            delivered.push({ agentId: current.agentId, batch });
            return "fired" as const;
          }),
        logger: { info: vi.fn(), warn: vi.fn() },
      }),
    );
    try {
      await inCreator(() => watchers.start(job({ agentId: "ops" })));
      await creatorWork.drain();
      inCreator(() => fake.inputs[0]?.onStdout?.("owned output\n"));
      await settle();
      await inCreator(() => vi.advanceTimersByTimeAsync(50));
      await settle();
      await inCreator(() => watchers.stopAll("shutdown"));

      expect(delivered).toEqual([{ agentId: "ops", batch: "owned output" }]);
      expect(persistedStatuses).toEqual(expect.arrayContaining(["starting", "running", "stopped"]));
      expect(observedContexts.every((context) => context === undefined)).toBe(true);
      expect(retainedBroker).toEqual([true]);
      expect(watchers.activeJobIds()).toEqual([]);
      expect(fake.runs[0]?.cancel).toHaveBeenCalled();
      await expect(inCreator(() => trackAsyncWork(() => undefined))).rejects.toThrow(
        "Async work scope is closed",
      );
    } finally {
      await creatorWork.drain();
      await watchers.stopAll("shutdown");
    }
  });

  it("does not spawn and records a clear status when trigger trust is disabled", async () => {
    const { fake, updateState, watchers } = createCronStreamWatcherFixture();

    await watchers.reconcile([job()], false);

    expect(fake.spawn).not.toHaveBeenCalled();
    expect(updateState).toHaveBeenCalledWith(
      "stream-job",
      expect.objectContaining({
        streamStatus: "disabled",
        streamError:
          "stream sources are disabled because the operator set cron.triggers.enabled: false; remove it or set it to true",
      }),
      expect.any(String),
      expect.any(String),
    );
  });

  it("reports cron-disabled remediation when only cron itself is off", async () => {
    const { fake, updateState, watchers } = createCronStreamWatcherFixture();

    await watchers.reconcile([job()], false, true);

    expect(fake.spawn).not.toHaveBeenCalled();
    expect(updateState).toHaveBeenCalledWith(
      "stream-job",
      expect.objectContaining({ streamStatus: "disabled", streamError: "cron is disabled" }),
      expect.any(String),
      expect.any(String),
    );
  });

  it("fences every source during a disable sweep even when one stop fails", async () => {
    vi.useFakeTimers();
    const inputs: Array<{ jobId: string }> = [];
    const cancels: Record<string, ReturnType<typeof vi.fn>> = {};
    const spawn = vi.fn(async (input: SpawnInput) => {
      if (!input.scopeKey) {
        throw new Error("Expected a scoped stream source");
      }
      const jobId = input.scopeKey.replace("cron-stream:", "");
      inputs.push({ jobId });
      const stubborn = jobId === "stubborn-job";
      const { promise: wait, resolve: resolveWait } = createDeferred<RunExit>();
      const activity = { resultSettled: false, lastOutputAtMs: Date.now() };
      const cancel = vi.fn(() => {
        if (!stubborn) {
          activity.resultSettled = true;
          resolveWait(exitResult({ reason: "manual-cancel" }));
        }
      });
      cancels[jobId] = cancel;
      return {
        activity,
        runId: `run-${jobId}`,
        startedAtMs: Date.now(),
        cancel,
        detachOutput: vi.fn(),
        wait: () => wait,
      } satisfies ManagedRun;
    });
    const supervisor = {
      ...fakeSupervisor().supervisor,
      spawn,
    } satisfies ProcessSupervisor;
    const { watchers } = createCronStreamWatcherFixture({
      getProcessSupervisor: () => supervisor,
      minIntervalMs: 1,
    });
    const jobs = [job({ id: "stubborn-job" }), job({ id: "healthy-job" })];
    await watchers.reconcile(jobs, true);
    await settle();
    expect(spawn).toHaveBeenCalledTimes(2);

    const sweep = watchers.reconcile(jobs, false, false);
    await vi.advanceTimersByTimeAsync(60_000);
    await sweep;
    expect(cancels["healthy-job"]).toHaveBeenCalled();
    expect(watchers.inspect("healthy-job")?.state).toBe("stopped");
  });

  it("continues reconciling after a stubborn schedule replacement fails", async () => {
    vi.useFakeTimers();
    const cancels: Record<string, ReturnType<typeof vi.fn>> = {};
    const spawn = vi.fn(async (input: SpawnInput) => {
      if (input.mode !== "child" || !input.scopeKey) {
        throw new Error("Expected an argv-based stream source");
      }
      const jobId = input.scopeKey.replace("cron-stream:", "");
      const stubborn = jobId === "stubborn-job" && input.argv[0] === "stream-source";
      const { promise: wait, resolve: resolveWait } = createDeferred<RunExit>();
      const activity = { resultSettled: false, lastOutputAtMs: Date.now() };
      const cancel = vi.fn(() => {
        if (!stubborn) {
          activity.resultSettled = true;
          resolveWait(exitResult({ reason: "manual-cancel" }));
        }
      });
      cancels[jobId] = cancel;
      return {
        activity,
        runId: `run-${jobId}-${input.argv[0]}`,
        startedAtMs: Date.now(),
        cancel,
        detachOutput: vi.fn(),
        wait: () => wait,
      } satisfies ManagedRun;
    });
    const supervisor = {
      ...fakeSupervisor().supervisor,
      spawn,
    } satisfies ProcessSupervisor;
    const { watchers } = createCronStreamWatcherFixture({
      getProcessSupervisor: () => supervisor,
      minIntervalMs: 1,
    });
    await watchers.reconcile([job({ id: "stubborn-job" })], true);
    await settle();
    expect(spawn).toHaveBeenCalledTimes(1);

    const replaced = job({
      id: "stubborn-job",
      schedule: { kind: "stream", command: ["replacement"], batchMs: 50 },
    });
    const sweep = watchers.reconcile([replaced, job({ id: "healthy-job" })], true);
    await vi.advanceTimersByTimeAsync(120_000);
    await sweep;
    expect(spawn.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(watchers.inspect("healthy-job")?.state).toBe("running");
    const shutdown = watchers.stopAll("shutdown").catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    await shutdown;
  });

  it("leaves an exit queued ahead of a requested stop to the stop operation", async () => {
    const { fake, updateState, recordFailure, watchers } = createCronStreamWatcherFixture({
      minIntervalMs: 1,
    });
    await watchers.start(job());

    fake.exits[0]?.(exitResult({ reason: "exit", exitCode: 1 }));
    const stopping = watchers.stop("stream-job", "disabled");
    await stopping;

    expect(watchers.inspect("stream-job")).toMatchObject({
      state: "stopped",
      consecutiveFailures: 0,
      restartTimerPending: false,
    });
    expect(recordFailure).not.toHaveBeenCalled();
    expect(updateState.mock.calls.some(([, patch]) => patch.streamStatus === "restarting")).toBe(
      false,
    );
  });

  it("restarts fast exits and records terminal failure after five attempts", async () => {
    vi.useFakeTimers();
    const spawn = vi.fn(async () => {
      const result = exitResult();
      return {
        activity: { resultSettled: true, lastOutputAtMs: Date.now() },
        runId: `run-${spawn.mock.calls.length}`,
        startedAtMs: Date.now(),
        cancel: vi.fn(),
        detachOutput: vi.fn(),
        wait: async () => result,
      } satisfies ManagedRun;
    });
    const supervisor = {
      ...fakeSupervisor().supervisor,
      spawn,
    } satisfies ProcessSupervisor;
    const recordFailure = vi.fn(async () => {});
    const { watchers } = createCronStreamWatcherFixture({
      getProcessSupervisor: () => supervisor,
      minIntervalMs: 1,
      retryBackoffMs: [1],
      recordFailure,
    });
    await watchers.reconcile([job()], true);
    await vi.advanceTimersByTimeAsync(10);
    expect(spawn).toHaveBeenCalledTimes(5);
    expect(recordFailure).toHaveBeenCalledWith(
      "stream-job",
      expect.stringContaining("stream source exited"),
      expect.objectContaining({ streamRestartExhausted: true, streamConsecutiveFailures: 5 }),
      expect.any(String),
      expect.any(String),
    );
    await watchers.start(job({ state: { streamRestartExhausted: false } }));
    await vi.advanceTimersByTimeAsync(1);
    expect(spawn.mock.calls.length).toBeGreaterThan(5);
    await watchers.stopAll("shutdown");
  });

  describe("serialized owner interleavings", () => {
    it("starts unrelated jobs without cross-job mutation fencing", async () => {
      const { fake, watchers } = createCronStreamWatcherFixture();

      await Promise.all([
        watchers.start(job({ id: "stream-a" })),
        watchers.start(job({ id: "stream-b" })),
      ]);

      expect(fake.spawn).toHaveBeenCalledTimes(2);
      expect(watchers.activeJobIds()).toEqual(expect.arrayContaining(["stream-a", "stream-b"]));
      await watchers.stopAll("shutdown");
    });

    it("retains one start when reconciliation repeats during admission", async () => {
      const { promise: launching, resolve: releaseStarting } = createDeferred();
      const { promise: starting, resolve: markStarting } = createDeferred();
      const { fake, watchers } = createCronStreamWatcherFixture();
      const spawn = fake.spawn.getMockImplementation()!;
      fake.spawn.mockImplementationOnce(async (input) => {
        markStarting();
        await launching;
        return spawn(input);
      });
      const start = watchers.start(job());
      await starting;
      const reconcile = watchers.start(job());
      releaseStarting();
      try {
        await Promise.all([start, reconcile]);
        expect(fake.spawn).toHaveBeenCalledOnce();
        expect(watchers.inspect("stream-job")).toMatchObject({
          state: "running",
          processAlive: true,
        });
      } finally {
        await watchers.stopAll("shutdown");
      }
    });

    it("rechecks the stop fence after a slow starting-state write and persists stopped", async () => {
      const { promise: startingWrite, resolve: releaseStarting } = createDeferred();
      const { promise: starting, resolve: markStarting } = createDeferred();
      const updateState = vi.fn(async (_jobId: string, patch: Partial<CronJob["state"]>) => {
        if (patch.streamStatus === "starting") {
          markStarting();
          await startingWrite;
        }
      });
      const { fake, watchers } = createCronStreamWatcherFixture({
        updateState,
      });

      const start = watchers.start(job());
      await starting;
      const shutdown = watchers.stopAll("shutdown");
      releaseStarting();
      await Promise.all([start, shutdown]);

      expect(fake.spawn).not.toHaveBeenCalled();
      expect(updateState.mock.calls.at(-1)?.[1]).toMatchObject({ streamStatus: "stopped" });
      expect(watchers.inspect("stream-job")).toMatchObject({
        state: "stopped",
        processAlive: false,
        restartTimerPending: false,
      });
    });

    it("bounds shutdown outside a stalled owner operation and pre-cancels its scope", async () => {
      vi.useFakeTimers();
      const { promise: starting, resolve: markStarting } = createDeferred();
      const { fake, watchers } = createCronStreamWatcherFixture({
        updateState: vi.fn(async (_jobId: string, patch: Partial<CronJob["state"]>) => {
          if (patch.streamStatus === "starting") {
            markStarting();
            await new Promise<never>(() => {});
          }
        }),
      });

      void watchers.start(job());
      await starting;
      const shutdown = watchers.stopAll("shutdown");
      const shutdownFailure = expect(shutdown).rejects.toThrow("stream owner stop did not settle");

      expect(fake.supervisor.cancelScope).toHaveBeenCalledWith(
        "cron-stream:stream-job",
        "manual-cancel",
      );
      await vi.advanceTimersByTimeAsync(20_000);
      await shutdownFailure;
      expect(fake.spawn).not.toHaveBeenCalled();
    });

    it("holds shutdown open until every owner stop settles before surfacing a failure", async () => {
      const { promise: slowStopWrite, resolve: releaseSlowStop } = createDeferred();
      const { watchers } = createCronStreamWatcherFixture({
        updateState: vi.fn(async (jobId: string, patch: Partial<CronJob["state"]>) => {
          if (jobId === "slow-job" && patch.streamStatus === "stopped") {
            await slowStopWrite;
          }
        }),
        retireSource: vi.fn(async (jobId: string) => {
          if (jobId === "fail-job") {
            throw new Error("retirement write lost");
          }
          return undefined;
        }),
      });
      await watchers.start(job({ id: "slow-job" }));
      await watchers.start(job({ id: "fail-job" }));

      const shutdown = watchers.stopAll("shutdown");
      let settled = false;
      shutdown.catch(() => {
        settled = true;
      });
      const shutdownFailure = expect(shutdown).rejects.toThrow("retirement write lost");
      await settle();
      expect(settled).toBe(false);
      releaseSlowStop();
      await shutdownFailure;
      expect(settled).toBe(true);
    });

    it("discards a queued replacement start superseded by shutdown", async () => {
      let blockStops = false;
      const { promise: stopWrite, resolve: releaseStop } = createDeferred();
      const { promise: stopStarted, resolve: markStop } = createDeferred();
      const { fake, watchers } = createCronStreamWatcherFixture({
        updateState: vi.fn(async (_jobId: string, patch: Partial<CronJob["state"]>) => {
          if (blockStops && patch.streamStatus === "stopped") {
            markStop();
            await stopWrite;
          }
        }),
      });
      await watchers.start(job());
      blockStops = true;

      const replacement = watchers.start(
        job({ schedule: { kind: "stream", command: ["replacement"], batchMs: 50 } }),
      );
      await stopStarted;
      const shutdown = watchers.stopAll("shutdown");
      releaseStop();
      await Promise.all([replacement, shutdown]);

      expect(fake.spawn).toHaveBeenCalledOnce();
      expect(watchers.activeJobIds()).toEqual([]);
    });

    it("retains a late spawn handle until a later stop confirms its exit", async () => {
      vi.useFakeTimers();
      const { promise: spawned, resolve: resolveSpawn } = createDeferred<ManagedRun>();
      const { promise: wait, resolve: resolveWait } = createDeferred<RunExit>();
      const activity = { resultSettled: false, lastOutputAtMs: Date.now() };
      let cancelAttempts = 0;
      const run: ManagedRun = {
        activity,
        runId: "late-run",
        startedAtMs: Date.now(),
        cancel: vi.fn(() => {
          cancelAttempts += 1;
          if (cancelAttempts === 2) {
            activity.resultSettled = true;
            resolveWait(exitResult({ reason: "manual-cancel" }));
          }
        }),
        detachOutput: vi.fn(),
        wait: () => wait,
      };
      const supervisor = {
        ...fakeSupervisor().supervisor,
        spawn: vi.fn(async () => await spawned),
      } satisfies ProcessSupervisor;
      const { watchers } = createCronStreamWatcherFixture({
        getProcessSupervisor: () => supervisor,
      });

      const starting = watchers.start(job());
      await settle();
      const stopping = watchers.stop("stream-job", "shutdown");
      resolveSpawn(run);
      const startFailure = expect(starting).rejects.toThrow("stream source did not exit");
      await vi.advanceTimersByTimeAsync(10_000);

      await startFailure;
      await stopping;
      expect(run.cancel).toHaveBeenCalledTimes(2);
      expect(watchers.inspect("stream-job")).toMatchObject({
        state: "stopped",
        processAlive: false,
        restartTimerPending: false,
      });
    });

    it("cancels old backoff before starting an updated schedule", async () => {
      vi.useFakeTimers();
      const { fake, watchers } = createCronStreamWatcherFixture({
        minIntervalMs: 1,
        retryBackoffMs: [100],
      });
      await watchers.start(job());
      fake.exits[0]?.(exitResult());
      await settle();
      await settle();
      expect(watchers.inspect("stream-job")?.state).toBe("backoff");

      await watchers.start(
        job({ schedule: { kind: "stream", command: ["replacement"], batchMs: 50 } }),
      );
      expect(fake.spawn).toHaveBeenCalledTimes(2);
      expect(fake.inputs[1]).toMatchObject({ argv: ["replacement"] });
      await vi.advanceTimersByTimeAsync(200);
      expect(fake.spawn).toHaveBeenCalledTimes(2);
      await watchers.stopAll("shutdown");
    });

    it("replaces same-schedule owners when logical source identity changes", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
      const { fake, fireBatch, watchers } = createCronStreamWatcherFixture({
        minIntervalMs: 100,
      });
      await watchers.start(
        job({ state: { lastRunAtMs: 1_000, streamSourceIdentity: "source-a" } }),
      );
      fake.inputs[0]?.onStdout?.("old pending\n");
      await settle();
      await vi.advanceTimersByTimeAsync(50);
      await settle();

      await watchers.start(job({ state: { streamSourceIdentity: "source-b" } }));
      expect(fake.spawn).toHaveBeenCalledTimes(2);
      expect(watchers.inspect("stream-job")).toMatchObject({
        sourceIdentity: "source-b",
        droppedBatches: 1,
      });
      expect(fireBatch).not.toHaveBeenCalled();

      fake.inputs[1]?.onStdout?.("fresh\n");
      await settle();
      await vi.advanceTimersByTimeAsync(50);
      await settle();
      expect(fireBatch).toHaveBeenLastCalledWith(
        expect.any(Object),
        "fresh",
        expect.any(String),
        "source-b",
      );
      await watchers.stopAll("shutdown");
    });

    it("fences a stale reconcile that is overtaken by shutdown", async () => {
      const { promise: stopWrite, resolve: releaseStopWrite } = createDeferred();
      const { promise: stopWriteStarted, resolve: markStopWriteStarted } = createDeferred();
      const updateState = vi.fn(async (_jobId: string, patch: Partial<CronJob["state"]>) => {
        if (patch.streamStatus === "stopped") {
          markStopWriteStarted();
          await stopWrite;
        }
      });
      const { fake, watchers } = createCronStreamWatcherFixture({
        updateState,
      });
      await watchers.start(job({ id: "old-job" }));

      const staleReconcile = watchers.reconcile([job({ id: "new-job" })], true);
      await stopWriteStarted;
      const shutdown = watchers.stopAll("shutdown");
      releaseStopWrite();
      await Promise.all([staleReconcile, shutdown]);

      expect(fake.spawn).toHaveBeenCalledOnce();
      expect(watchers.activeJobIds()).toEqual([]);
      expect(watchers.inspect("new-job")).toBeUndefined();
    });

    it("lets a newer explicit start replace an owner being removed", async () => {
      const retireSource = vi.fn(async (_jobId: string, _scheduleKey: string, identity: string) => {
        return `${identity}:retired`;
      });
      const { fake, watchers } = createCronStreamWatcherFixture({
        retireSource,
      });
      await watchers.start(job());

      const removal = watchers.stop("stream-job", "removed");
      const replacement = watchers.start(job());
      await Promise.all([removal, replacement]);

      expect(fake.spawn).toHaveBeenCalledTimes(2);
      expect(watchers.inspect("stream-job")).toMatchObject({
        state: "running",
        processAlive: true,
        sourceIdentity: "source:stream-job",
      });
      expect(retireSource).toHaveBeenCalledTimes(1);
      await watchers.stopAll("shutdown");
    });

    it("retires logical source identity before waiting on an in-flight batch", async () => {
      vi.useFakeTimers();
      const { promise: payload, resolve: releasePayload } = createDeferred();
      const retireSource = vi.fn(async () => "source-retired");
      const { fake, watchers } = createCronStreamWatcherFixture({
        minIntervalMs: 1,
        retireSource,
        fireBatch: vi.fn(async () => {
          await payload;
          return "fired" as const;
        }),
      });
      await watchers.start(job());
      fake.inputs[0]?.onStdout?.("in flight\n");
      await settle();
      await vi.advanceTimersByTimeAsync(50);
      await settle();

      const stopping = watchers.stop("stream-job", "removed");
      await settle();
      expect(retireSource).toHaveBeenCalledWith(
        "stream-job",
        expect.any(String),
        "source:stream-job",
      );
      expect(watchers.inspect("stream-job")).toMatchObject({
        state: "stopping",
        sourceIdentity: "source-retired",
      });

      await vi.advanceTimersByTimeAsync(10_000);
      await stopping;
      releasePayload();
      await settle();
    });
  });
});

describe("resolveStreamStopReason", () => {
  it("selects trust-disabled when triggers are off, even if cron is also off", () => {
    expect(resolveStreamStopReason(job(), false, false)).toBe("trust-disabled");
  });

  it("selects the remediable cron-disabled when only global cron is off", () => {
    expect(resolveStreamStopReason(job(), false, true)).toBe("cron-disabled");
  });

  it("reports restart exhaustion for an enabled watcher", () => {
    expect(resolveStreamStopReason(job({ state: { streamRestartExhausted: true } }))).toBe(
      "restart-exhausted",
    );
  });

  it("uses disabled for a paused stream job and schedule-update for a non-stream job", () => {
    expect(resolveStreamStopReason(job({ enabled: false }))).toBe("disabled");
    expect(resolveStreamStopReason(job({ schedule: { kind: "every", everyMs: 1000 } }))).toBe(
      "schedule-update",
    );
  });
});
