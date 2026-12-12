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
import { resolveCronOperatorExecutionRevision } from "./service/jobs-tool-policy.js";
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
  return { cron, storePath, scheduler, events, run, tick };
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
  it("binds a transferred job's parent without accepting it for the recipient", async () => {
    const profiles = await createOpenClawTestState({
      scenario: "minimal",
      prepareProfileCatalog: true,
    });
    cleanups.push(() => profiles.cleanup());
    const alice = ensureProfileForEmail("bind-owner@example.test").id;
    const bob = ensureProfileForEmail("bind-recipient@example.test").id;
    const parent = "agent:main:project:handoff";
    const { cron, run } = await service();
    await cron.start();
    const job = await cron.add(
      jobInput({
        enabled: false,
        sessionTarget: "isolated",
        owner: { agentId: "main", sessionKey: parent, accountId: "default" },
      }),
      {
        createdActor: { type: "human", source: "profile", id: alice },
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: parent,
          ownerAccountId: "default",
        },
      },
    );
    await cron.update(job.id, { ownerProfileId: bob });
    const held = expectDefined(await cron.readJob(job.id), "transferred job");
    const template = createTestCronOperatorSource(parent).source;
    const source = { ...template, snapshot: { ...template.snapshot, profileId: alice } };
    const sourceConversation = {
      sessionKey: parent,
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
    };
    await cron.update(
      job.id,
      {},
      {
        bindSourceConversation: sourceConversation,
        operatorSource: source,
        operatorSourceCaptured: true,
        operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
          ...held,
          sourceConversation,
        }),
      },
    );
    const bound = expectDefined(await cron.readJob(job.id), "bound transferred job");
    expect(bound).toMatchObject({
      ownerProfileId: bob,
      enabled: false,
      ownerTransferPending: true,
      sourceConversation,
    });
    await cron.run(job.id, "force");
    expect(run).not.toHaveBeenCalled();
    const recipient = {
      version: 1 as const,
      kind: "gateway" as const,
      agentId: "main",
      sourceRunId: "recipient-reauthorizes",
      snapshot: { ...template.snapshot, profileId: bob },
    };
    await cron.update(
      job.id,
      { enabled: true },
      {
        operatorSource: recipient,
        operatorSourceCaptured: true,
        operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(
          expectDefined(await cron.readJob(job.id), "held job"),
        ),
      },
    );
    expect(await cron.readJob(job.id)).toMatchObject({
      ownerProfileId: bob,
      enabled: true,
      operatorSource: { source: recipient },
    });
    expect((await cron.readJob(job.id))?.ownerTransferPending).toBeUndefined();
  });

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
    // The receiver, not the outgoing manager, is the already-recorded execution principal.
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
    // Old transfer-aware readers see a hold instead of using a former owner’s session account.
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
      // An ordinary edit carries no operator source and keeps the hold.
      await cron.update(job.id, { name: "Still awaiting reauthorization" });
      await cron.run(job.id, "force");
      expect(run).not.toHaveBeenCalled();
      expect(
        (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id),
      ).toMatchObject({ ownerTransferPending: true });
      // A kept or retained source (a timing edit that is not a fresh capture) keeps the hold.
      const originalSource = createTestCronOperatorSource("agent:main:main").source;
      const source = {
        ...originalSource,
        snapshot: { ...originalSource.snapshot, profileId: alice.id },
      };
      await cron.update(job.id, { description: "Timing-only edit" }, { operatorSource: source });
      await cron.run(job.id, "force");
      expect(run).not.toHaveBeenCalled();
      expect(
        (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id),
      ).toMatchObject({ ownerTransferPending: true });
      await cron.update(
        job.id,
        { enabled: false },
        {
          sourceConversation: { sessionKey: "agent:main:replacement", sessionId: "reset" },
          operatorSource: source,
          operatorSourceCaptured: true,
          operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(
            cron.getJob(job.id)!,
          ),
        },
      );
      expect(cron.getJob(job.id)).toMatchObject({ ownerTransferPending: true });
      expect(cron.getJob(job.id)?.sourceConversation).toBeUndefined();
      // The reauthorizing enable captures a fresh operator source and releases the job.
      await cron.update(
        job.id,
        { enabled: true },
        {
          operatorSource: source,
          operatorSourceCaptured: true,
          operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(
            cron.getJob(job.id)!,
          ),
        },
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
      // A trigger's first occurrence is due at the save, so read it before startup can run it.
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
