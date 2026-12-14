import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createTestCronOperatorSource } from "./execution-context.test-support.js";
import {
  readCronRunRecordsForTests,
  readCronRunHistoryPageForTests,
} from "./run-history.test-support.js";
import { cronTestInput } from "./service.fixture-builders.test-support.js";
import { CronService, type CronEvent } from "./service.js";
import {
  createCronServiceWithStateForTest,
  setupCronServiceSuite,
} from "./service.test-harness.js";
import type { CronServiceDeps } from "./service/state.js";
import { MIN_REFIRE_GAP_MS } from "./service/timer-constants.js";
import { onTimer } from "./service/timer.test-support.js";
import { loadCronStore } from "./store.js";
import { decodeStoredCronJobConfig, stripJobRuntimeFields } from "./store/job-config-codec.js";
import { cronStoreKey } from "./store/key.js";
import { inspectActiveCronRunReceipt } from "./store/run-receipt-store.test-support.js";
import type { CronJobCreate, CronJobExecutionResult, CronRunOutcome } from "./types.js";

const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "cron-session-payload-",
  fakeTimers: false,
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

async function service(overrides: Partial<CronServiceDeps> = {}, now = Date.now()) {
  const { storePath } = await makeStorePath();
  const clock = createGatewaySchedulerClock(now);
  const scheduler = createTestGatewayScheduler(clock.clock);
  const events: CronEvent[] = [];
  const run = vi.fn(async (): Promise<CronJobExecutionResult> => ({
    status: "ok",
    executionStarted: true,
  }));
  const { cron, state } = createCronServiceWithStateForTest({
    storePath,
    scheduler,
    defaultAgentId: "main",
    cronEnabled: true,
    log: logger,
    enqueueSystemEvent: vi.fn(),
    runSessionEvent: run,
    runIsolatedAgentJob: run,
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  cleanups.push(async () => {
    cron.stop();
    await cron.waitForIdle();
    await scheduler.stop();
  });
  const tick = async (at: number) => {
    clock.setTime(at);
    await onTimer(state);
  };
  return { cron, storePath, scheduler, events, run, tick, clock };
}

const jobInput = (overrides: Partial<CronJobCreate> = {}) =>
  cronTestInput({
    agentId: "main",
    sessionTarget: "main",
    wakeMode: "now",
    delivery: { mode: "none" },
    ...overrides,
  });
const schedule = (kind: "at" | "every" | "cron", at: number): CronJobCreate["schedule"] =>
  kind === "at"
    ? { kind, at: new Date(at).toISOString() }
    : kind === "every"
      ? { kind, everyMs: 60_000 }
      : { kind, expr: "* * * * *", tz: "UTC", staggerMs: 0 };

describe("ordinary session agent turns", () => {
  it("keeps the original due time without an offer when the receiver already authorized this job", async () => {
    const profiles = await createOpenClawTestState({
      scenario: "minimal",
      prepareProfileCatalog: true,
    });
    cleanups.push(() => profiles.cleanup());
    const alice = ensureProfileForEmail("transfer-owner@example.test").id;
    const bob = ensureProfileForEmail("transfer-recipient@example.test").id;
    const { cron, storePath } = await service();
    await cron.start();
    const { snapshot } = createTestCronOperatorSource("agent:main:main").source;
    const job = await cron.add(jobInput({ enabled: true, sessionTarget: "isolated" }), {
      createdActor: { type: "human", source: "profile", id: alice },
      operatorSource: {
        version: 1,
        kind: "gateway",
        agentId: "main",
        sourceRunId: "recipient-issued",
        snapshot: { ...snapshot, profileId: bob },
      },
    });
    expect(job.operatorSource?.source.snapshot.profileId).toBe(bob);
    await cron.update(job.id, { ownerProfileId: bob });
    const saved = (await loadCronStore(storePath)).jobs.find((j) => j.id === job.id);
    expect(saved).toMatchObject({
      ownerProfileId: bob,
      enabled: true,
      schedule: job.schedule,
      state: { nextRunAtMs: job.state.nextRunAtMs },
    });
    expect(saved?.pendingOwnerProfileId).toBeUndefined();
    expect(saved?.operatorSource).toEqual(job.operatorSource);
    expect(saved?.ownerTransferPending).toBeUndefined();
    const oldWire = stripJobRuntimeFields({ ...job, useTransferredOwnerAccount: true });
    expect(oldWire.ownerTransferPending).toBe(true);
    expect(decodeStoredCronJobConfig(oldWire).ownerTransferPending).toBeUndefined();
    expect(
      decodeStoredCronJobConfig({ ...oldWire, useTransferredOwnerAccount: undefined })
        .ownerTransferPending,
    ).toBe(true);
  });
  it.each(["isolated", "main", "session:agent:main:project:inbox"] as const)(
    "requires fresh authority after a human transfer on %s, including a transfer back",
    async (sessionTarget) => {
      const profiles = await createOpenClawTestState({
        scenario: "minimal",
        prepareProfileCatalog: true,
      });
      cleanups.push(() => profiles.cleanup());
      const alice = ensureProfileForEmail("alice@example.test");
      const bob = ensureProfileForEmail("bob@example.test");
      const { cron, storePath, run } = await service();
      await cron.start();
      const job = await cron.add(jobInput({ enabled: false, sessionTarget }), {
        createdActor: { type: "human", source: "profile", id: alice.id },
      });
      for (const ownerProfileId of [bob.id, alice.id]) {
        await cron.update(job.id, { ownerProfileId });
        await cron.run(job.id, "force");
        expect(run).not.toHaveBeenCalled();
        expect(cron.getJob(job.id)?.state.lastError).toContain("fresh execution authority");
        expect(
          (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id),
        ).toMatchObject({
          ownerProfileId,
          ownerTransferPending: true,
          enabled: false,
        });
      }
      await cron.update(job.id, { name: "Still awaiting reauthorization" });
      await cron.run(job.id, "force");
      expect(run).not.toHaveBeenCalled();
      expect(
        (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id),
      ).toMatchObject({ ownerTransferPending: true });
      const { source } = createTestCronOperatorSource("agent:main:main");
      await cron.update(job.id, { description: "Timing-only edit" }, { operatorSource: source });
      await cron.run(job.id, "force");
      expect(run).not.toHaveBeenCalled();
      expect(
        (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id),
      ).toMatchObject({ ownerTransferPending: true });
      await cron.update(
        job.id,
        { enabled: true },
        { operatorSource: source, operatorSourceCaptured: true },
      );
      await cron.run(job.id, "force");
      expect(run).toHaveBeenCalledOnce();
      expect(
        (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id),
      ).not.toHaveProperty("ownerTransferPending");
    },
  );

  it.each(
    (["ok", "error"] as const).flatMap((status) =>
      (["main", "session:agent:main:project:inbox"] as const).map((sessionTarget) => ({
        status,
        sessionTarget,
      })),
    ),
  )(
    "keeps the durable run pending until $sessionTarget settles with $status",
    async ({ status, sessionTarget }) => {
      const entered = createDeferred();
      const settlement = createDeferred<CronRunOutcome>();
      const runSessionEvent = vi.fn(async () => {
        entered.resolve();
        return settlement.promise;
      });
      const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async () => ({
        status: "ok",
      }));
      const { cron, storePath, events } = await service({ runSessionEvent, runIsolatedAgentJob });
      let running: ReturnType<CronService["run"]> | undefined;
      try {
        await cron.start();
        const job = await cron.add(
          jobInput({
            name: "Check the project inbox",
            enabled: false,
            payload: { kind: "agentTurn", message: "Check urgent project items" },
            sessionTarget,
          }),
        );
        const history = () =>
          readCronRunHistoryPageForTests({ storeKey: cronStoreKey(storePath), jobId: job.id })
            .entries;
        running = cron.run(job.id, "force");
        await awaitGateBeforeSettlement(
          entered.promise,
          running,
          "Scheduled session run finished without entering runSessionEvent",
        );
        expect(runSessionEvent).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            job: expect.objectContaining({ id: job.id }),
            text: "Check urgent project items",
            abortSignal: expect.any(AbortSignal),
          }),
        );
        expect(runIsolatedAgentJob).not.toHaveBeenCalled();
        expect(
          (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id)?.state,
        ).toMatchObject({
          runningAtMs: expect.any(Number),
          runningReceiptId: expect.any(String),
        });
        expect(history()).toEqual([]);
        expect(events.filter((event) => event.action === "finished")).toEqual([]);

        settlement.resolve({
          status,
          ...(status === "error" ? { error: "provider unavailable" } : {}),
        });
        await expect(running).resolves.toMatchObject({ ok: true, ran: true });
        expect(history()).toMatchObject([{ status }]);
        expect(events.filter((event) => event.action === "finished")).toEqual([
          expect.objectContaining({
            status,
            completionStatus: status === "ok" ? "succeeded" : "failed",
          }),
        ]);
        expect(cron.getJob(job.id)?.state).toMatchObject({
          lastRunStatus: status,
          consecutiveErrors: status === "error" ? 1 : 0,
        });
      } finally {
        settlement.resolve({ status: "error", error: "fixture cleanup" });
        await running;
      }
    },
  );
});

describe("deferred wakes during scheduled and manual runs", () => {
  const at = (time: string) => Date.parse(`2026-12-${time}Z`);
  const hour = 3_600_000;
  const day = 24 * hour;
  const activeHours = { start: "09:00", end: "10:00", timezone: "UTC" };
  const notice = { mode: "next-heartbeat", text: "new notice" } as const;
  const ok = { status: "ok", executionStarted: true } as const;
  const timeout = {
    status: "error",
    error: "provider request timed out",
    errorClassification: { kind: "reason", reason: "timeout" },
    executionStarted: true,
  } as const;

  async function reminder(anchor: number, input: Partial<CronJobCreate>) {
    const defer = vi.fn<NonNullable<CronServiceDeps["deferSessionEvent"]>>(
      (_text, _job, _target, _assert, _cutoff, coalescing) => coalescing?.onOutcome("queued"),
    );
    const move = vi.fn<NonNullable<CronServiceDeps["rescheduleDeferredSessionEvents"]>>();
    const { cron, clock, run, tick } = await service(
      {
        resolveSessionEventTarget: () => ({ agentId: "main", sessionKey: "agent:main:main" }),
        deferSessionEvent: defer,
        rescheduleDeferredSessionEvents: move,
      },
      anchor - 60_000,
    );
    const job = await cron.add(
      jobInput({
        payload: { kind: "agentTurn", message: "Check the inbox" },
        ...input,
      }),
    );
    await cron.start();
    const current = () => expectDefined(cron.getJob(job.id), "saved reminder");
    const cutoffs = () => defer.mock.calls.map((call) => call[4]);
    async function duringRun(
      start: () => Promise<unknown>,
      check: () => Promise<void>,
      result: CronJobExecutionResult = ok,
    ) {
      const entered = createDeferred();
      const release = createDeferred();
      run.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return result;
      });
      const running = start();
      try {
        await awaitGateBeforeSettlement(entered.promise, running, "Reminder did not start");
        await check();
      } finally {
        release.resolve();
        await running;
      }
    }
    return { cron, clock, run, tick, job, current, cutoffs, move, duringRun };
  }

  it.each([
    ["cron", "before"],
    ["every", "before"],
    ["cron", "during"],
  ] as const)("keeps a paced %s eligible after editing hours %s its run", async (kind, timing) => {
    const anchor = at("09T08:00");
    const { cron, clock, run, tick, job, current, cutoffs, duringRun } = await reminder(anchor, {
      schedule:
        kind === "cron"
          ? { kind, expr: "0 9 * * *", tz: "UTC", staggerMs: 300_000 }
          : { kind, everyMs: 12 * hour, anchorMs: anchor },
      pacing: { min: "1m", max: "26h" },
      activeHours: { ...activeHours, start: "08:00" },
    });
    if (kind === "cron") {
      expect(job.schedule).toMatchObject({ staggerMs: 300_000 });
    }
    const first = expectDefined(job.state.nextRunAtMs, "first reminder");
    const minute = new Date(first).getUTCMinutes() === 0 ? 2 : 0;
    const paced = at("10T09:00:30") + minute * 60_000;
    const started = kind === "every" ? paced + 30_000 : paced;
    const next = timing === "during" ? at("10T09:15") : started + day;
    run.mockResolvedValueOnce({ ...ok, nextCheck: { delayMs: paced - first } });
    await tick(first);
    expect(current().state.pacedNextRunAtMs).toBe(paced);
    clock.setTime(first + 60_000);
    if (timing === "before") {
      await cron.update(job.id, {
        activeHours:
          kind === "every"
            ? activeHours
            : {
                start: minute === 0 ? "09:00" : "09:02",
                end: minute === 0 ? "09:01" : "09:03",
                timezone: "UTC",
              },
      });
    }
    expect(current().state.nextRunAtMs).toBe(paced);
    if (kind === "every") {
      run.mockResolvedValueOnce(timeout);
      await tick(paced);
      expect(current().state).toMatchObject({ consecutiveErrors: 1, nextRunAtMs: started });
    }
    await duringRun(
      () => tick(started),
      async () => {
        if (timing === "during") {
          clock.setTime(at("10T09:10"));
          await cron.update(job.id, {
            activeHours: { start: "09:10", end: "09:20", timezone: "UTC" },
          });
        }
        clock.setTime(timing === "during" ? at("10T09:11") : started + 1_000);
        expect(await cron.wake(notice)).toEqual({ ok: true });
      },
      { ...ok, nextCheck: { delayMs: timing === "during" ? 240_000 : day - 1_000 } },
    );
    expect(current().state.nextRunAtMs).toBe(next);
    await tick(next);
    expect(run).toHaveBeenCalledTimes(kind === "every" ? 4 : 3);
    expect(current().state.lastRunAtMs).toBe(next);
    expect(cutoffs()).toHaveLength(1);
    expect(cutoffs()[0]).toBeGreaterThan(started);
    expect(cutoffs()[0]).toBeLessThanOrEqual(next);
  });

  async function recoveringReminder() {
    const anchorMs = at("11T09:00");
    const fixture = await reminder(anchorMs, {
      schedule: { kind: "every", everyMs: hour, anchorMs },
      activeHours: { ...activeHours, end: "17:00" },
    });
    fixture.run.mockResolvedValueOnce({
      status: "error",
      error: "429 rate limited",
      provider: "openai",
      rateLimitResetAt: at("11T15:30"),
      executionStarted: true,
    });
    await fixture.tick(anchorMs);
    expect(fixture.current().state).toMatchObject({
      consecutiveErrors: 1,
      nextRunAtMs: at("11T16:00"),
    });
    fixture.clock.setTime(at("11T09:02"));
    return fixture;
  }

  it("refuses a wake whose cutoff changes during target capture", async () => {
    const { cron, clock, job, current, cutoffs, tick, run } = await recoveringReminder();
    await expect(
      cron.wake({
        ...notice,
        captureWakeTarget: async (agentId, sessionKey) => {
          clock.setTime(at("11T09:05"));
          await cron.run(job.id, "force");
          return {
            agentId,
            sessionKey,
            sessionId: "capture-fixture",
            generation: "capture-fixture",
          };
        },
      }),
    ).rejects.toThrow("Scheduled wake receiver changed during admission");
    expect(cutoffs()).toEqual([]);
    expect(current().state.nextRunAtMs).toBe(at("11T10:00"));
    await tick(at("11T10:00"));
    expect(run).toHaveBeenCalledTimes(3);
    expect(current().state.lastRunAtMs).toBe(at("11T10:00"));
  });

  it("reschedules notices accepted before and during manual recovery", async () => {
    const { cron, clock, job, current, cutoffs, move, duringRun, tick, run } =
      await recoveringReminder();
    expect(await cron.wake(notice)).toEqual({ ok: true });
    clock.setTime(at("11T09:05"));
    await duringRun(
      () => cron.run(job.id, "force"),
      async () => {
        clock.setTime(at("11T09:06"));
        expect(await cron.wake({ ...notice, text: "second notice" })).toEqual({ ok: true });
      },
    );
    const next = at("11T10:00");
    const old = at("11T16:00");
    expect(cutoffs()).toEqual([old, old]);
    expect(move).toHaveBeenCalledExactlyOnceWith(job.id, old, next);
    expect(current().state.nextRunAtMs).toBe(next);
    await tick(next);
    expect(run).toHaveBeenCalledTimes(3);
    expect(current().state.lastRunAtMs).toBe(next);
  });

  it("does not repeat a skipped retry during manual recovery", async () => {
    const anchorMs = at("11T08:59");
    const { cron, clock, job, current, cutoffs, duringRun, tick, run } = await reminder(anchorMs, {
      schedule: { kind: "every", everyMs: 12 * hour, anchorMs },
      activeHours: { ...activeHours, end: "20:59" },
    });
    for (const time of ["11T20:53:40", "11T20:54:10", "11T20:55:10"]) {
      run.mockResolvedValueOnce(timeout);
      await tick(at(time));
    }
    expect(current().state.nextRunAtMs).toBe(at("11T21:00:10"));
    clock.setTime(at("11T20:56"));
    await duringRun(
      () => cron.run(job.id, "force"),
      async () => {
        const result = await cron.deferHookWake({
          hookAction: "wake",
          agentId: "main",
          text: notice.text,
          commitGuard: () => {},
        });
        expect(result).toMatchObject({ ok: false });
        expect(cutoffs()).toEqual([]);
        clock.setTime(at("11T20:57"));
      },
    );
    expect(current().state.nextRunAtMs).toBe(at("11T20:59"));
  });

  it("keeps a paced interval notice eligible for the next actual run", async () => {
    const anchorMs = at("09T09:10");
    const previous = at("10T09:07");
    const started = at("11T09:05");
    const next = started + day;
    const { cron, clock, tick, run, current, cutoffs, duringRun } = await reminder(anchorMs, {
      schedule: { kind: "every", everyMs: day, anchorMs },
      pacing: { min: "1m", max: "24h" },
      activeHours,
    });
    for (const [start, following] of [
      [anchorMs, previous],
      [previous, started],
    ] as const) {
      run.mockResolvedValueOnce({ ...ok, nextCheck: { delayMs: following - start } });
      await tick(start);
      expect(current().state).toMatchObject({
        lastRunAtMs: start,
        lastRunStatus: "ok",
        nextRunAtMs: following,
        pacedNextRunAtMs: following,
      });
    }
    await duringRun(
      () => tick(started),
      async () => {
        clock.setTime(at("11T09:11"));
        expect(await cron.wake(notice)).toEqual({ ok: true });
      },
    );
    expect(current().state.nextRunAtMs).toBe(next);
    await tick(next);
    expect(run).toHaveBeenCalledTimes(4);
    expect(current().state.lastRunAtMs).toBe(next);
    expect(cutoffs()).toHaveLength(1);
    expect(cutoffs()[0]).toBeGreaterThan(started);
    expect(cutoffs()[0]).toBeLessThanOrEqual(next);
  });

  it.each([
    ["ordinary", "11T08:59", "11T09:01", "11T21:01"],
    ["recovery", "10T09:00", "11T09:05", "12T09:00"],
    ["unreachable-recovery", "10T08:00", "11T09:10", "12T08:00"],
  ] as const)(
    "defers only to reachable occurrences after delayed %s",
    async (scenario, anchor, start, next) => {
      const anchorMs = at(anchor);
      const started = at(start);
      const recovery = scenario !== "ordinary";
      const unreachable = scenario === "unreachable-recovery";
      const { cron, clock, run, tick, current, cutoffs, duringRun } = await reminder(anchorMs, {
        schedule: { kind: "every", everyMs: recovery ? day : 12 * hour, anchorMs },
        activeHours,
      });
      if (recovery) {
        run.mockResolvedValueOnce(
          unreachable
            ? timeout
            : { status: "error", error: "provider unavailable", executionStarted: true },
        );
        await tick(unreachable ? at("11T09:05") : anchorMs);
        expect(current().state.consecutiveErrors).toBe(1);
        if (unreachable) {
          expect(current().state.nextRunAtMs).toBeLessThanOrEqual(started);
        }
      }
      await duringRun(
        () => tick(started),
        async () => {
          clock.setTime(started + 60_000);
          expect(await cron.wake(notice)).toMatchObject({ ok: !unreachable });
          expect(cutoffs()).toEqual(unreachable ? [] : [at(recovery ? next : "11T20:59")]);
        },
      );
      expect(current().state.nextRunAtMs).toBe(at(next));
    },
  );

  it.each(["at", "cron"] as const)(
    "keeps an overdue edited %s eligible for a later notice",
    async (kind) => {
      const started = at("11T09:00");
      const replacement = at("11T09:02");
      const { cron, clock, job, run, tick, current, cutoffs, duringRun } = await reminder(started, {
        schedule:
          kind === "at"
            ? schedule(kind, started)
            : { kind, expr: "0 9 * * *", tz: "UTC", staggerMs: 0 },
        deleteAfterRun: false,
      });
      await duringRun(
        () => tick(started),
        async () => {
          clock.setTime(at("11T09:01"));
          await cron.update(job.id, {
            schedule:
              kind === "at"
                ? schedule(kind, replacement)
                : { kind, expr: "2 9 * * *", tz: "UTC", staggerMs: 0 },
          });
          expect(current().state).toMatchObject({ runningAtMs: started, nextRunAtMs: replacement });
          clock.setTime(at("11T09:03"));
          expect(await cron.wake(notice)).toEqual({ ok: true });
        },
      );
      expect(current()).toMatchObject({ enabled: true, state: { nextRunAtMs: replacement } });
      await tick(at("11T09:03"));
      expect(run).toHaveBeenCalledTimes(2);
      expect(current().enabled).toBe(kind === "cron");
      expect(cutoffs()).toEqual([replacement]);
    },
  );
});

describe("unstarted scheduled admission", () => {
  it("records the skipped manual request without consuming the one-shot", async () => {
    const { cron, storePath, scheduler } = await service();
    const dueAt = scheduler.now() + 3_600_000;
    const job = await cron.add(
      jobInput({
        schedule: schedule("at", dueAt),
        activeHours: { start: "00:00", end: "00:00", timezone: "UTC" },
        payload: { kind: "systemEvent", text: "probe" },
      }),
    );
    await cron.start();
    const request = await cron.enqueueRun(job.id, "force");
    if (!("runId" in request)) {
      throw new Error("Expected a queued manual run");
    }
    await cron.waitForManualRun(request.runId, 5_000);
    expect(
      readCronRunHistoryPageForTests({
        storeKey: cronStoreKey(storePath),
        jobId: job.id,
        runId: request.runId,
      }).entries,
    ).toMatchObject([{ runId: request.runId, status: "skipped" }]);
    expect(cron.getJob(job.id)).toMatchObject({ enabled: true, state: { nextRunAtMs: dueAt } });
  });

  it("runs the scheduled one-shot on time after a busy manual skip", async () => {
    const dueAt = Date.parse("2026-10-20T16:59:50Z");
    let idle = false;
    const { cron, run, tick } = await service({ isExecutionIdle: () => idle }, dueAt - 5_000);
    const job = await cron.add(
      jobInput({
        schedule: schedule("at", dueAt),
        activeHours: { start: "09:00", end: "17:00", timezone: "UTC" },
        idleOnly: true,
        payload: { kind: "systemEvent", text: "Reminder" },
      }),
    );
    await cron.start();
    await cron.run(job.id, "force");
    expect(run).not.toHaveBeenCalled();
    idle = true;
    expect((await cron.status()).nextWakeAtMs).toBe(dueAt);
    await tick(dueAt);
    expect(run).toHaveBeenCalledOnce();
  });

  it("runs a waiting one-shot before its window closes when idle-only is turned off", async () => {
    const dueAt = Date.parse("2026-10-20T16:59:50Z");
    const { cron, run, tick } = await service({ isExecutionIdle: () => false }, dueAt - 1_000);
    const job = await cron.add(
      jobInput({
        schedule: schedule("at", dueAt),
        activeHours: { start: "16:59", end: "17:00", timezone: "UTC" },
        idleOnly: true,
        payload: { kind: "systemEvent", text: "Reminder" },
      }),
    );
    await cron.start();
    await tick(dueAt);
    expect(run).not.toHaveBeenCalled();

    await cron.update(job.id, { idleOnly: false });
    await tick(dueAt + MIN_REFIRE_GAP_MS);
    expect(run).toHaveBeenCalledOnce();
  });

  it("runs a deferred one-shot in its edited active window", async () => {
    const dueAt = Date.parse("2026-10-20T09:55:00Z");
    const { cron, run, tick } = await service({}, dueAt - 60_000);
    const job = await cron.add(
      jobInput({
        schedule: schedule("at", dueAt),
        deleteAfterRun: false,
        activeHours: { start: "00:00", end: "00:00", timezone: "UTC" },
        payload: { kind: "systemEvent", text: "Run in the edited window" },
      }),
    );
    await cron.start();
    await tick(dueAt);
    await tick((await cron.status()).nextWakeAtMs!);
    await tick((await cron.status()).nextWakeAtMs!);
    const opensAt = dueAt + 120_000;
    expect((await cron.status()).nextWakeAtMs).toBeGreaterThan(opensAt + 60_000);

    await cron.update(job.id, { activeHours: { start: "09:57", end: "09:58", timezone: "UTC" } });
    await tick(opensAt);
    expect(run).toHaveBeenCalledOnce();
    expect(readCronRunRecordsForTests(job.id)).toHaveLength(1);
    expect(cron.getJob(job.id)?.enabled).toBe(false);
  });

  it.each(["at", "every", "cron"] as const)(
    "retains only one-shot occurrences outside active hours (%s)",
    async (scheduleKind) => {
      const { cron, storePath, run, events, tick, scheduler } = await service(
        { resolveUserTimezone: () => "America/New_York" },
        Date.parse("2026-10-20T09:54:00Z"),
      );
      const job = await cron.add(
        jobInput({
          name: `Active hours ${scheduleKind}`,
          deleteAfterRun: false,
          schedule: schedule(scheduleKind, Date.parse("2026-10-20T09:55:00Z")),
          activeHours: { start: "06:00", end: "06:01", timezone: "user" },
          payload: { kind: "agentTurn", message: "Run inside active hours" },
        }),
      );
      await cron.start();
      const dueAt = cron.getJob(job.id)!.state.nextRunAtMs!;
      await tick(dueAt);
      const waiting = (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id)!;
      expect(run).not.toHaveBeenCalled();
      expect(waiting.enabled).toBe(true);
      if (scheduleKind === "at") {
        expect(waiting.state.nextRunAtMs).toBe(dueAt);
        expect(waiting.state.lastRunStatus).toBeUndefined();
        expect(events.filter((event) => event.action === "finished")).toEqual([]);
      } else {
        expect(waiting.state.nextRunAtMs).toBeGreaterThan(dueAt);
        expect(waiting.state.lastRunStatus).toBe("skipped");
      }
      expect(readCronRunRecordsForTests(job.id)).toEqual([]);
      expect(waiting.state.runningReceiptId).toBeUndefined();
      expect(inspectActiveCronRunReceipt({ storePath, jobId: job.id })).toBeUndefined();

      const opensAt = Date.parse("2026-10-20T10:00:00Z");
      if (scheduleKind === "at") {
        while (scheduler.now() < opensAt) {
          const nextWake = (await cron.status()).nextWakeAtMs!;
          expect(nextWake).toBeGreaterThan(scheduler.now());
          expect(nextWake).toBeLessThanOrEqual(opensAt);
          await tick(nextWake);
        }
      } else {
        await tick(opensAt);
      }
      expect(run).toHaveBeenCalledOnce();
      expect(cron.getJob(job.id)!.state.lastRunStatus).toBe("ok");
      expect(readCronRunRecordsForTests(job.id)).toMatchObject([{ status: "succeeded" }]);
      if (scheduleKind === "at") {
        expect(cron.getJob(job.id)!.enabled).toBe(false);
        expect(cron.getJob(job.id)!.state.nextRunAtMs).toBeUndefined();
      }
      await tick(scheduler.now() + MIN_REFIRE_GAP_MS);
      expect(run).toHaveBeenCalledOnce();
    },
  );

  it.each(
    (["at", "every", "cron"] as const).flatMap((scheduleKind) =>
      (["preflight", "session", "isolated"] as const).map((boundary) => ({
        scheduleKind,
        boundary,
      })),
    ),
  )(
    "retains a busy $scheduleKind occurrence at $boundary without completion delivery",
    async ({ scheduleKind, boundary }) => {
      let busy = true;
      const run = vi.fn(async (): Promise<CronJobExecutionResult> =>
        busy
          ? {
              status: "skipped",
              admissionDeferred: true,
              executionStarted: false,
              summary: "Admission deferred",
            }
          : { status: "ok", executionStarted: true, summary: "Check completed" },
      );
      const sendWebhook = vi.fn(async () => ({ status: "delivered" as const }));
      const { cron, storePath, scheduler, events, tick } = await service({
        isExecutionIdle: () => boundary !== "preflight" || !busy,
        runSessionEvent: run,
        runIsolatedAgentJob: run,
        sendCronWebhook: sendWebhook,
      });
      const previousRunAt = scheduler.now() - 120_000;
      const job = await cron.add(
        jobInput({
          name: `Idle ${scheduleKind} ${boundary}`,
          deleteAfterRun: false,
          schedule: schedule(scheduleKind, scheduler.now() + 1_000),
          idleOnly: true,
          payload: { kind: "agentTurn", message: "Check once idle" },
          sessionTarget: boundary === "isolated" ? "isolated" : "main",
          delivery: { mode: "webhook", to: "https://example.invalid/completed" },
          state: {
            lastRunAtMs: previousRunAt,
            lastRunStatus: "error",
            lastError: "Previous failure",
            consecutiveErrors: 1,
          },
        }),
      );
      await cron.start();
      const dueAt = cron.getJob(job.id)!.state.nextRunAtMs!;
      await tick(dueAt);
      const retained = (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id)!;
      expect(retained).toMatchObject({
        enabled: true,
        state: {
          nextRunAtMs: dueAt,
          lastRunAtMs: previousRunAt,
          lastRunStatus: "error",
          lastError: "Previous failure",
          consecutiveErrors: 1,
        },
      });
      expect(retained.state.runningAtMs).toBeUndefined();
      expect(retained.state.runningReceiptId).toBeUndefined();
      expect(retained.state.queuedAtMs).toBeUndefined();
      expect(inspectActiveCronRunReceipt({ storePath, jobId: job.id })).toBeUndefined();
      expect(readCronRunRecordsForTests(job.id)).toEqual([]);
      expect(events.filter((event) => event.action === "finished")).toEqual([]);
      expect(sendWebhook).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledTimes(boundary === "preflight" ? 0 : 1);
      expect(retained.state.admissionDeferred).toMatchObject({
        sinceMs: dueAt,
        attempts: 1,
        retryAtMs: dueAt + 30_000,
      });
      expect(retained.state.admissionDeferred?.reason).toBeTruthy();
      expect(
        events.findLast((event) => event.action === "scheduled")?.job?.state.admissionDeferred,
      ).toEqual(retained.state.admissionDeferred);
      expect((await cron.status()).nextWakeAtMs).toBe(dueAt + 30_000);
      await tick(dueAt + 2_000);
      expect(run).toHaveBeenCalledTimes(boundary === "preflight" ? 0 : 1);
      busy = false;
      await tick(dueAt + 30_000);
      expect(run).toHaveBeenCalledTimes(boundary === "preflight" ? 1 : 2);
      expect(sendWebhook).toHaveBeenCalledOnce();
      expect(readCronRunRecordsForTests(job.id)).toHaveLength(1);
      const completed = cron.getJob(job.id)!;
      expect(completed.state.lastRunStatus).toBe("ok");
      expect(completed.state.admissionDeferred).toBeUndefined();
      if (scheduleKind === "at") {
        expect(completed.enabled).toBe(false);
        expect(completed.state.nextRunAtMs).toBeUndefined();
      } else {
        expect(completed.state.nextRunAtMs).toBeGreaterThan(scheduler.now());
      }
    },
  );

  it.each(["execution", "delivery", "trigger"] as const)(
    "does not replay an occurrence after %s began",
    async (effect) => {
      const result: CronJobExecutionResult = {
        status: "skipped",
        admissionDeferred: true,
        executionStarted: effect === "execution",
        deliveryAttempted: effect === "delivery",
        summary: "Already spent occurrence",
      };
      const run = vi.fn(async () => result);
      const evaluate = vi.fn(async () => ({ kind: "evaluated" as const, fire: true }));
      const { cron, tick } = await service({
        runSessionEvent: run,
        runIsolatedAgentJob: run,
        evaluateCronTrigger: evaluate,
      });
      const job = await cron.add(
        jobInput({
          name: `Retain ${effect} evidence`,
          ...(effect === "trigger" ? { trigger: { script: "json({fire:true})" } } : {}),
          payload: { kind: "agentTurn", message: "Do not replay started work" },
        }),
      );
      const dueAt = cron.getJob(job.id)!.state.nextRunAtMs!;
      await cron.start();
      await tick(dueAt);
      const settled = cron.getJob(job.id)!;
      expect(settled.state.lastRunStatus).toBe("skipped");
      expect(settled.state.nextRunAtMs).toBeGreaterThan(dueAt);
      expect(readCronRunRecordsForTests(job.id)).toHaveLength(1);
      expect(run).toHaveBeenCalledOnce();
      expect(evaluate).toHaveBeenCalledTimes(effect === "trigger" ? 1 : 0);
    },
  );
});
