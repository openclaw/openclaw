import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { operatorRecoverySnapshotFixture } from "../gateway/server/client-fixtures.test-support.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { readCronRunHistoryPageForTests } from "./run-history.test-support.js";
import type { CronEvent } from "./service.js";
import { CronService } from "./service.js";
import {
  createCronServiceWithStateForTest,
  setupCronServiceSuite,
  writeCronStoreSnapshot,
} from "./service.test-harness.js";
import { resolveCronOperatorExecutionRevision } from "./service/jobs-tool-policy.js";
import { mergeCronPayload } from "./service/payload-merge.js";
import { createCronRunHandle, finishCronRun } from "./service/run-history.js";
import { waitForCronRunQueue } from "./service/run-queue.js";
import { captureCronSchedulerWakeForTest } from "./service/scheduler-actor.test-support.js";
import {
  createCronServiceState,
  type CronAddOptions,
  type CronServiceDeps,
} from "./service/state.js";
import { isRunnableJob } from "./service/timer-runnable.js";
import { loadCronStore } from "./store.js";
import { cronStoreKey } from "./store/key.js";
import { inspectActiveCronRunReceipt } from "./store/run-receipt-store.test-support.js";
import type { CronJobCreate, CronJobPatch, CronRunOutcome } from "./types.js";

const { logger, makeStorePath } = setupCronServiceSuite({ prefix: "cron-trigger-eval-" });

type Evaluator = NonNullable<CronServiceDeps["evaluateCronTrigger"]>;
type CronEventContext = Parameters<NonNullable<CronServiceDeps["onEvent"]>>[1];

function evaluated(fire: boolean, extra: { state?: unknown; message?: string } = {}) {
  return { kind: "evaluated" as const, fire, ...extra };
}

function watcher(overrides: Partial<CronJobCreate> = {}): CronJobCreate {
  return {
    name: "watcher",
    enabled: true,
    schedule: { kind: "cron", expr: "* * * * * *", staggerMs: 0 },
    trigger: { script: "json({ fire: false })" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "base message" },
    ...overrides,
  };
}

function mainWatcher(name: string, overrides: Partial<CronJobCreate> = {}): CronJobCreate {
  return watcher({
    name,
    schedule: { kind: "cron", expr: "* * * * * *", tz: "UTC", staggerMs: 0 },
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    payload: { kind: "systemEvent", text: name },
    ...overrides,
  });
}

const readHistory = (storePath: string, jobId: string) =>
  readCronRunHistoryPageForTests({ storeKey: cronStoreKey(storePath), jobId }).entries;
const readStoredJob = async (storePath: string, jobId: string) =>
  (await loadCronStore(storePath)).jobs.find((job) => job.id === jobId);
function expectUnevaluated(job: ReturnType<CronService["getJob"]>) {
  expect([
    job?.state.lastTriggerEvalAtMs,
    job?.state.lastTriggerFireAtMs,
    job?.state.triggerEvalCount,
  ]).toEqual([undefined, undefined, undefined]);
}

async function createHarness(
  params: {
    evaluateCronTrigger?: Evaluator;
    runIsolatedAgentJob?: CronServiceDeps["runIsolatedAgentJob"];
    runCommandJob?: CronServiceDeps["runCommandJob"];
    runScriptJob?: CronServiceDeps["runScriptJob"];
    sendCronWebhook?: CronServiceDeps["sendCronWebhook"];
    sendCronFailureAlert?: CronServiceDeps["sendCronFailureAlert"];
    cronConfig?: CronServiceDeps["cronConfig"];
    storePath?: string;
  } = {},
) {
  const storePath = params.storePath ?? (await makeStorePath()).storePath;
  const events: CronEvent[] = [];
  const eventContexts: Array<CronEventContext | undefined> = [];
  const enqueueSystemEvent = vi.fn();
  const runSessionEvent = vi.fn<NonNullable<CronServiceDeps["runSessionEvent"]>>(async () => ({
    status: "ok",
  }));
  const runIsolatedAgentJob =
    params.runIsolatedAgentJob ?? vi.fn(async () => ({ status: "ok" as const }));
  const deps: CronServiceDeps = {
    scheduler: createTestGatewayScheduler(),
    nowMs: () => Date.now(),
    storePath,
    cronEnabled: true,
    log: logger,
    cronConfig: { triggers: { enabled: true } },
    enqueueSystemEvent,
    runSessionEvent,
    runIsolatedAgentJob,
    ...params,
    onEvent: (event, context) => {
      events.push(structuredClone(event));
      eventContexts.push(context ? structuredClone(context) : undefined);
    },
  };
  const beforeStop: Array<() => Promise<unknown>> = [];
  const h = {
    cron: new CronService(deps),
    deps,
    enqueueSystemEvent,
    runSessionEvent,
    eventContexts,
    events,
    runIsolatedAgentJob,
    storePath,
    beforeStop,
    restart: async (at = Date.now()) => {
      h.cron.stop();
      vi.setSystemTime(at);
      h.cron = new CronService(deps);
      await h.cron.start();
    },
  };
  activeHarnesses.add(h);
  await h.cron.start();
  return h;
}

type Harness = Awaited<ReturnType<typeof createHarness>>;
const activeHarnesses = new Set<Harness>();
function installHarnessCleanup() {
  afterEach(async () => {
    for (const h of activeHarnesses) {
      try {
        for (const finish of h.beforeStop) {
          await finish();
        }
      } finally {
        h.cron.stop();
        activeHarnesses.delete(h);
      }
    }
  });
}

function expectScheduled(h: Harness, jobId: string, nextRunAtMs: number | undefined) {
  expect(h.events.at(-1)).toMatchObject({
    jobId,
    action: "scheduled",
    nextRunAtMs,
    job: { state: { nextRunAtMs } },
  });
}

async function runWhenDue(cron: CronService, jobId: string) {
  const nextRunAtMs = cron.getJob(jobId)?.state.nextRunAtMs;
  if (nextRunAtMs === undefined) {
    throw new Error("test job has no next run");
  }
  vi.setSystemTime(nextRunAtMs);
  return cron.run(jobId, "due");
}

function rejectCronRowWrite(jobId: string) {
  const database = openOpenClawStateDatabase().db;
  database.exec(`
    CREATE TRIGGER reject_watcher_row
    BEFORE UPDATE ON cron_jobs
    WHEN NEW.job_id = '${jobId.replaceAll("'", "''")}'
    BEGIN
      SELECT RAISE(ABORT, 'watcher row unavailable');
    END;
  `);
  return () => database.exec("DROP TRIGGER IF EXISTS reject_watcher_row");
}

async function expectRejectedWrite(jobId: string, write: () => Promise<unknown>) {
  const allowWrites = rejectCronRowWrite(jobId);
  try {
    await expect(write()).rejects.toThrow("watcher row unavailable");
  } finally {
    allowWrites();
  }
}

async function finishWatcherRun(
  params: Awaited<ReturnType<typeof pendingWatcher>> & {
    recover: boolean;
    editAfterTask?: () => Promise<void>;
  },
) {
  const { h, jobId } = params;
  if (!params.recover) {
    params.complete();
    expect(await params.run).toEqual({ ok: true, ran: true });
    return;
  }
  const receipt = inspectActiveCronRunReceipt({ storePath: h.storePath, jobId });
  if (!receipt) {
    throw new Error("expected an active watcher receipt");
  }
  await expectRejectedWrite(jobId, () => {
    params.complete();
    return params.run;
  });

  const job = h.cron.getJob(jobId)!;
  const historyState = createCronServiceState(h.deps);
  await finishCronRun(historyState, {
    taskRunId: createCronRunHandle({
      state: historyState,
      job,
      startedAt: receipt.startedAtMs,
      runReceipt: receipt,
    }).runId,
    job,
    event: {
      jobId,
      action: "finished",
      status: "ok",
      completionStatus: "succeeded",
      summary: "done",
      triggerFired: job.payload.kind !== "script" ? true : undefined,
      runAtMs: receipt.startedAtMs,
      durationMs: 0,
      deliveryStatus: "not-requested",
    },
    ...(job.payload.kind === "script"
      ? { scriptResult: { scriptStateChanged: true, scriptState: { owner: "obsolete payload" } } }
      : {
          triggerEval: {
            fired: true,
            stateChanged: true,
            state: { owner: "completed evaluation" },
          },
        }),
  });

  const history = readHistory(h.storePath, jobId);
  expect(history).toEqual([
    expect.objectContaining({ jobId, status: "ok", completionStatus: "succeeded" }),
  ]);
  expect(inspectActiveCronRunReceipt({ storePath: h.storePath, jobId })?.receiptId).toBe(
    receipt.receiptId,
  );
  expect((await readStoredJob(h.storePath, jobId))?.state.runningAtMs).toBe(receipt.startedAtMs);

  h.cron.stop();
  await params.editAfterTask?.();
  h.cron = new CronService(h.deps);
  await h.cron.start();

  expect(readHistory(h.storePath, jobId)).toEqual(history);
  expect(inspectActiveCronRunReceipt({ storePath: h.storePath, jobId })).toBeUndefined();
  expect(
    openOpenClawStateDatabase()
      .db.prepare("SELECT status FROM cron_run_receipts WHERE receipt_id = ?")
      .get(receipt.receiptId),
  ).toMatchObject({ status: "ok" });
  expect(h.cron.getJob(jobId)?.state.runningAtMs).toBeUndefined();
}

async function pendingEvaluation(overrides: Partial<CronJobCreate>) {
  const started = createDeferred<AbortSignal>();
  const evaluation = createDeferred<Awaited<ReturnType<Evaluator>>>();
  const h = await createHarness({
    evaluateCronTrigger: ({ abortSignal }) => {
      if (!abortSignal) {
        throw new Error("expected condition cancellation signal");
      }
      started.resolve(abortSignal);
      return evaluation.promise;
    },
  });
  const job = await h.cron.add(watcher(overrides));
  const run = runWhenDue(h.cron, job.id);
  h.beforeStop.push(async () => {
    evaluation.resolve(evaluated(false));
    await run;
  });
  return { h, jobId: job.id, run, signal: await started.promise, resolve: evaluation.resolve };
}

async function pendingWatcher(
  overrides: Partial<CronJobCreate>,
  options?: CronAddOptions,
  outcome?: CronRunOutcome,
) {
  const started = createDeferred();
  const completion = createDeferred();
  const evaluateCronTrigger = vi.fn(async () =>
    evaluated(true, { state: { owner: "completed evaluation" } }),
  );
  const script = overrides.payload?.kind === "script";
  const runPayload = vi.fn(async () => {
    started.resolve();
    await completion.promise;
    if (outcome) {
      return outcome;
    }
    return script
      ? { status: "ok" as const, stateChanged: true, state: { owner: "obsolete payload" } }
      : {
          status: "ok" as const,
          summary: "done",
          ...(overrides.delivery?.mode === "announce" ? { delivered: true } : {}),
        };
  });
  const h = await createHarness(
    script
      ? { runScriptJob: runPayload }
      : { evaluateCronTrigger, runIsolatedAgentJob: runPayload, runCommandJob: runPayload },
  );
  const job = await h.cron.add(
    watcher({
      trigger: { script: "fire", once: true },
      delivery: { mode: "none" },
      state: { triggerState: { owner: "original" } },
      ...overrides,
    }),
    options,
  );
  const run = runWhenDue(h.cron, job.id);
  h.beforeStop.push(async () => {
    completion.resolve();
    await run.catch(() => undefined);
    expect(runPayload).toHaveBeenCalledOnce();
    if (!script) {
      expect(evaluateCronTrigger).toHaveBeenCalledOnce();
    }
  });
  await started.promise;
  return { h, jobId: job.id, run, complete: () => completion.resolve() };
}

describe("cron trigger evaluation", () => {
  installHarnessCleanup();
  it.each([
    { sessionTarget: "main", mutation: "remove" },
    { sessionTarget: "isolated", mutation: "disable" },
  ] as const)(
    "cancels a pending $sessionTarget condition on $mutation before it can fire",
    async ({ sessionTarget, mutation }) => {
      const { h, jobId, run, signal, resolve } = await pendingEvaluation({
        sessionTarget,
        payload:
          sessionTarget === "main"
            ? { kind: "systemEvent", text: "condition payload" }
            : { kind: "agentTurn", message: "condition payload" },
        state: { triggerState: { owner: "previous evaluation" } },
      });
      if (mutation === "remove") {
        await h.cron.remove(jobId);
      } else {
        await h.cron.update(jobId, { enabled: false });
      }
      resolve(evaluated(true, { state: { owner: "late result" } }));
      await run;
      await vi.waitFor(() =>
        expect(h.events.filter((event) => event.action === "finished")).toEqual([
          expect.objectContaining({
            status: "error",
            error:
              mutation === "remove"
                ? "Cron job removed by operator."
                : "Cron job disabled by operator.",
          }),
        ]),
      );
      expect(signal.aborted).toBe(true);
      expect(h.runSessionEvent).not.toHaveBeenCalled();
      expect(h.enqueueSystemEvent).not.toHaveBeenCalled();
      expect(h.runIsolatedAgentJob).not.toHaveBeenCalled();
      if (mutation === "disable") {
        expect(h.cron.getJob(jobId)).toMatchObject({
          enabled: false,
          state: { triggerState: { owner: "previous evaluation" } },
        });
      }
    },
  );

  it("keeps a paused once watcher out of History after a successful manual run", async () => {
    const h = await createHarness({ evaluateCronTrigger: async () => evaluated(true) });
    const job = await h.cron.add(
      watcher({
        enabled: false,
        trigger: { script: "fire", once: true },
        delivery: { mode: "none" },
      }),
    );
    await h.cron.run(job.id, "force");
    const stored = await readStoredJob(h.storePath, job.id);
    expect(stored).toMatchObject({ enabled: false, state: { lastRunStatus: "ok" } });
    expect(stored?.state.oneShotEnded).toBeUndefined();
  });

  it("skips a manual payload when active hours end during its condition", async () => {
    vi.setSystemTime(new Date("2026-11-29T11:21:55Z"));
    const h = await createHarness({
      evaluateCronTrigger: async () => {
        vi.setSystemTime(new Date("2026-11-29T11:22:07Z"));
        return evaluated(true);
      },
    });
    const job = await h.cron.add(
      watcher({ activeHours: { start: "11:00", end: "11:22", timezone: "UTC" } }),
    );

    await h.cron.run(job.id, "force");

    expect(h.runIsolatedAgentJob).not.toHaveBeenCalled();
    expect(readHistory(h.storePath, job.id)).toMatchObject([
      { status: "skipped", triggerFired: true, summary: "Outside this automation's active hours" },
    ]);
  });

  it("persists quiet evaluations and fires replacement triggers with fresh state", async () => {
    const replacementScript = 'return "replacement"';
    const evaluateCronTrigger = vi.fn(async (params: Parameters<Evaluator>[0]) =>
      evaluated(params.script === replacementScript && params.state === undefined, {
        state: { status: "green" },
      }),
    );
    const h = await createHarness({ evaluateCronTrigger });
    const job = await h.cron.add(watcher());
    const dueAt = job.state.nextRunAtMs!;
    h.events.length = 0;
    expect(await runWhenDue(h.cron, job.id)).toEqual({ ok: true, ran: true });
    const stored = h.cron.getJob(job.id);
    const persisted = await readStoredJob(h.storePath, job.id);
    expect(stored?.state).toMatchObject({
      lastTriggerEvalAtMs: dueAt,
      triggerEvalCount: 1,
      triggerState: { status: "green" },
      consecutiveErrors: 0,
      scheduleErrorCount: 0,
    });
    expect(stored?.state.lastRunAtMs).toBeUndefined();
    expect(stored!.state.nextRunAtMs! - dueAt).toBeGreaterThanOrEqual(30_000);
    expect(h.runIsolatedAgentJob).not.toHaveBeenCalled();
    expect(h.events.map((event) => event.action)).toEqual(["started", "scheduled"]);
    expectScheduled(h, job.id, persisted?.state.nextRunAtMs);
    expect(readHistory(h.storePath, job.id)).toEqual([]);
    await h.cron.update(job.id, { trigger: { script: replacementScript } });
    expect(await runWhenDue(h.cron, job.id)).toEqual({ ok: true, ran: true });
    expect(evaluateCronTrigger).toHaveBeenLastCalledWith(
      expect.objectContaining({ script: replacementScript, state: undefined }),
    );
    expect(h.runIsolatedAgentJob).toHaveBeenCalledOnce();
    expect(h.cron.getJob(job.id)?.state.triggerEvalCount).toBe(1);
  });

  it("keeps an unchanged watcher armed when once is enabled", async () => {
    const script = "return { fire: trigger.state === undefined, state: 1 }";
    const h = await createHarness({
      evaluateCronTrigger: async ({ state }) => evaluated(state === undefined, { state: 1 }),
    });
    const job = await h.cron.add(watcher({ trigger: { script }, delivery: { mode: "none" } }));
    await runWhenDue(h.cron, job.id);
    expect(readHistory(h.storePath, job.id)).toHaveLength(1);

    await h.cron.update(job.id, { trigger: { script, once: true } });
    await runWhenDue(h.cron, job.id);
    expect(h.cron.getJob(job.id)).toMatchObject({
      enabled: true,
      state: { triggerState: 1 },
    });
    expect(readHistory(h.storePath, job.id)).toHaveLength(1);
  });

  it("appends the fired trigger message to the main payload and history", async () => {
    const h = await createHarness({
      evaluateCronTrigger: async () =>
        evaluated(true, { message: "CI became red", state: { status: "red" } }),
    });
    const job = await h.cron.add(
      watcher({
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "base message" },
      }),
    );
    await runWhenDue(h.cron, job.id);
    expect(h.runSessionEvent).toHaveBeenCalledWith(
      expect.objectContaining({ text: "base message\n\nCI became red" }),
    );
    expect(h.events.find((event) => event.action === "finished")).toMatchObject({
      status: "ok",
      triggerFired: true,
    });
    expect(readHistory(h.storePath, job.id)).toEqual([
      expect.objectContaining({ triggerFired: true }),
    ]);
    expect(h.cron.getJob(job.id)?.state).toMatchObject({
      triggerEvalCount: 1,
      lastTriggerFireAtMs: expect.any(Number),
      triggerState: { status: "red" },
    });
  });

  it("backs off evaluator errors and alerts a shared webhook once without a report or private failure details", async () => {
    const sendCronWebhook = vi.fn();
    const sendCronFailureAlert = vi.fn(async () => undefined);
    const webhook = { mode: "webhook", to: "https://example.invalid/hook" } as const;
    const h = await createHarness({
      evaluateCronTrigger: async () => ({
        kind: "error",
        code: "timeout",
        error: "deadline exceeded",
      }),
      sendCronWebhook,
      sendCronFailureAlert,
    });
    const job = await h.cron.add(
      watcher({ delivery: { ...webhook, failureDestination: webhook } }),
    );
    const dueAt = job.state.nextRunAtMs!;
    h.events.length = 0;
    h.eventContexts.length = 0;
    await runWhenDue(h.cron, job.id);
    const state = h.cron.getJob(job.id)?.state;
    expect(state).toMatchObject({
      consecutiveErrors: 1,
      triggerEvalCount: 1,
      lastRunStatus: "error",
      lastDeliveryStatus: "not-requested",
    });
    expect(state?.nextRunAtMs).toBeGreaterThan(dueAt);
    expect(state?.lastDelivered).toBeUndefined();
    expect(state?.lastDeliveryError).toBeUndefined();
    expect(sendCronWebhook).not.toHaveBeenCalled();
    expect(h.eventContexts[1]).toEqual({
      failureNotificationDetail: { kind: "script-failure", source: "trigger", code: "timeout" },
    });
    expect(h.events[1]).not.toHaveProperty("failureNotificationDetail");
    expect(h.events.map((event) => event.action)).toEqual(["started", "finished"]);
    const history = readHistory(h.storePath, job.id);
    expect(history).toHaveLength(1);
    for (const result of [h.events[1], history[0]]) {
      expect(result).toMatchObject({
        status: "error",
        error: expect.stringContaining("deadline exceeded"),
        deliveryStatus: "not-requested",
      });
      expect(result?.delivered).toBeUndefined();
      expect(result?.deliveryError).toBeUndefined();
    }
    const persisted = await readStoredJob(h.storePath, job.id);
    expect(h.events[1]?.job?.state.nextRunAtMs).toBe(persisted?.state.nextRunAtMs);
    await runWhenDue(h.cron, job.id);
    expect(h.cron.getJob(job.id)?.state.consecutiveErrors).toBe(2);
    expect(sendCronWebhook).not.toHaveBeenCalled();
    expect(sendCronFailureAlert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(webhook));
  });

  it.each([
    // J job fails, P provider error, T job throws, C check fails, Q quiet check, S job succeeds,
    // / Gateway restarts.
    { after: 2, order: "J Q / J", counts: [1, 0, 1], alerts: { 2: "failed" } },
    { after: 2, order: "T Q C T", counts: [1, 0, 1, 2], alerts: { 3: "failed" } },
    {
      after: 3,
      order: "C J Q J J",
      counts: [1, 2, 0, 1, 2],
      alerts: { 4: "failed 2 times in a row" },
    },
    { after: 2, order: "J S J Q C Q", counts: [1, 0, 1, 0, 1, 0], alerts: {} },
    { after: 2, order: "P Q P Q P Q P", counts: [1, 0, 1, 0, 1, 0, 1], alerts: { 6: "failed" } },
  ])("alerts on failed runs across quiet checks: $order", async (example) => {
    let step = "";
    const alerts: Record<number, string> = {};
    const counts: (number | undefined)[] = [];
    const h = await createHarness({
      evaluateCronTrigger: async () =>
        step === "C"
          ? { kind: "error", code: "timeout", error: "deadline exceeded" }
          : evaluated(step !== "Q"),
      runIsolatedAgentJob: async () => {
        if (step === "T") {
          throw new Error("job crashed");
        }
        return step === "S"
          ? { status: "ok" }
          : { status: "error", error: step === "P" ? "503 service unavailable" : "job failed" };
      },
      sendCronFailureAlert: async ({ payload }) => {
        alerts[counts.length] =
          payload.text?.split("\n")[0]?.replace('Automation "watcher" ', "") ?? "";
      },
    });
    const job = await h.cron.add(
      watcher({
        delivery: { mode: "none" },
        failureAlert: { after: example.after, channel: "telegram", to: "1" },
      }),
    );
    for (step of example.order.split(" ")) {
      if (step === "/") {
        await h.restart();
        continue;
      }
      await runWhenDue(h.cron, job.id);
      counts.push((await readStoredJob(h.storePath, job.id))?.state.consecutiveErrors);
    }
    expect(counts).toEqual(example.counts);
    expect(alerts).toEqual(example.alerts);
  });

  it("does not count an ungated failure when a trigger is added while it runs", async () => {
    const started = createDeferred();
    const release = createDeferred();
    let fire = false;
    let firstRun = true;
    const sendCronFailureAlert = vi.fn(async () => {});
    const h = await createHarness({
      evaluateCronTrigger: async () => evaluated(fire),
      runIsolatedAgentJob: async () => {
        if (firstRun) {
          firstRun = false;
          started.resolve();
          await release.promise;
        }
        return { status: "error", error: "job failed" };
      },
      sendCronFailureAlert,
    });
    const job = await h.cron.add(
      watcher({
        trigger: undefined,
        delivery: { mode: "none" },
        failureAlert: { after: 2, channel: "telegram", to: "1" },
      }),
    );
    const first = runWhenDue(h.cron, job.id);
    h.beforeStop.push(async () => {
      release.resolve();
      await first.catch(() => {});
    });
    await started.promise;
    await h.cron.update(job.id, { trigger: { script: "json({ fire: false })" } });
    release.resolve();
    await first;
    expect((await readStoredJob(h.storePath, job.id))?.state.consecutiveRunErrors).toBeUndefined();

    fire = false;
    await runWhenDue(h.cron, job.id);
    fire = true;
    await runWhenDue(h.cron, job.id);
    expect((await readStoredJob(h.storePath, job.id))?.state.consecutiveRunErrors).toBe(1);
    expect(sendCronFailureAlert).not.toHaveBeenCalled();

    fire = false;
    await runWhenDue(h.cron, job.id);
    fire = true;
    await runWhenDue(h.cron, job.id);
    expect((await readStoredJob(h.storePath, job.id))?.state.consecutiveRunErrors).toBe(2);
    expect(sendCronFailureAlert).toHaveBeenCalledOnce();
  });

  it.each(["attach", "renew"])("disarms after interval and label edits (%s)", async (source) => {
    const operatorSource = {
      version: 1,
      kind: "gateway",
      agentId: "main",
      sourceRunId: "create",
      snapshot: operatorRecoverySnapshotFixture("owner", "device", {
        sourceIngress: "control-ui",
      }),
    } as const;
    const pending = await pendingWatcher(
      { schedule: { kind: "every", everyMs: 30_000 } },
      source === "renew" ? { operatorSource } : undefined,
    );
    const labels = { displayName: "Build ready", description: "Notify once" };
    for (const everyMs of source === "renew" ? [45_000, 60_000] : [45_000]) {
      const schedule = { kind: "every", everyMs } as const;
      const current = pending.h.cron.getJob(pending.jobId)!;
      const sourceRunId = `browser-save-${everyMs}`;
      const updated = await pending.h.cron.update(
        pending.jobId,
        { enabled: true, delivery: { mode: "none" }, schedule, ...labels },
        {
          operatorSource: {
            ...operatorSource,
            sourceRunId,
            snapshot: { ...operatorSource.snapshot, modelPolicy: undefined },
          },
          operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
            ...current,
            schedule,
          }),
        },
      );
      expect(updated.operatorSource?.source.sourceRunId).toBe(sourceRunId);
    }
    await finishWatcherRun({ ...pending, recover: false });
    const job = pending.h.cron.getJob(pending.jobId);
    expect(job).toMatchObject({
      ...labels,
      schedule: { kind: "every", everyMs: source === "renew" ? 60_000 : 45_000 },
    });
    expect(job?.enabled).toBe(false);
    expect(job?.state.nextRunAtMs).toBeUndefined();
  });

  it.each<[string, CronJobPatch, boolean?]>([
    ["timeout", { payload: { kind: "agentTurn", timeoutSeconds: 240 } }],
    ["model", { payload: { kind: "agentTurn", model: "fixture/other" } }],
    ["fallbacks", { payload: { kind: "agentTurn", fallbacks: ["fixture/fallback"] } }],
    ["thinking", { payload: { kind: "agentTurn", thinking: "high" } }],
    ["context", { payload: { kind: "agentTurn", lightContext: true } }],
    ["scratch gating", { payload: { kind: "agentTurn", skipIfScratchEmpty: true } }],
    ["reasoning output", { payload: { kind: "agentTurn", includeReasoning: true } }],
    ["command timeout", { payload: { kind: "command", timeoutSeconds: 240 } }],
    ["command silence limit", { payload: { kind: "command", noOutputTimeoutSeconds: 60 } }],
    ["command output limit", { payload: { kind: "command", outputMaxBytes: 4096 } }],
    ["name", { name: "renamed watcher" }],
    ["active hours", { activeHours: { start: "00:00", end: "24:00", timezone: "UTC" } }],
    ["idle gating", { idleOnly: true }],
    ["wake mode", { wakeMode: "next-heartbeat" }],
    ["retention", { deleteAfterRun: true }],
    ["pacing", { pacing: { min: "30s", max: "5m" } }],
    [
      "pacing and failure notification",
      {
        pacing: { min: "30s", max: "5m" },
        delivery: {
          mode: "none",
          failureDestination: { mode: "webhook", to: "https://example.invalid/failure" },
        },
      },
    ],
    ["new prompt", { payload: { kind: "agentTurn", message: "different task" } }, true],
    ["new command", { payload: { kind: "command", argv: ["other"] } }, true],
    ["tool policy", { payload: { kind: "agentTurn", toolsAllow: ["read"] } }, true],
  ])(
    "preserves once completion ownership after a %s edit",
    async (_label, patch, replacement = false) => {
      const pending = await pendingWatcher({
        schedule: { kind: "every", everyMs: 60_000 },
        payload:
          patch.payload?.kind === "command"
            ? { kind: "command", argv: ["check"], timeoutSeconds: 120 }
            : { kind: "agentTurn", message: "base message", timeoutSeconds: 120 },
      });
      const { h, jobId } = pending;
      await h.cron.update(jobId, patch);
      await finishWatcherRun({ ...pending, recover: false });

      const saved = await readStoredJob(h.storePath, jobId);
      expect(saved).toMatchObject({
        ...patch,
        enabled: replacement,
        state: { lastRunStatus: "ok" },
      });
      expect(readHistory(h.storePath, jobId)).toEqual([
        expect.objectContaining({ status: "ok", completionStatus: "succeeded" }),
      ]);
      if (replacement) {
        expect(saved?.state.nextRunAtMs).toBeGreaterThan(Date.now());
      } else {
        expect(saved?.state.nextRunAtMs).toBeUndefined();
        vi.setSystemTime(Date.now() + 60_000);
        expect(await h.cron.run(jobId, "due")).toMatchObject({ ran: false });
      }
    },
  );

  it.each(["model", "fallbacks"] as const)(
    "does not impose an old provider's reset after changing %s",
    async (field) => {
      const retryAt = Date.now() + 3_600_000;
      const pending = await pendingWatcher(
        { payload: { kind: "agentTurn", message: "base message", model: "fixture/old" } },
        undefined,
        { status: "error", error: "429 rate limited", rateLimitResetAt: retryAt },
      );
      const { h, jobId } = pending;
      const selection =
        field === "model" ? { model: "fixture/new" } : { fallbacks: ["fixture/new"] };
      await h.cron.update(jobId, { payload: { kind: "agentTurn", ...selection } });
      await finishWatcherRun({ ...pending, recover: false });
      const saved = await readStoredJob(h.storePath, jobId);
      expect(saved).toMatchObject({
        enabled: true,
        payload: selection,
        state: { lastRunStatus: "error" },
      });
      expect(saved?.state.nextRunAtMs).toBeGreaterThan(Date.now());
      expect(saved?.state.nextRunAtMs).toBeLessThan(retryAt);
    },
  );

  it.each(["early manual run", "explicit future check"] as const)(
    "preserves once completion ownership for an %s",
    async (scenario) => {
      const futureCheck = scenario === "explicit future check";
      const started = createDeferred();
      const completed = createDeferred();
      const models: Array<string | undefined> = [];
      const h = await createHarness({
        evaluateCronTrigger: async () => evaluated(true),
        runIsolatedAgentJob: async ({ job }) => {
          if (job.payload.kind !== "agentTurn") {
            throw new Error("expected agent payload");
          }
          models.push(job.payload.model);
          if (models.length === 1) {
            started.resolve();
            await completed.promise;
          }
          return { status: "ok", summary: "done", ...(!futureCheck && { delivered: true }) };
        },
      });
      const job = await h.cron.add(
        watcher({
          schedule: { kind: "cron", expr: "* * * * *", tz: "UTC", staggerMs: 0 },
          trigger: { script: "fire", once: true },
          payload: { kind: "agentTurn", message: "base message", model: "fixture/old" },
          delivery: futureCheck ? { mode: "none" } : delivery,
        }),
        { operatorSource: writeSource, directGatewayCapture: true },
      );
      const initialDue = job.state.nextRunAtMs!;
      expect(initialDue).toBeGreaterThan(Date.now());
      if (futureCheck) {
        vi.setSystemTime(initialDue);
      }
      const run = h.cron.run(job.id, futureCheck ? "due" : "force");
      h.beforeStop.push(async () => {
        completed.resolve();
        await run;
      });
      await started.promise;
      const nextCheck = futureCheck ? Date.now() + 270_000 : initialDue;
      const patch = {
        payload: { kind: "agentTurn", model: "fixture/new" },
        ...(futureCheck ? { state: { nextRunAtMs: nextCheck } } : retarget),
      } satisfies CronJobPatch;
      const current = h.cron.getJob(job.id)!;
      const edited = await h.cron.update(job.id, patch, {
        operatorSource: { ...writeSource, sourceRunId: "save" },
        directGatewayCapture: true,
        operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
          ...current,
          ...patch,
          payload: mergeCronPayload(current.payload, patch.payload),
        }),
      });
      expect(edited).toMatchObject(patch);
      expect(edited.state.nextRunAtMs).toBe(nextCheck);
      completed.resolve();
      expect(await run).toEqual({ ok: true, ran: true });
      const afterFirst = await readStoredJob(h.storePath, job.id);
      expect(afterFirst?.enabled).toBe(futureCheck);
      expect(afterFirst?.state.nextRunAtMs).toBe(futureCheck ? nextCheck : undefined);
      vi.setSystemTime(nextCheck);
      expect(await h.cron.run(job.id, "due")).toMatchObject({ ran: futureCheck });
      expect(models).toEqual(futureCheck ? ["fixture/old", "fixture/new"] : ["fixture/old"]);
      expect(readHistory(h.storePath, job.id)).toEqual(
        models.map(() => expect.objectContaining({ status: "ok", completionStatus: "succeeded" })),
      );
      const final = await readStoredJob(h.storePath, job.id);
      expect(final?.enabled).toBe(false);
      expect(final?.state.nextRunAtMs).toBeUndefined();
    },
  );

  it("keeps a task replacement after later settings and prompt restoration", async () => {
    const pending = await pendingWatcher({});
    const { h, jobId } = pending;
    await h.cron.update(jobId, { payload: { kind: "agentTurn", message: "different task" } });
    await h.cron.update(jobId, { payload: { kind: "agentTurn", model: "fixture/new" } });
    await h.cron.update(jobId, { payload: { kind: "agentTurn", message: "base message" } });
    await h.cron.update(jobId, { schedule: { kind: "every", everyMs: 120_000 } });
    await finishWatcherRun({ ...pending, recover: false });
    const saved = await readStoredJob(h.storePath, jobId);
    expect(saved).toMatchObject({ enabled: true, state: { lastRunStatus: "ok" } });
    expect(saved?.state.nextRunAtMs).toBeGreaterThan(Date.now());
  });

  it.each([
    ["before", "model", false],
    ["after", "model", false],
    ["repeated", "model", false],
    ["before", "primary", true],
    ["after", "primary", true],
    ["before", "failure", false],
    ["after", "failure", false],
  ] as const)(
    "preserves completion scope for %s timing and %s edits",
    async (order, kind, remainsArmed) => {
      const pending = await pendingWatcher({
        schedule: { kind: "every", everyMs: 60_000 },
        ...(kind === "model" ? {} : { delivery }),
      });
      const { h, jobId } = pending;
      const settings: CronJobPatch =
        kind === "primary"
          ? { delivery: { ...delivery, to: "new-room" } }
          : kind === "failure"
            ? {
                delivery: {
                  ...delivery,
                  failureDestination: { mode: "webhook", to: "https://example.invalid/failure" },
                },
              }
            : { payload: { kind: "agentTurn", model: "fixture/new" } };
      const timing: CronJobPatch = { schedule: { kind: "every", everyMs: 120_000 } };
      const edits =
        order === "before"
          ? [settings, timing]
          : order === "after"
            ? [timing, settings]
            : [timing, { schedule: { kind: "every" as const, everyMs: 180_000 } }, settings];
      for (const patch of edits) {
        await h.cron.update(jobId, patch);
      }
      await finishWatcherRun({ ...pending, recover: false });
      const saved = await readStoredJob(h.storePath, jobId);
      expect(saved?.enabled).toBe(remainsArmed);
      if (remainsArmed) {
        expect(saved?.state.nextRunAtMs).toBeGreaterThan(Date.now());
      } else {
        expect(saved?.state.nextRunAtMs).toBeUndefined();
      }
    },
  );

  const writeSource = {
    version: 1,
    kind: "gateway",
    agentId: "main",
    sourceRunId: "create",
    snapshot: operatorRecoverySnapshotFixture("owner", "device", { scopes: ["operator.write"] }),
  } as const;

  async function finishAfterEdit(
    pending: Awaited<ReturnType<typeof pendingWatcher>>,
    patch:
      | Pick<CronJobCreate, "schedule" | "state">
      | Pick<CronJobCreate, "delivery">
      | Pick<CronJobCreate, "payload">
      | Pick<CronJobCreate, "pacing">,
    renewed = writeSource,
  ) {
    const { h, jobId } = pending;
    const current = h.cron.getJob(jobId)!;
    await h.cron.update(jobId, patch, {
      operatorSource: { ...renewed, sourceRunId: "save" },
      directGatewayCapture: true,
      operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
        ...current,
        ...patch,
        payload:
          "payload" in patch ? mergeCronPayload(current.payload, patch.payload) : current.payload,
      }),
    });
    await finishWatcherRun({ ...pending, recover: false });
    expect(readHistory(h.storePath, jobId)[0]?.completionStatus).toBe("succeeded");
    const saved = (await h.cron.readJob(jobId))!;
    expect(saved).toMatchObject(patch);
    return saved;
  }

  it.each(["interval", "anchored interval", "repeated interval", "pacing"] as const)(
    "keeps legacy scoped-source attachment limited to one interval-only edit (%s)",
    async (edit) => {
      const pending = await pendingWatcher({ schedule: { kind: "every", everyMs: 60_000 } });
      if (edit === "repeated interval") {
        await pending.h.cron.update(pending.jobId, {
          schedule: { kind: "every", everyMs: 75_000 },
        });
      }
      const patch =
        edit === "pacing"
          ? { pacing: { min: "30s", max: "5m" } }
          : {
              schedule: {
                kind: "every" as const,
                everyMs: 90_000,
                ...(edit === "anchored interval" ? { anchorMs: 0 } : {}),
              },
            };
      const scoped = {
        ...writeSource,
        snapshot: {
          ...writeSource.snapshot,
          grant: { pluginId: "fixture", grantId: "new-scope" },
        },
      };
      const saved = await finishAfterEdit(pending, patch, scoped);
      expect(saved.enabled).toBe(edit !== "interval");
      if (edit !== "interval") {
        expect(saved.state.nextRunAtMs).toBeGreaterThan(Date.now());
      } else {
        expect(saved.state.nextRunAtMs).toBeUndefined();
      }
    },
  );

  async function expectOneCommandAfterScheduleEdit(
    options: CronAddOptions,
    schedule: CronJobCreate["schedule"] = {
      kind: "cron",
      expr: "*/2 * * * * *",
      staggerMs: 0,
    },
  ) {
    const pending = await pendingWatcher(
      {
        schedule: { kind: "cron", expr: "* * * * *" },
        payload: { kind: "command", argv: ["check"] },
      },
      options,
    );
    const renewed = {
      ...writeSource,
      snapshot: {
        ...writeSource.snapshot,
        scopes: ["operator.write", "operator.cron"],
      },
    };
    const saved = await finishAfterEdit(pending, { schedule, state: {} }, renewed);
    expect(saved.enabled).toBe(false);
    expect(saved.state.nextRunAtMs).toBeUndefined();
    vi.setSystemTime(Date.now() + 30_000);
    expect(await pending.h.cron.run(saved.id, "due")).toMatchObject({ ran: false });
  }

  it.each<[string, CronJobCreate["schedule"]]>([
    ["expression", { kind: "cron", expr: "*/2 * * * * *", staggerMs: 0 }],
    ["exact timing", { kind: "cron", expr: "* * * * *", staggerMs: 0 }],
    [
      "time zone and stagger",
      { kind: "cron", expr: "* * * * *", tz: "Europe/Paris", staggerMs: 15_000 },
    ],
    ["anchored interval", { kind: "every", everyMs: 120_000, anchorMs: 0 }],
  ])("does not repeat a successful once command after a %s edit", async (_name, schedule) => {
    await expectOneCommandAfterScheduleEdit(
      { operatorSource: writeSource, directGatewayCapture: true },
      schedule,
    );
  });

  it("disarms a pre-upgrade watcher after the same client edits its cron expression", async () => {
    await expectOneCommandAfterScheduleEdit({ operatorSource: writeSource });
  });

  const delivery = { mode: "announce", channel: "matrix", to: "old-room" } as const;
  const retarget = { delivery: { ...delivery, to: "new-room" } };

  it("disarms an older scoped watcher after a destination-only save", async () => {
    const scoped = {
      ...writeSource,
      snapshot: { ...writeSource.snapshot, grant: { pluginId: "fixture", grantId: "unchanged" } },
    };
    const pending = await pendingWatcher({ delivery }, { operatorSource: scoped });
    const saved = await finishAfterEdit(pending, retarget, scoped);
    expect(saved.enabled).toBe(false);
    expect(saved.state.nextRunAtMs).toBeUndefined();
  });

  it.each(["destination", "settings"] as const)(
    "keeps the watcher armed when a %s edit reduces permissions",
    async (edit) => {
      const pending = await pendingWatcher(
        { delivery, schedule: { kind: "every", everyMs: 60_000 } },
        {
          operatorSource: {
            ...writeSource,
            snapshot: { ...writeSource.snapshot, scopes: ["operator.admin"] },
          },
          directGatewayCapture: true,
        },
      );
      const patch =
        edit === "destination"
          ? retarget
          : {
              payload: { kind: "agentTurn" as const, message: "base message", timeoutSeconds: 240 },
            };
      const saved = await finishAfterEdit(pending, patch);
      expect(saved.enabled).toBe(true);
      expect(saved.state.nextRunAtMs).toBeGreaterThan(Date.now());
    },
  );

  it("keeps the watcher armed when a destination edit replaces an inherited source", async () => {
    const pending = await pendingWatcher(
      { delivery },
      {
        operatorSource: writeSource,
        directGatewayCapture: false,
      },
    );
    const saved = await finishAfterEdit(pending, retarget);
    expect(saved.enabled).toBe(true);
    expect(saved.state.nextRunAtMs).toBeGreaterThan(Date.now());
  });

  it.each([
    { once: false, recover: false },
    { once: true, recover: false },
    { once: false, recover: true },
    { once: true, recover: true },
  ])(
    "keeps the completed cursor without disarming after once=$once during a run (recover=$recover)",
    async ({ once, recover }) => {
      const pending = await pendingWatcher({ trigger: { script: "fire", once: !once } });
      await pending.h.cron.update(pending.jobId, { trigger: { script: "fire", once } });
      await finishWatcherRun({ ...pending, recover });
      expect(await readStoredJob(pending.h.storePath, pending.jobId)).toMatchObject({
        enabled: true,
        trigger: { script: "fire", once },
        state: { triggerState: { owner: "completed evaluation" }, triggerEvalCount: 1 },
      });
    },
  );

  it.each([false, true])("retries failed required delivery (once=%s)", async (once) => {
    const sendCronWebhook = vi
      .fn<NonNullable<CronServiceDeps["sendCronWebhook"]>>()
      .mockResolvedValueOnce({ status: "not-delivered", error: "HTTP 503" })
      .mockResolvedValueOnce({ status: "delivered" });
    const h = await createHarness({
      evaluateCronTrigger: async ({ state }) => evaluated(state !== "seen", { state: "seen" }),
      runIsolatedAgentJob: async () => ({ status: "ok", summary: "new event" }),
      sendCronWebhook,
    });
    const job = await h.cron.add(
      watcher({
        trigger: { script: "fire", once },
        state: { triggerState: "unseen" },
        delivery: { mode: "webhook", to: "https://example.invalid/hook" },
      }),
    );

    await runWhenDue(h.cron, job.id);
    expect(readHistory(h.storePath, job.id)[0]?.completionStatus).toBe("failed");
    expect(h.cron.getJob(job.id)).toMatchObject({
      enabled: true,
      state: { triggerState: "unseen", nextRunAtMs: expect.any(Number) },
    });

    await runWhenDue(h.cron, job.id);
    expect(readHistory(h.storePath, job.id)[0]?.completionStatus).toBe("succeeded");
    expect(h.cron.getJob(job.id)).toMatchObject({
      enabled: !once,
      state: { triggerState: "seen" },
    });
    if (once) {
      expect(h.cron.getJob(job.id)?.state.nextRunAtMs).toBeUndefined();
    } else {
      await runWhenDue(h.cron, job.id);
      expect(sendCronWebhook).toHaveBeenCalledTimes(2);
    }
  });

  it("keeps a once trigger armed after malformed evaluator output", async () => {
    const h = await createHarness({
      evaluateCronTrigger: async () => ({
        kind: "error",
        code: "internal_error",
        error: "cron trigger script must return an object with boolean fire",
      }),
    });
    const job = await h.cron.add(watcher({ trigger: { script: "return malformed", once: true } }));
    const dueAt = job.state.nextRunAtMs!;

    await runWhenDue(h.cron, job.id);

    expect(h.runIsolatedAgentJob).not.toHaveBeenCalled();
    expect(h.cron.getJob(job.id)).toMatchObject({
      enabled: true,
      trigger: { once: true },
      state: {
        lastRunStatus: "error",
        triggerEvalCount: 1,
        nextRunAtMs: expect.any(Number),
      },
    });
    expect(h.cron.getJob(job.id)?.state.lastTriggerFireAtMs).toBeUndefined();
    expect(h.cron.getJob(job.id)!.state.nextRunAtMs!).toBeGreaterThan(dueAt);
    expect(readHistory(h.storePath, job.id)).toEqual([
      expect.objectContaining({
        status: "error",
        error: expect.stringContaining("must return an object with boolean fire"),
      }),
    ]);
  });

  it("recovers the once lifecycle after a failed state edit", async () => {
    const pending = await pendingWatcher({});
    const { h, jobId } = pending;
    await expectRejectedWrite(jobId, () =>
      h.cron.update(jobId, { state: { triggerState: { owner: "uncommitted edit" } } }),
    );
    expect((await readStoredJob(h.storePath, jobId))?.state.triggerState).toEqual({
      owner: "original",
    });
    await finishWatcherRun({ ...pending, recover: true });
    expect(h.cron.getJob(jobId)).toMatchObject({
      enabled: false,
      state: { triggerState: { owner: "completed evaluation" }, triggerEvalCount: 1 },
    });
    expect(h.cron.getJob(jobId)?.state.nextRunAtMs).toBeUndefined();
  });

  it("preserves a replacement made after a legacy terminal result", async () => {
    const pending = await pendingWatcher({ agentId: "alpha" });
    const { h, jobId } = pending;
    await finishWatcherRun({
      ...pending,
      recover: true,
      editAfterTask: async () => {
        expect(readHistory(h.storePath, jobId)[0]?.nextRunAtMs).toBeUndefined();
        const updated = await h.cron.update(jobId, {
          agentId: "beta",
          trigger: { script: "replacement", once: true },
          state: { triggerState: { owner: "later edit" } },
        });
        expect(updated.enabled).toBe(true);
        expect(updated.state.nextRunAtMs).toEqual(expect.any(Number));
      },
    });
    const stored = h.cron.getJob(jobId);
    expect(stored).toMatchObject({
      enabled: true,
      agentId: "beta",
      trigger: { script: "replacement", once: true },
      state: { triggerState: { owner: "later edit" }, nextRunAtMs: expect.any(Number) },
    });
    expectUnevaluated(stored);
  });

  it.each(["trigger", "state", "script"] as const)(
    "preserves a replaced-then-restored %s against obsolete completion",
    async (field) => {
      const originalTrigger = { script: "return original", once: true };
      const originalPayload = { kind: "script" as const, script: "return original" };
      const originalState = { owner: "original" };
      const pending = await pendingWatcher({
        trigger: field === "script" ? undefined : originalTrigger,
        ...(field === "script" ? { payload: originalPayload } : {}),
      });
      const { h, jobId } = pending;
      if (field === "trigger") {
        await h.cron.update(jobId, {
          trigger: { script: "return replacement", once: true },
          state: { triggerState: { owner: "latest edit" } },
        });
        await h.cron.update(jobId, { trigger: originalTrigger });
      } else if (field === "state") {
        await h.cron.update(jobId, { state: { triggerState: { owner: "latest edit" } } });
        await h.cron.update(jobId, { state: { triggerState: originalState } });
      } else {
        await h.cron.update(jobId, {
          payload: { kind: "script", script: "return replacement" },
        });
        await h.cron.update(jobId, { payload: originalPayload });
      }
      await finishWatcherRun({ ...pending, recover: field !== "state" });
      const stored = h.cron.getJob(jobId);
      expect(stored?.enabled).toBe(true);
      expect(stored?.state.nextRunAtMs).toEqual(expect.any(Number));
      expect(stored?.state.triggerState).toEqual(field === "state" ? originalState : undefined);
      if (field === "script") {
        expect(stored?.payload).toMatchObject(originalPayload);
        expect((await readStoredJob(h.storePath, jobId))?.state.triggerState).toBeUndefined();
      } else {
        expect(stored?.trigger).toEqual(originalTrigger);
        expectUnevaluated(stored);
      }
    },
  );

  it("preserves a replacement committed during a suspended quiet evaluation", async () => {
    const { h, jobId, run, resolve } = await pendingEvaluation({
      schedule: { kind: "every", everyMs: 3_600_000 },
      trigger: { script: 'return "old"' },
    });
    vi.setSystemTime(Date.now() + 1_000);
    const edited = await h.cron.update(jobId, {
      trigger: { script: 'return "replacement"' },
      state: { triggerState: { owner: "latest edit" } },
    });
    vi.setSystemTime(Date.now() + 15_000);
    resolve(evaluated(false, { state: { owner: "obsolete" } }));
    expect(await run).toEqual({ ok: true, ran: true });
    const stored = h.cron.getJob(jobId);
    expect(stored?.trigger).toEqual({ script: 'return "replacement"' });
    expect(stored?.state.triggerState).toEqual({ owner: "latest edit" });
    expect(stored?.state.lastTriggerEvalAtMs).toBeUndefined();
    expect(stored?.state.nextRunAtMs).toBe(edited.state.nextRunAtMs);
    expect(await h.cron.run(jobId, "due")).toEqual({ ok: true, ran: true });
  });

  it("admits the edited interval at its saved time when the old trigger fails", async () => {
    const { h, jobId, run, resolve } = await pendingEvaluation({
      schedule: { kind: "every", everyMs: 45_000 },
    });
    const edited = await h.cron.update(jobId, {
      schedule: { kind: "every", everyMs: 30_000 },
      trigger: { script: "return { fire: false }" },
    });
    vi.setSystemTime(Date.now() + 15_000);
    resolve({ kind: "error", code: "internal_error", error: "old condition failed" });
    await run;

    vi.setSystemTime(edited.state.nextRunAtMs!);
    expect(await h.cron.run(jobId, "due")).toEqual({ ok: true, ran: true });
  });

  it("reports a missing evaluator as an execution error", async () => {
    const h = await createHarness({});
    const job = await h.cron.add(watcher());
    await runWhenDue(h.cron, job.id);
    expect(h.cron.getJob(job.id)?.state).toMatchObject({
      consecutiveErrors: 1,
      lastRunStatus: "error",
      lastError: "cron trigger evaluator is unavailable",
    });
  });
});

describe("cron trigger save checks", () => {
  installHarnessCleanup();
  const ownedWatcher = {
    owner: { agentId: "main", sessionKey: "agent:main:telegram:direct:owner" },
    delivery: { mode: "announce" as const, channel: "telegram", to: "19098680" },
  };

  async function startWatchers(deps: Partial<CronServiceDeps>) {
    const { storePath } = await makeStorePath();
    const { cron, state } = createCronServiceWithStateForTest({
      scheduler: createTestGatewayScheduler(createGatewaySchedulerClock(Date.now()).clock),
      nowMs: () => Date.now(),
      storePath,
      cronEnabled: true,
      log: logger,
      cronConfig: { triggers: { enabled: true } },
      enqueueSystemEvent: vi.fn(),
      runSessionEvent: vi.fn(async () => ({ status: "ok" as const })),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      ...deps,
    });
    const { wake } = await captureCronSchedulerWakeForTest(() => cron.start());
    return {
      cron,
      waitForRun: async (outcome: Promise<void>, signal: AbortSignal) => {
        await withinTest(outcome, signal);
        await waitForCronRunQueue(state);
      },
      tick: async () => {
        await wake(state);
        await waitForCronRunQueue(state);
      },
      stop: async () => {
        cron.stop();
        await waitForCronRunQueue(state);
      },
    };
  }

  it("evaluates a new every trigger right after the save and sends its failure to the owner", async ({
    signal,
  }) => {
    const evaluateCronTrigger = vi.fn<Evaluator>(async () => ({
      kind: "error",
      code: "internal_error",
      error: "Cannot read properties of undefined (reading 'trim')",
    }));
    const repaired = createDeferred();
    const runCronFailureRepair = vi.fn<NonNullable<CronServiceDeps["runCronFailureRepair"]>>(
      async () => repaired.resolve(),
    );
    const sendCronFailureAlert = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(
      async () => undefined,
    );
    const s = await startWatchers({
      evaluateCronTrigger,
      runCronFailureRepair,
      sendCronFailureAlert,
    });
    try {
      const savedAt = Date.now();
      const job = await s.cron.add(
        watcher({ schedule: { kind: "every", everyMs: 300_000 }, ...ownedWatcher }),
      );
      expect(job.state.nextRunAtMs).toBe(savedAt);

      await s.waitForRun(repaired.promise, signal);
      expect(evaluateCronTrigger).toHaveBeenCalledOnce();
      expect(runCronFailureRepair).toHaveBeenCalledOnce();
      expect(runCronFailureRepair.mock.calls[0]?.[0]).toMatchObject({
        sessionKey: ownedWatcher.owner.sessionKey,
        message: expect.stringContaining("reading 'trim'"),
      });
      expect(sendCronFailureAlert).not.toHaveBeenCalled();

      vi.setSystemTime(savedAt + 5_000);
      evaluateCronTrigger.mockResolvedValue(evaluated(false, { state: "repaired" }));
      const edited = await s.cron.update(job.id, { trigger: { script: "return {fire: false}" } });
      expect(edited.state.nextRunAtMs).toBe(Date.now());
      await s.tick();
      expect(s.cron.getJob(job.id)?.state.triggerState).toBe("repaired");
    } finally {
      await s.stop();
    }
  });

  it("checks an edited interval watcher before its obsolete busy retry", async ({ signal }) => {
    const deferred = createDeferred();
    const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const }));
    const s = await startWatchers({
      onEvent: (event) => {
        if (event.action === "scheduled" && event.job?.state.admissionDeferred) {
          deferred.resolve();
        }
      },
      isExecutionIdle: () => false,
      evaluateCronTrigger: async () => evaluated(true),
      runIsolatedAgentJob,
    });
    try {
      const job = await s.cron.add(
        watcher({ schedule: { kind: "every", everyMs: 30_000 }, idleOnly: true }),
      );
      await s.waitForRun(deferred.promise, signal);
      const retryAt = s.cron.getJob(job.id)?.state.admissionDeferred?.retryAtMs;
      expect(retryAt).toBeGreaterThan(Date.now());

      vi.setSystemTime(Date.now() + 5_000);
      await s.cron.update(job.id, { name: "renamed watcher" });
      await s.tick();
      expect(runIsolatedAgentJob).not.toHaveBeenCalled();
      expect(s.cron.getJob(job.id)?.state.admissionDeferred?.retryAtMs).toBe(retryAt);

      await s.cron.update(job.id, {
        trigger: { script: "return { fire: true }" },
        idleOnly: false,
      });
      await s.tick();
      expect(runIsolatedAgentJob).toHaveBeenCalledOnce();
    } finally {
      await s.stop();
    }
  });

  it.each<[string, Partial<CronJobCreate>]>([
    ["a cron schedule", { schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" } }],
    [
      "an every schedule outside its active hours",
      {
        schedule: { kind: "every", everyMs: 300_000 },
        activeHours: { start: "09:00", end: "10:00", timezone: "UTC" },
      },
    ],
  ])("leaves %s to its own time", async (_name, overrides) => {
    vi.setSystemTime(new Date("2026-12-06T12:00:00Z"));
    const evaluateCronTrigger = vi.fn<Evaluator>(async () => evaluated(false));
    const s = await startWatchers({ evaluateCronTrigger });
    try {
      const job = await s.cron.add(watcher(overrides));
      expect(job.state.nextRunAtMs).toBeGreaterThan(Date.now());
      await s.tick();
      expect(evaluateCronTrigger).not.toHaveBeenCalled();
    } finally {
      await s.stop();
    }
  });

  it.each([
    [
      "calls a tool the job cannot reach",
      "const page = await fetch_page({ url: 'https://example.com' }); return { fire: !page };",
      "calls fetch_page(), which is not in this job's payload.toolsAllow",
    ],
    [
      "calls a built-in tool outside its tool cap",
      "const page = await web_fetch({ url: 'https://example.com' }); return { fire: !page };",
      "calls web_fetch(), which is not in this job's payload.toolsAllow",
    ],
    [
      "returns a fire value that is not a boolean",
      "return { fire: 'yes', message: 'down' };",
      "returns a fire value that is not a boolean",
    ],
    [
      "parses stdout from an exec() result",
      "const r = await exec({ command: 'cat status.json' }); return { fire: JSON.parse(r.stdout).down === true };",
      "reads .stdout from an exec() result",
    ],
    [
      "trims stdout from an exec() result",
      "const r = await exec({ command: 'curl -s https://example.com' }); return { fire: r.stdout.trim() === '' };",
      "reads .stdout from an exec() result",
    ],
  ])("refuses a trigger that %s and saves nothing", async (_name, script, reason) => {
    const h = await createHarness();
    await expect(
      h.cron.add(
        watcher({
          trigger: { script },
          payload: { kind: "agentTurn", message: "check", toolsAllow: ["exec", "github__*"] },
        }),
      ),
    ).rejects.toThrow(`cron trigger script would fail on every run: it ${reason}`);
    expect((await loadCronStore(h.storePath)).jobs).toEqual([]);
  });

  it.each<[string, Partial<CronJobCreate>]>([
    [
      "trigger script",
      {
        trigger: { script: "await exec({ command: 'true' }); return { fire: false };" },
        payload: { kind: "agentTurn", message: "check", toolsAllow: [] },
      },
    ],
    [
      "script payload",
      {
        trigger: undefined,
        payload: {
          kind: "script",
          script: "await exec({ command: 'true' }); return {};",
          toolsAllow: [],
        },
      },
    ],
  ])("refuses creating or editing a %s to exclude a tool it calls", async (subject, overrides) => {
    const h = await createHarness();
    const input = watcher(overrides);
    const error = `cron ${subject} would fail on every run: it calls exec(), which is not in this job's payload.toolsAllow`;
    await expect(h.cron.add(input)).rejects.toThrow(error);
    expect((await loadCronStore(h.storePath)).jobs).toEqual([]);

    const job = await h.cron.add({
      ...input,
      payload: { ...input.payload, toolsAllow: ["exec"] },
    });
    await expect(
      h.cron.update(job.id, { payload: { kind: job.payload.kind, toolsAllow: [] } }),
    ).rejects.toThrow(error);
    expect(h.cron.getJob(job.id)?.payload.toolsAllow).toEqual(["exec"]);
    expect((await readStoredJob(h.storePath, job.id))?.payload.toolsAllow).toEqual(["exec"]);
  });

  it("allows compatible tool cap edits while triggers are disabled", async () => {
    const cronConfig = { triggers: { enabled: true } };
    const h = await createHarness({ cronConfig });
    const job = await h.cron.add(
      watcher({
        trigger: { script: "await exec({ command: 'true' }); return { fire: false };" },
        payload: { kind: "agentTurn", message: "check", toolsAllow: ["exec", "read"] },
      }),
    );

    cronConfig.triggers.enabled = false;
    const updated = await h.cron.update(job.id, {
      payload: { kind: "agentTurn", toolsAllow: ["exec"] },
    });

    expect(updated.payload.toolsAllow).toEqual(["exec"]);
    expect((await readStoredJob(h.storePath, job.id))?.payload.toolsAllow).toEqual(["exec"]);
  });

  it("saves a trigger whose calls and reads resolve to its own bindings, globals, builtins and tool cap", async () => {
    const h = await createHarness();
    const script = [
      "async function check() { const r = await exec({ command: 'ls' }); return r.aggregated; }",
      "function label(r) { return r.text; }",
      "const r = await exec({ command: 'printf ok' });",
      "const prs = await github__list_prs({ state: 'open' });",
      "const count = parseInt(String(prs.length), 10);",
      "const out = r.stdout ? r.stdout.trim() : r.aggregated.trim();",
      "if (!out) { return { fire: null, ['fire']: false }; }",
      "return { fire: null, ...{ fire: (await check()).length > count && !!label({ text: out }) }, state: { count } };",
    ].join("\n");
    const job = await h.cron.add(
      watcher({
        trigger: { script },
        payload: { kind: "agentTurn", message: "check", toolsAllow: ["exec", "github__*"] },
      }),
    );
    expect(h.cron.getJob(job.id)?.trigger?.script).toBe(script);
  });

  it.each([
    [
      "tests a tool with typeof before calling it",
      "if (typeof fetch_page === 'function') { await fetch_page({ url: 'https://example.com' }); } return { fire: false };",
    ],
    [
      "calls and parses inside a try block",
      "const r = await exec({ command: 'cat s.json' }); try { JSON.parse(r.stdout); await fetch_page({}); } catch {} return { fire: false };",
    ],
    [
      "binds its own exec",
      "const exec = async () => ({ stdout: 'ok' }); const r = await exec(); return { fire: r.stdout.trim() === 'ok' };",
    ],
    [
      "reads an absent exec() field only in a catch handler",
      "const r = await exec({ command: 'printf ok' }); try { await github__whoami({}); } catch { r.stdout.trim(); await fetch_page({}); } return { fire: false };",
    ],
    [
      "returns no boolean fire after emitting a json() result",
      "json({ fire: false }); return { fire: null };",
    ],
  ])("saves a trigger that %s", async (_name, script) => {
    const h = await createHarness();
    const job = await h.cron.add(
      watcher({
        trigger: { script },
        payload: { kind: "agentTurn", message: "check", toolsAllow: ["exec"] },
      }),
    );
    expect(h.cron.getJob(job.id)?.trigger?.script).toBe(script);
  });

  it.each([
    ["a plugin id", ["exec", "acme-weather"], "await weather_now({ city: 'Pune' });"],
    [
      "a glob with an inner star",
      ["exec", "*__whoami", "acme_*_read"],
      "await github__whoami({}); await acme_file_read({});",
    ],
    ["a mixed-case entry", ["exec", "GitHub__List_PRs"], "await github__list_prs({});"],
    ["a tool group", ["group:web"], "await web_fetch({ url: 'https://example.com' });"],
    ["the write grant", ["write"], "await apply_patch({ input: '' });"],
  ])(
    "saves a trigger whose tool cap names its tool through %s",
    async (_name, toolsAllow, call) => {
      const h = await createHarness();
      const script = `${call} return { fire: false };`;
      const job = await h.cron.add(
        watcher({
          trigger: { script },
          payload: { kind: "agentTurn", message: "check", toolsAllow },
        }),
      );
      expect(h.cron.getJob(job.id)?.trigger?.script).toBe(script);
    },
  );
});

describe("cron trigger startup", () => {
  it("evaluates a condition added before the scheduler starts instead of deferring it as missed work", async () => {
    const evaluateCronTrigger = vi.fn<Evaluator>(async () => evaluated(false));
    const { storePath } = await makeStorePath();
    const { cron, state } = createCronServiceWithStateForTest({
      scheduler: createTestGatewayScheduler(),
      nowMs: () => Date.now(),
      storePath,
      cronEnabled: true,
      cronConfig: { triggers: { enabled: true } },
      log: logger,
      enqueueSystemEvent: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      evaluateCronTrigger,
    });
    try {
      const job = await cron.add(
        watcher({ sessionTarget: "main", payload: { kind: "systemEvent", text: "quiet" } }),
      );
      vi.setSystemTime(job.state.nextRunAtMs! + 5_000);
      await cron.start();
      await waitForCronRunQueue(state);
      expect(evaluateCronTrigger).toHaveBeenCalledOnce();
      expect(cron.getJob(job.id)?.state).toMatchObject({ triggerEvalCount: 1 });
    } finally {
      cron.stop();
      await cron.waitForIdle();
    }
  });
});

describe("cron webhook optional output", () => {
  installHarnessCleanup();
  it("does not deliver an admission deferral after a trigger fires", async () => {
    const evaluateCronTrigger = vi.fn(async () => evaluated(true));
    const runIsolatedAgentJob = vi.fn(async () => ({
      status: "skipped" as const,
      summary: "Automation admission deferred by its current window or foreground activity",
      executionStarted: false,
      admissionDeferred: true,
      admissionDeferredReason: "busy" as const,
      delivered: false,
      deliveryAttempted: false,
    }));
    const sendCronWebhook = vi.fn(async () => ({ status: "delivered" as const }));
    const h = await createHarness({
      evaluateCronTrigger,
      runIsolatedAgentJob,
      sendCronWebhook,
    });
    const job = await h.cron.add(
      watcher({ delivery: { mode: "webhook", to: "https://example.invalid/hook" } }),
    );

    await runWhenDue(h.cron, job.id);

    expect(evaluateCronTrigger).toHaveBeenCalledOnce();
    expect(runIsolatedAgentJob).toHaveBeenCalledOnce();
    expect(sendCronWebhook).not.toHaveBeenCalled();
    expect(h.events.find((event) => event.action === "finished")).toMatchObject({
      status: "skipped",
      triggerFired: true,
      deliveryStatus: "not-requested",
    });
    expect(h.cron.getJob(job.id)?.state.triggerEvalCount).toBe(1);
  });

  it.each([
    { status: "ok", summary: "Found 2 new alerts", executionStarted: true },
    { status: "error", error: "Automation source is unavailable", executionStarted: false },
  ] as const)("delivers $status after a trigger fires", async (outcome) => {
    const sendCronWebhook = vi.fn<NonNullable<CronServiceDeps["sendCronWebhook"]>>(async () => ({
      status: "delivered",
    }));
    const h = await createHarness({
      evaluateCronTrigger: async () => evaluated(true),
      runIsolatedAgentJob: async () => outcome,
      sendCronWebhook,
    });
    const job = await h.cron.add(
      watcher({ delivery: { mode: "webhook", to: "https://example.invalid/hook" } }),
    );

    await runWhenDue(h.cron, job.id);

    expect(sendCronWebhook).toHaveBeenCalledOnce();
    expect(sendCronWebhook.mock.calls[0]?.[0].event).toMatchObject({
      action: "finished",
      status: outcome.status,
      summary: "summary" in outcome ? outcome.summary : undefined,
      error: "error" in outcome ? outcome.error : undefined,
    });
  });

  it("does not deliver a skip before execution as output", async () => {
    const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const, summary: "ran" }));
    const sendCronWebhook = vi.fn(async () => ({ status: "delivered" as const }));
    const h = await createHarness({ runIsolatedAgentJob, sendCronWebhook });
    const job = await h.cron.add(
      watcher({
        trigger: undefined,
        payload: { kind: "agentTurn", message: "Check the scratch", skipIfScratchEmpty: true },
        delivery: { mode: "webhook", to: "https://example.invalid/hook" },
      }),
    );
    await h.cron.writeScratch(job.id, { content: "" });

    await h.cron.run(job.id, "force");

    expect(runIsolatedAgentJob).not.toHaveBeenCalled();
    expect(sendCronWebhook).not.toHaveBeenCalled();
    expect(h.events.find((event) => event.action === "finished")).toMatchObject({
      status: "ok",
      summary: "Automation scratch is explicitly empty",
      deliveryStatus: "not-requested",
    });
  });

  it.each([
    { status: "ok", summary: " \n " },
    { status: "error", summary: undefined },
  ] as const)(
    "records $status with empty output without false delivery",
    async ({ status, summary }) => {
      const sendCronWebhook = vi.fn(async () => ({ status: "delivered" as const }));
      const h = await createHarness({
        runIsolatedAgentJob: async () => ({
          status,
          summary,
          ...(status === "error" ? { error: "execution failed" } : {}),
        }),
        sendCronWebhook,
      });
      const job = await h.cron.add(
        watcher({
          trigger: undefined,
          schedule: { kind: "at", at: new Date(Date.now()).toISOString() },
          wakeMode: "next-heartbeat",
          delivery: { mode: "webhook", to: "https://example.invalid/hook" },
        }),
      );
      await h.cron.run(job.id, "force");
      const failed = status === "error";
      expect(sendCronWebhook).toHaveBeenCalledTimes(failed ? 1 : 0);
      expect(h.events.find((event) => event.action === "finished")).toMatchObject({
        status,
        completionStatus: failed ? "failed" : "succeeded",
        deliveryStatus: failed ? "delivered" : "not-delivered",
        deliverySuppressionReason: failed ? undefined : "empty",
        deliveryError: undefined,
      });
      if (!failed) {
        expect(h.cron.getJob(job.id)).toBeUndefined();
      }
    },
  );
});

async function createCadence(result: () => Awaited<ReturnType<Evaluator>>) {
  const evaluate = vi.fn(async () => {
    vi.setSystemTime(Date.now() + 123);
    return result();
  });
  return {
    h: await createHarness({ evaluateCronTrigger: evaluate, cronConfig: undefined }),
    evaluate,
  };
}

describe("cron trigger cadence", () => {
  installHarnessCleanup();
  it.each([
    {
      name: "a fired manual check",
      everyMs: 180_000,
      manualOffsetMs: 60_000,
      fireEvery: 2,
      activeHours: undefined,
    },
    {
      name: "a manual check outside active hours",
      everyMs: 24 * 60 * 60_000,
      manualOffsetMs: 8 * 60 * 60_000,
      fireEvery: 3,
      activeHours: { start: "08:00", end: "12:00", timezone: "UTC" },
    },
  ])("keeps quiet interval checks on schedule after $name", async (scenario) => {
    const anchorMs = Date.parse("2026-12-15T09:00:00.000Z");
    vi.setSystemTime(anchorMs);
    let count = 0;
    const { h } = await createCadence(() => {
      count += 1;
      return evaluated(count % scenario.fireEvery === 0, { state: count });
    });
    h.cron.pauseScheduling();
    const job = await h.cron.add(
      mainWatcher("interval watcher", {
        schedule: { kind: "every", everyMs: scenario.everyMs, anchorMs },
        activeHours: scenario.activeHours,
      }),
    );
    await runWhenDue(h.cron, job.id);
    const firstDue = anchorMs + scenario.everyMs;
    expect(h.cron.getJob(job.id)?.state.nextRunAtMs).toBe(firstDue);

    const manualAt = anchorMs + scenario.manualOffsetMs;
    vi.setSystemTime(manualAt);
    await h.cron.run(job.id, "force");
    expect(h.cron.getJob(job.id)?.state.nextRunAtMs).toBe(firstDue);
    await runWhenDue(h.cron, job.id);

    const nextAt = firstDue + scenario.everyMs;
    expect((await readStoredJob(h.storePath, job.id))?.state).toMatchObject({
      nextRunAtMs: nextAt,
      lastRunAtMs: manualAt,
      triggerState: scenario.fireEvery === 2 ? 3 : 2,
    });
    await h.restart(Date.now() + 5_000);
    h.cron.pauseScheduling();
    expect(h.cron.getJob(job.id)?.state.nextRunAtMs).toBe(nextAt);
    vi.setSystemTime(nextAt - 1);
    expect(await h.cron.run(job.id, "due")).toMatchObject({ ran: false, reason: "not-due" });
    await runWhenDue(h.cron, job.id);
    expect(h.cron.getJob(job.id)?.state).toMatchObject({
      lastRunAtMs: nextAt,
      lastRunStatus: "ok",
      triggerState: scenario.fireEvery === 2 ? 4 : 3,
    });
  });
  it("does not replay a quiet occurrence after an earlier fired payload", async () => {
    let first = true;
    const { h, evaluate } = await createCadence(() => {
      const fire = first;
      first = false;
      return evaluated(fire);
    });
    const job = await h.cron.add(
      mainWatcher("quiet occurrence", {
        schedule: { kind: "cron", expr: "0 * * * * *", tz: "UTC", staggerMs: 0 },
      }),
    );
    for (let occurrence = 0; occurrence < 2; occurrence += 1) {
      expect(await runWhenDue(h.cron, job.id)).toEqual({ ok: true, ran: true });
    }
    const nextAt = h.cron.getJob(job.id)!.state.nextRunAtMs;
    await h.restart(Date.now() + 5_000);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(h.runSessionEvent).toHaveBeenCalledOnce();
    expect(h.cron.getJob(job.id)?.state.nextRunAtMs).toBe(nextAt);
  });
  it.each([
    { name: "quiet immediate-wake", wakeMode: "now", result: evaluated(false) },
    { name: "fired", wakeMode: "next-heartbeat", result: evaluated(true) },
  ] as const)(
    "preserves the $name occurrence's scheduling ownership",
    async ({ result, wakeMode }) => {
      const { h, evaluate } = await createCadence(() => result);
      h.cron.pauseScheduling();
      const job = await h.cron.add(mainWatcher("cadence probe", { wakeMode }));
      expect(await runWhenDue(h.cron, job.id)).toEqual({ ok: true, ran: true });
      const nextAt = Date.now() + 30_000;
      expect(h.cron.getJob(job.id)?.state.nextRunAtMs).toBe(nextAt);
      h.cron.stop();
      const offline = new CronService({ ...h.deps, cronEnabled: false });
      expect((await offline.list())[0]?.state.nextRunAtMs).toBe(nextAt);
      await h.restart(Date.now() + 10_000);
      h.cron.pauseScheduling();
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(h.cron.getJob(job.id)?.state.nextRunAtMs).toBe(nextAt);
      vi.setSystemTime(nextAt - 1);
      expect(await h.cron.run(job.id, "due")).toEqual({ ok: true, ran: false, reason: "not-due" });
      vi.setSystemTime(nextAt);
      expect(await h.cron.run(job.id, "due")).toEqual({ ok: true, ran: true });
      expect(evaluate).toHaveBeenCalledTimes(2);
    },
  );
  it("defers an expired quiet immediate-wake occurrence without reevaluating it at startup", async () => {
    const { h, evaluate } = await createCadence(() => evaluated(false, { state: { count: 1 } }));
    const job = await h.cron.add(
      mainWatcher("expired quiet occurrence", {
        wakeMode: "now",
        payload: { kind: "systemEvent", text: "must remain quiet" },
      }),
    );
    expect(await runWhenDue(h.cron, job.id)).toEqual({ ok: true, ran: true });
    const evaluatedState = structuredClone(h.cron.getJob(job.id)!.state);
    const nextAt = Date.now() + 30_000;
    expect(evaluatedState).toMatchObject({
      nextRunAtMs: nextAt,
      triggerEvalCount: 1,
      triggerState: { count: 1 },
    });
    const restartAt = nextAt + 9_586;
    await h.restart(restartAt);
    const expected = {
      nextRunAtMs: restartAt + 120_000,
      startupCatchupAtMs: restartAt + 120_000,
      triggerEvalCount: 1,
      triggerState: evaluatedState.triggerState,
      lastTriggerEvalAtMs: evaluatedState.lastTriggerEvalAtMs,
    };
    const persisted = await readStoredJob(h.storePath, job.id);
    expect(h.cron.getJob(job.id)?.state).toMatchObject(expected);
    expect(persisted?.state).toMatchObject(expected);
    expect(persisted?.state.lastRunAtMs).toBeUndefined();
    expect(evaluate).toHaveBeenCalledOnce();
    expect(h.runSessionEvent).not.toHaveBeenCalled();
    expect(h.deps.enqueueSystemEvent).not.toHaveBeenCalled();
  });

  it("catches up an old occurrence whose future slot has no recent evaluation", async () => {
    const { storePath } = await makeStorePath();
    const nowMs = Date.now();
    await writeCronStoreSnapshot({
      storePath,
      jobs: [
        {
          ...mainWatcher("missed watcher"),
          id: "missed-watcher",
          createdAtMs: nowMs - 120_000,
          updatedAtMs: nowMs - 60_000,
          state: { lastRunAtMs: nowMs - 60_000, lastRunStatus: "ok", nextRunAtMs: nowMs + 20_123 },
        },
      ],
    });
    const evaluate = vi.fn(async () => evaluated(false));
    const h = await createHarness({
      storePath,
      evaluateCronTrigger: evaluate,
      cronConfig: undefined,
    });
    expect(evaluate).not.toHaveBeenCalled();
    expect(h.cron.getJob("missed-watcher")?.state).toMatchObject({
      nextRunAtMs: nowMs + 120_000,
      startupCatchupAtMs: nowMs + 120_000,
    });
    expect(await runWhenDue(h.cron, "missed-watcher")).toEqual({ ok: true, ran: true });
    expect(evaluate).toHaveBeenCalledOnce();
    expect(h.cron.getJob("missed-watcher")?.state.nextRunAtMs).toBe(nowMs + 150_000);
    expect(h.cron.getJob("missed-watcher")?.state.startupCatchupAtMs).toBeUndefined();
  });

  it.each(["ordinary update", "declarative convergence"] as const)(
    "fences pre-edit cron catch-up when %s edits a quiet condition trigger without reviving old slots",
    async (mutationPath) => {
      const { storePath } = await makeStorePath();
      const lastRealRunAt = Date.parse("2026-12-03T07:40:00Z");
      const lastQuietEvalAt = Date.parse("2026-12-08T07:40:00Z");
      const editAt = Date.parse("2026-12-08T19:07:00Z");
      const offScheduleCheckAt = Date.parse("2026-12-09T00:38:00Z");
      const nextScheduledSlotAt = Date.parse("2026-12-09T07:40:00Z");
      const postEditMissedAt = Date.parse("2026-12-09T09:00:00Z");

      vi.setSystemTime(editAt);
      const declarationKey =
        mutationPath === "declarative convergence" ? "daily-quiet-watch" : undefined;
      await writeCronStoreSnapshot({
        storePath,
        jobs: [
          {
            ...watcher({
              name: "daily quiet watcher",
              schedule: { kind: "cron", expr: "40 7 * * *", tz: "UTC", staggerMs: 0 },
              trigger: { script: "json({ fire: false })" },
              ...(declarationKey ? { declarationKey } : {}),
            }),
            id: "daily-quiet-watcher",
            createdAtMs: lastRealRunAt - 86_400_000,
            updatedAtMs: lastQuietEvalAt,
            state: {
              lastRunAtMs: lastRealRunAt,
              lastRunStatus: "ok",
              lastTriggerEvalAtMs: lastQuietEvalAt,
              lastTriggerFireAtMs: lastRealRunAt,
              triggerEvalCount: 5,
              triggerState: { seen: 5 },
              nextRunAtMs: nextScheduledSlotAt,
            },
          },
        ],
      });

      const evaluate = vi.fn(async () => evaluated(true));
      const h = await createHarness({
        storePath,
        evaluateCronTrigger: evaluate,
        cronConfig: undefined,
      });

      if (mutationPath === "ordinary update") {
        await h.cron.update("daily-quiet-watcher", {
          trigger: { script: "/* cosmetic edit */ json({ fire: false })" },
        });
      } else {
        await h.cron.add(
          watcher({
            name: "daily quiet watcher",
            declarationKey,
            schedule: { kind: "cron", expr: "40 7 * * *", tz: "UTC", staggerMs: 0 },
            trigger: { script: "/* cosmetic edit */ json({ fire: false })" },
          }),
        );
      }

      const persistedAfterEdit = await readStoredJob(storePath, "daily-quiet-watcher");
      expect(persistedAfterEdit?.state.triggerState).toBeUndefined();
      expect(persistedAfterEdit?.state.triggerEvalCount).toBeUndefined();
      expect(persistedAfterEdit?.state.lastTriggerEvalAtMs).toBeUndefined();
      expect(persistedAfterEdit?.state.lastTriggerFireAtMs).toBeUndefined();
      expect(persistedAfterEdit?.state.scheduleActivatedAtMs).toBe(editAt);
      expect(persistedAfterEdit?.state.nextRunAtMs).toBe(nextScheduledSlotAt);

      expect(
        isRunnableJob({
          job: persistedAfterEdit!,
          nowMs: offScheduleCheckAt,
          allowCronMissedRunByLastRun: true,
        }),
      ).toBe(false);

      await h.restart(offScheduleCheckAt);
      expect(evaluate).not.toHaveBeenCalled();
      expect(h.cron.getJob("daily-quiet-watcher")?.state.nextRunAtMs).toBe(nextScheduledSlotAt);

      expect(
        isRunnableJob({
          job: (await readStoredJob(storePath, "daily-quiet-watcher"))!,
          nowMs: postEditMissedAt,
          allowCronMissedRunByLastRun: true,
        }),
      ).toBe(true);
    },
  );
});
