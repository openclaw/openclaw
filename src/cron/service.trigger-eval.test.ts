import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createParticipationTestAuthority } from "../agents/participation-ceiling.test-support.js";
import { captureGatewayAuthPolicy } from "../gateway/auth-policy.js";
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
import { applyJobPatch } from "./service/jobs.js";
import { createCronRunHandle, finishCronRun } from "./service/run-history.js";
import { waitForCronRunQueue } from "./service/run-queue.js";
import { captureCronSchedulerWakeForTest } from "./service/scheduler-actor.test-support.js";
import {
  createCronServiceState,
  type CronAddOptions,
  type CronServiceDeps,
  type CronUpdateOptions,
} from "./service/state.js";
import { isRunnableJob } from "./service/timer-runnable.js";
import { onTimer } from "./service/timer.test-support.js";
import { loadCronStore } from "./store.js";
import { cronStoreKey } from "./store/key.js";
import { inspectActiveCronRunReceipt } from "./store/run-receipt-store.test-support.js";
import type { CronJobCreate } from "./types.js";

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
    ...createCronServiceWithStateForTest(deps),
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
      Object.assign(h, createCronServiceWithStateForTest(deps));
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
  Object.assign(h, createCronServiceWithStateForTest(h.deps));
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

async function pendingWatcher(overrides: Partial<CronJobCreate>, options?: CronAddOptions) {
  const started = createDeferred();
  const completion = createDeferred();
  const evaluateCronTrigger = vi.fn(async () =>
    evaluated(true, { state: { owner: "completed evaluation" } }),
  );
  const script = overrides.payload?.kind === "script";
  const runPayload = vi.fn(async () => {
    started.resolve();
    await completion.promise;
    return script
      ? { status: "ok" as const, stateChanged: true, state: { owner: "obsolete payload" } }
      : { status: "ok" as const, summary: "done" };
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
      expect(signal.aborted).toBe(true);
      expect(h.runSessionEvent).not.toHaveBeenCalled();
      expect(h.enqueueSystemEvent).not.toHaveBeenCalled();
      expect(h.runIsolatedAgentJob).not.toHaveBeenCalled();
      expect(h.events.filter((event) => event.action === "finished")).toEqual([
        expect.objectContaining({
          status: "error",
          error:
            mutation === "remove"
              ? "Cron job removed by operator."
              : "Cron job disabled by operator.",
        }),
      ]);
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

  it("backs off evaluator errors without reporting webhook delivery or publishing private failure details", async () => {
    const sendCronWebhook = vi.fn();
    const h = await createHarness({
      evaluateCronTrigger: async () => ({
        kind: "error",
        code: "timeout",
        error: "deadline exceeded",
      }),
      sendCronWebhook,
    });
    const job = await h.cron.add(
      watcher({ delivery: { mode: "webhook", to: "https://example.invalid/hook" } }),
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
    const schedule = { kind: "every", everyMs: 45_000 } as const;
    const labels = { displayName: "Build ready", description: "Notify once" };
    const current = pending.h.cron.getJob(pending.jobId)!;
    const updated = await pending.h.cron.update(
      pending.jobId,
      { enabled: true, delivery: { mode: "none" }, schedule, ...labels },
      {
        operatorSource: {
          ...operatorSource,
          sourceRunId: "browser-save",
          snapshot: { ...operatorSource.snapshot, modelPolicy: undefined },
        },
        operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
          ...current,
          schedule,
        }),
      },
    );
    expect(updated.operatorSource?.source.sourceRunId).toBe("browser-save");
    await finishWatcherRun({ ...pending, recover: false });
    const job = pending.h.cron.getJob(pending.jobId);
    expect(job).toMatchObject({ ...labels, schedule });
    expect(job?.enabled).toBe(false);
    expect(job?.state.nextRunAtMs).toBeUndefined();
  });

  const gatewaySource = {
    version: 1,
    kind: "gateway",
    agentId: "main",
    sourceRunId: "create",
    snapshot: operatorRecoverySnapshotFixture("owner", "device"),
  } as const;

  const grantedSource = {
    ...gatewaySource,
    snapshot: operatorRecoverySnapshotFixture("owner", "device", {
      grant: { pluginId: "fixture", grantId: "unchanged" },
    }),
  };

  type PendingWatcher = Awaited<ReturnType<typeof pendingWatcher>>;
  async function saveWatcherSource(
    { h, jobId }: PendingWatcher,
    schedule: CronJobCreate["schedule"] | undefined,
    options: Pick<CronAddOptions, "operatorSource" | "directGatewayCapture"> & {
      editorProfileId?: string;
    },
  ) {
    const current = h.cron.getJob(jobId)!;
    return h.cron.update(jobId, schedule ? { schedule } : { enabled: true }, {
      ...options,
      operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
        ...current,
        schedule: schedule ?? current.schedule,
      }),
    });
  }

  async function expectWatcherCompletion(pending: PendingWatcher, armed: boolean) {
    await finishWatcherRun({ ...pending, recover: false });
    const saved = pending.h.cron.getJob(pending.jobId)!;
    expect(saved.enabled).toBe(armed);
    expect(saved.state.nextRunAtMs).toEqual(armed ? expect.any(Number) : undefined);
    return saved;
  }

  it.each(["attach", "renew"])("disarms after an enabled save (%s)", async (source) => {
    const pending = await pendingWatcher(
      {},
      source === "renew" ? { operatorSource: gatewaySource } : undefined,
    );
    await saveWatcherSource(pending, undefined, {
      operatorSource: { ...gatewaySource, sourceRunId: "renew" },
      directGatewayCapture: true,
    });
    const saved = await expectWatcherCompletion(pending, false);
    expect(saved.operatorSource?.source.sourceRunId).toBe("renew");
  });

  it.each(["before", "after"])(
    "disarms after an admin description edit %s the owner interval edit",
    async (order) => {
      const pending = await pendingWatcher(
        { schedule: { kind: "every", everyMs: 30_000 } },
        { operatorSource: gatewaySource, directGatewayCapture: true },
      );
      const { h, jobId } = pending;
      const schedule = { kind: "every", everyMs: 45_000 } as const;
      const describeJob = () =>
        h.cron.update(jobId, { description: "Updated" }, { editorProfileId: "other" });
      if (order === "before") {
        await describeJob();
      }
      await saveWatcherSource(pending, schedule, {
        operatorSource: { ...gatewaySource, sourceRunId: "renew" },
        directGatewayCapture: true,
        editorProfileId: "owner",
      });
      if (order === "after") {
        await describeJob();
      }
      expect(await expectWatcherCompletion(pending, false)).toMatchObject({
        description: "Updated",
        schedule,
      });
    },
  );

  const firstDevice = { deviceId: "first", key: "a".repeat(64) };
  const secondDevice = { deviceId: "second", key: "b".repeat(64) };
  const directSource = {
    ...gatewaySource,
    snapshot: operatorRecoverySnapshotFixture("owner", "current", {
      device: firstDevice,
      sharedGeneration: "original",
      scopes: ["operator.admin"],
    }),
  };
  const intervalCases = [
    { label: "first direct grant", direct: undefined, armed: false },
    { label: "new device", direct: true, armed: false },
    { label: "reduced scopes", direct: true, armed: true },
    { label: "new generation", direct: true, armed: true },
    { label: "rotated credential", direct: true, armed: true },
    { label: "changed model policy", direct: true, armed: true },
    { label: "legacy grant", direct: undefined, armed: false },
    { label: "inherited", direct: false, armed: true },
  ] as const;
  it.each(intervalCases)("interval renewal with $label", async ({ label, direct, armed }) => {
    const operatorSource = direct ? directSource : grantedSource;
    const pending = await pendingWatcher(
      { schedule: { kind: "every", everyMs: 30_000 } },
      label === "first direct grant" ? undefined : { operatorSource, directGatewayCapture: direct },
    );
    const snapshot = direct
      ? operatorRecoverySnapshotFixture("owner", label === "new generation" ? "new" : "current", {
          device: label === "new device" ? secondDevice : firstDevice,
          sharedGeneration: label === "rotated credential" ? "rotated" : "original",
          modelPolicy:
            label === "changed model policy"
              ? {
                  models: [{ provider: "first", model: "test" }],
                  allowed: { exact: ["first/test"], wildcards: [] },
                  denied: { exact: [], wildcards: [] },
                }
              : undefined,
          scopes: [label === "reduced scopes" ? "operator.write" : "operator.admin"],
        })
      : operatorSource.snapshot;
    await saveWatcherSource(
      pending,
      { kind: "every", everyMs: 45_000 },
      {
        directGatewayCapture: true,
        operatorSource: { ...operatorSource, sourceRunId: "renew", snapshot },
      },
    );
    const saved = await expectWatcherCompletion(pending, armed);
    expect(saved.operatorSource?.source.sourceRunId).toBe("renew");
  });

  it.each([{ name: "Renamed" }, { failureAlert: false }] as const)(
    "disarms a command watcher after editing %j",
    async (edit) => {
      const pending = await pendingWatcher({ payload: { kind: "command", argv: ["check"] } });
      await pending.h.cron.update(pending.jobId, edit);
      expect(await expectWatcherCompletion(pending, false)).toMatchObject(edit);
    },
  );

  it("keeps the new prompt armed after an interval and name change", async () => {
    const pending = await pendingWatcher({
      name: "staging",
      schedule: { kind: "every", everyMs: 30_000 },
      payload: { kind: "agentTurn", message: "Check the service named in the header" },
    });
    const edit = { name: "production", schedule: { kind: "every", everyMs: 45_000 } } as const;
    await pending.h.cron.update(pending.jobId, edit);
    expect(await expectWatcherCompletion(pending, true)).toMatchObject(edit);
  });

  it.each(["update", "redeclaration"])(
    "disarms after a cron expression edit during the run (%s)",
    async (edit) => {
      const original = watcher({
        declarationKey: edit === "redeclaration" ? "watch-build" : undefined,
        trigger: { script: "fire", once: true },
        delivery: { mode: "none" },
        schedule: { kind: "cron", expr: "0 * * * *" },
      });
      const pending = await pendingWatcher(original);
      const { h, jobId } = pending;
      const schedule = { kind: "cron", expr: "15 * * * *" } as const;
      if (original.declarationKey) {
        expect(await h.cron.add({ ...original, schedule })).toMatchObject({
          id: jobId,
          updated: true,
        });
      } else {
        await h.cron.update(jobId, { schedule });
        await h.cron.update(jobId, { displayName: "Renamed watcher" });
      }
      expect((await expectWatcherCompletion(pending, false)).schedule).toMatchObject(schedule);
    },
  );

  const editedCron = { kind: "cron", expr: "*/2 * * * * *", tz: "UTC", staggerMs: 0 } as const;
  const originalCron = { ...editedCron, expr: "* * * * * *" };

  it("disarms a cron edit under an unchanged direct grant", async () => {
    const pending = await pendingWatcher(
      { schedule: originalCron },
      { operatorSource: grantedSource, directGatewayCapture: true },
    );
    await saveWatcherSource(pending, editedCron, {
      operatorSource: { ...grantedSource, sourceRunId: "renew" },
      directGatewayCapture: true,
    });
    expect((await expectWatcherCompletion(pending, false)).schedule).toEqual(editedCron);
  });

  const messageEdit = { payload: { kind: "agentTurn", message: "replacement" } } as const;
  function queueCompletion(pending: PendingWatcher) {
    return async () => {
      const editing = pending.h.state.op;
      pending.complete();
      await vi.waitFor(() => expect(pending.h.state.op).not.toBe(editing));
    };
  }

  it("disarms when completion queues behind the first cron edit", async () => {
    const pending = await pendingWatcher({ schedule: originalCron });
    const { h, jobId } = pending;
    await h.cron.updateWithPrecondition(jobId, { schedule: editedCron }, queueCompletion(pending));
    expect((await expectWatcherCompletion(pending, false)).schedule).toEqual(editedCron);
  });

  it.each([
    { first: { schedule: { ...editedCron, tz: "Europe/Paris" } } },
    { first: { schedule: { ...editedCron, staggerMs: 500 } } },
    { first: { schedule: editedCron }, second: messageEdit },
    { first: messageEdit, second: { schedule: editedCron } },
    {
      first: { schedule: editedCron, ...messageEdit },
      second: { payload: { kind: "agentTurn", message: "base message" } as const },
    },
  ])("preserves a replacement cron schedule after a run (%j)", async ({ first, second }) => {
    const pending = await pendingWatcher({ schedule: originalCron });
    const { h, jobId } = pending;
    await h.cron.update(jobId, first);
    if (second) {
      await h.cron.updateWithPrecondition(jobId, second, queueCompletion(pending));
    }
    expect(await expectWatcherCompletion(pending, true)).toMatchObject({ ...first, ...second });
  });

  it.each(["before", "after"])("keeps a scope reduction %s a cron edit armed", async (order) => {
    const pending = await pendingWatcher(
      { schedule: originalCron },
      { operatorSource: directSource, directGatewayCapture: true },
    );
    const reduced = { ...directSource.snapshot, scopes: ["operator.write"] };
    const reduceFirst = order === "before";
    await saveWatcherSource(pending, reduceFirst ? undefined : editedCron, {
      directGatewayCapture: true,
      operatorSource: {
        ...directSource,
        sourceRunId: "first",
        snapshot: reduceFirst ? reduced : directSource.snapshot,
      },
    });
    await saveWatcherSource(pending, reduceFirst ? editedCron : undefined, {
      directGatewayCapture: true,
      operatorSource: { ...directSource, sourceRunId: "second", snapshot: reduced },
    });
    expect((await expectWatcherCompletion(pending, true)).schedule).toEqual(editedCron);
  });

  it.each([
    { client: "cli", profile: "owner", schedule: editedCron, armed: false },
    { client: "browser", profile: "owner", schedule: editedCron, armed: false },
    { client: "reduced scopes", profile: "owner", schedule: editedCron, armed: true },
    { client: "new generation", profile: "owner", schedule: editedCron, armed: true },
    { client: "retained", profile: "other", schedule: editedCron, armed: true },
    { client: "retained", profile: "other", schedule: undefined, armed: true },
    { client: "cli", profile: "other", schedule: editedCron, armed: true },
    { client: "inherited", profile: "owner", schedule: editedCron, armed: true },
    { client: "inherited to direct", profile: "owner", schedule: editedCron, armed: true },
    { client: "participant", profile: "owner", schedule: editedCron, armed: true },
  ])("saves across clients %j", async ({ client, profile, schedule, armed }) => {
    const direct = [
      "cli",
      "browser",
      "inherited to direct",
      "reduced scopes",
      "new generation",
    ].includes(client);
    const snapshot =
      client === "participant"
        ? createParticipationTestAuthority({
            kind: "send",
            profileId: "owner",
            sessionKey: "agent:main:invited",
          }).recoverySnapshot!
        : operatorRecoverySnapshotFixture("owner", "current", {
            sourceIngress: client === "cli" ? "internal" : "control-ui",
            device: firstDevice,
            scopes: ["operator.admin"],
          });
    const operatorSource = { ...gatewaySource, snapshot };
    const pending = await pendingWatcher(
      { schedule: originalCron },
      { operatorSource, directGatewayCapture: client === "inherited to direct" ? undefined : true },
    );
    const retained = client === "retained";
    if (retained && !schedule) {
      await saveWatcherSource(pending, editedCron, { operatorSource, editorProfileId: "owner" });
    }
    await saveWatcherSource(pending, schedule, {
      editorProfileId: retained ? profile : undefined,
      directGatewayCapture: direct ? true : undefined,
      operatorSource: retained
        ? operatorSource
        : {
            ...operatorSource,
            sourceRunId: "save",
            snapshot: direct
              ? operatorRecoverySnapshotFixture(
                  profile,
                  client === "new generation" ? "new" : "current",
                  {
                    sourceIngress: "control-ui",
                    device: client === "browser" ? secondDevice : firstDevice,
                    scopes: [client === "reduced scopes" ? "operator.write" : "operator.admin"],
                  },
                )
              : snapshot,
          },
    });
    const saved = await expectWatcherCompletion(pending, armed);
    expect(saved.operatorSource?.source.sourceRunId).toBe(retained ? "create" : "save");
    expect(saved.operatorSource?.source.snapshot.profileId).toBe(retained ? "owner" : profile);
  });

  it.each([
    { save: "attach with edit", run: undefined, grants: ["device"], armed: false },
    { save: "attach separately", run: undefined, grants: [undefined, "device"], armed: true },
    { save: "attach session", run: null, grants: ["device"], armed: true },
    { save: "same session run", run: "create", grants: ["device"], armed: false },
    { save: "new session run", run: "save-0", grants: ["device"], armed: true },
    { save: "replace grant", run: "create", grants: ["device", "other"], armed: true },
  ])("respects the execution source across a cron edit ($save)", async ({ run, grants, armed }) => {
    const session = run !== undefined;
    const sessionKey = "agent:main:main";
    const source = (sourceRunId: string, device: string) => ({
      version: 1 as const,
      agentId: "main",
      ...(session ? { sessionKey } : { kind: "gateway" as const }),
      sourceRunId,
      snapshot: operatorRecoverySnapshotFixture("owner", device),
    });
    const pending = await pendingWatcher(
      { schedule: originalCron, owner: session ? { sessionKey, accountId: "work" } : undefined },
      session
        ? {
            operatorSource: run ? source("create", "device") : undefined,
            sourceConversation: { sessionKey, sessionId: "parent" },
            scheduledToolPolicy: {
              version: 1,
              mode: "account",
              ownerSessionKey: sessionKey,
              ownerAccountId: "work",
            },
          }
        : undefined,
    );
    for (const [index, grant] of grants.entries()) {
      const runId = run ?? "save";
      const saved = await saveWatcherSource(pending, index === 0 ? editedCron : undefined, {
        directGatewayCapture: !session && grant ? true : undefined,
        operatorSource: grant ? source(runId, grant) : undefined,
      });
      expect(saved.operatorSource?.source.sourceRunId).toBe(grant ? runId : undefined);
    }
    expect((await expectWatcherCompletion(pending, armed)).schedule).toEqual(editedCron);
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

  const modelEdit = { payload: { kind: "agentTurn", model: "second/test" } } as const;
  it("advances a quiet check when only the payload is replaced", async () => {
    const h = await createHarness({
      evaluateCronTrigger: async ({ job }) => {
        await h.cron.update(job.id, modelEdit);
        return evaluated(false);
      },
    });
    const job = await h.cron.add(watcher({ trigger: { script: "fire", once: true } }));
    vi.setSystemTime(job.state.nextRunAtMs!);
    await onTimer(h.state);
    await onTimer(h.state);
    expect(h.cron.getJob(job.id)).toMatchObject({
      ...modelEdit,
      enabled: true,
      state: { triggerEvalCount: 1, nextRunAtMs: Date.now() + 30_000 },
    });
    expect(h.runIsolatedAgentJob).not.toHaveBeenCalled();
  });

  it.each([
    { schedule: { kind: "every", everyMs: 60_000 }, edit: messageEdit, delay: 60_000 },
    { schedule: originalCron, edit: modelEdit, delay: 30_000 },
  ] as const)(
    "advances the completed $schedule.kind check after an automatic task replacement",
    async ({ schedule, edit, delay }) => {
      const h = await createHarness({
        evaluateCronTrigger: async () => evaluated(true),
        runIsolatedAgentJob: async ({ job }) => {
          await h.cron.update(job.id, edit);
          return { status: "ok", nextCheck: { delayMs: 3_600_000 } };
        },
      });
      const job = await h.cron.add(
        watcher({
          trigger: { script: "fire", once: true },
          schedule,
          pacing: { max: "2h" },
          delivery: { mode: "none" },
        }),
      );
      vi.setSystemTime(job.state.nextRunAtMs!);
      await onTimer(h.state);
      expect(h.cron.getJob(job.id)).toMatchObject({
        ...edit,
        enabled: true,
        state: { lastRunStatus: "ok", nextRunAtMs: Date.now() + delay },
      });
      vi.setSystemTime(Date.now() + 1_000);
      await onTimer(h.state);
      expect(h.events.filter((event) => event.action === "finished")).toHaveLength(1);
    },
  );

  it("keeps the provider reset when another operator changes the description", async () => {
    const reset = Date.now() + 3_600_000;
    const h = await createHarness({
      evaluateCronTrigger: async () => evaluated(true),
      runIsolatedAgentJob: async ({ job }) => {
        await h.cron.update(job.id, { description: "Updated" }, { editorProfileId: "other" });
        return { status: "error", error: "429", rateLimitResetAt: reset };
      },
    });
    const job = await h.cron.add(
      watcher({ trigger: { script: "fire", once: true }, delivery: { mode: "none" } }),
      { operatorSource: gatewaySource, directGatewayCapture: true },
    );
    await runWhenDue(h.cron, job.id);
    const saved = h.cron.getJob(job.id)!;
    expect(saved).toMatchObject({
      description: "Updated",
      operatorSource: { source: gatewaySource },
    });
    expect(saved.state.nextRunAtMs).toBeGreaterThanOrEqual(reset);
  });

  function deliverySource(
    requestHost: string | undefined,
    scoped: boolean,
    change?: "generation" | "scopes" | "equivalent" | "device",
  ) {
    const browserOrigin = requestHost ? { requestHost, origin: "https://ui.example" } : undefined;
    const verifiedIdentity = "owner@example.test";
    const policy = captureGatewayAuthPolicy(
      {
        gateway: {
          controlUi: { allowedOrigins: ["https://ui.example"] },
          auth: {
            mode: "trusted-proxy",
            trustedProxy: { userHeader: "x-user", allowUsers: [verifiedIdentity] },
            identityScopes: {
              [verifiedIdentity]:
                change === "equivalent"
                  ? ["operator.write", "operator.approvals", "operator.cron"]
                  : ["operator.write", "operator.approvals"],
            },
          },
        },
      },
      { role: "operator", authMethod: "trusted-proxy", verifiedIdentity, browserOrigin },
    );
    const grantGeneration = change === "generation" ? "changed" : policy.grantGeneration;
    const scopes =
      change === "scopes" ? ["operator.write"] : ["operator.write", "operator.approvals"];
    return {
      ...gatewaySource,
      snapshot: operatorRecoverySnapshotFixture("owner", grantGeneration, {
        grant: scoped ? grantedSource.snapshot.grant : null,
        scopes: requestHost ? scopes.toReversed() : scopes,
        sourceIngress: requestHost ? "control-ui" : "internal",
        device: change === "device" ? secondDevice : firstDevice,
        authPolicy: {
          generation: "",
          grantGeneration,
          role: "operator",
          authMethod: "trusted-proxy",
          verifiedIdentity,
          browserOrigin,
        },
      }),
    };
  }

  const reduced = { change: "scopes", status: "ok", armed: true } as const;
  const switchDevice = { change: "device", scoped: false, status: "ok" } as const;
  const deliveryCases = [
    { label: "direct device switch", direct: true, armed: false, ...switchDevice },
    { label: "legacy device switch", direct: undefined, armed: true, ...switchDevice },
    { label: "legacy ok", direct: undefined, scoped: false, status: "ok", armed: false },
    { label: "legacy error", direct: undefined, scoped: false, status: "error", armed: true },
    { label: "unknown", direct: undefined, scoped: false, status: "unknown", armed: true },
    { label: "error", direct: true, scoped: true, status: "error", armed: true },
    { label: "client change", direct: true, scoped: true, status: "ok", armed: false },
    {
      label: "new grant",
      change: "generation",
      direct: true,
      scoped: true,
      status: "ok",
      armed: true,
    },
    { label: "reduced scopes", direct: true, scoped: true, ...reduced },
    { label: "no grant, reduced scopes", direct: true, scoped: false, ...reduced },
    { label: "inherited", direct: false, scoped: false, status: "ok", armed: true },
    { label: "inherited grant", direct: false, scoped: true, status: "ok", armed: true },
    { label: "legacy reduced scopes", direct: undefined, scoped: true, ...reduced },
    {
      label: "reduced scopes error",
      direct: true,
      scoped: false,
      change: "scopes",
      status: "error",
      armed: true,
    },
    {
      label: "equivalent grant",
      direct: undefined,
      scoped: true,
      change: "equivalent",
      status: "ok",
      armed: false,
    },
    { label: "legacy grant error", direct: undefined, scoped: true, status: "error", armed: true },
    { label: "legacy grant success", direct: undefined, scoped: true, status: "ok", armed: false },
  ] as const;
  it.each(deliveryCases)("delivery on $label", async (scenario) => {
    const { direct, scoped, status, armed } = scenario;
    const reset = Date.now() + 3_600_000;
    const operatorSource = deliverySource(direct ? undefined : "first.example", scoped);
    const renewed = deliverySource(
      "second.example",
      scoped,
      "change" in scenario ? scenario.change : undefined,
    );
    const h = await createHarness({
      evaluateCronTrigger: async () => evaluated(true),
      runIsolatedAgentJob: async ({ job }) => {
        const delivery = { mode: "announce", channel: "matrix", to: "new-room" } as const;
        await h.cron.update(
          job.id,
          { delivery },
          {
            directGatewayCapture: true,
            operatorSource: { ...renewed, sourceRunId: "save" },
            operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
              ...h.cron.getJob(job.id)!,
              delivery,
            }),
          },
        );
        if (status === "error") {
          return { status, error: "429", rateLimitResetAt: reset };
        }
        return { status: "ok", delivered: status === "unknown" ? undefined : true };
      },
    });
    const job = await h.cron.add(
      watcher({
        trigger: { script: "fire", once: true },
        delivery: { mode: "announce", channel: "matrix", to: "old-room" },
      }),
      { operatorSource, directGatewayCapture: direct },
    );
    await runWhenDue(h.cron, job.id);
    const saved = h.cron.getJob(job.id)!;
    expect(saved.delivery?.to).toBe("new-room");
    expect(saved.state.lastRunStatus).toBe(status === "error" ? "error" : "ok");
    expect(saved.enabled).toBe(armed);
    if (status === "error") {
      expect(saved.state.nextRunAtMs).toBeGreaterThanOrEqual(reset);
    } else if (status === "unknown") {
      expect(readHistory(h.storePath, job.id)[0]?.completionStatus).toBe("unknown");
      expect(saved.state.nextRunAtMs).toBeTypeOf("number");
    } else {
      expect(readHistory(h.storePath, job.id)[0]?.completionStatus).toBe("succeeded");
      expect(saved.state.nextRunAtMs).toEqual(armed ? expect.any(Number) : undefined);
    }
  });

  const retryEdits = ["timer", "repeat", "early", "overdue", "prompt", "inherited prompt"];
  it.each(retryEdits)("replacement retry on %s", async (edit) => {
    const reset = Date.now() + 3_600_000;
    const inherited = edit === "inherited prompt";
    const promptOnly = edit === "prompt" || inherited;
    let nextCheck: number | undefined;
    let changeId: string | undefined;
    let receiptId: string | undefined;
    const h = await createHarness({
      evaluateCronTrigger: async () => evaluated(true),
      runIsolatedAgentJob: async ({ job }) => {
        if (
          job.payload.kind === "agentTurn" &&
          (promptOnly ? job.payload.message === "replacement" : job.payload.model === "second/test")
        ) {
          return { status: "ok", delivered: true };
        }
        const patch = {
          payload: promptOnly ? messageEdit.payload : modelEdit.payload,
          ...(edit === "repeat" ? { trigger: { script: "fire", once: false } } : {}),
        };
        let renewal: CronUpdateOptions | undefined;
        if (inherited) {
          const revised = structuredClone(h.cron.getJob(job.id)!);
          applyJobPatch(revised, patch, { cronConfig: h.deps.cronConfig });
          renewal = {
            directGatewayCapture: false,
            operatorSource: { ...gatewaySource, sourceRunId: "renew" },
            operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(revised),
          };
        }
        const saved = await h.cron.update(job.id, patch, renewal);
        nextCheck = saved.state.nextRunAtMs;
        changeId = saved.state.runningScheduleChangeId;
        receiptId = saved.state.runningReceiptId;
        if (edit === "overdue") {
          vi.setSystemTime(nextCheck! + 1);
        }
        return { status: "error", error: "429 rate limited", rateLimitResetAt: reset };
      },
    });
    const job = await h.cron.add(
      watcher({
        trigger: { script: "fire", once: true },
        payload: { kind: "agentTurn", model: "first/test", message: "check" },
        delivery: { mode: "none" },
      }),
      inherited ? { operatorSource: gatewaySource, directGatewayCapture: false } : undefined,
    );
    if (promptOnly || edit === "timer" || edit === "repeat") {
      vi.setSystemTime(job.state.nextRunAtMs!);
      await onTimer(h.state);
    } else {
      await h.cron.run(job.id, "if-enabled");
    }
    const saved = h.cron.getJob(job.id)!;
    expect(saved.state.lastError).toContain("429 rate limited");
    expect(saved).toMatchObject({
      enabled: true,
      payload: promptOnly
        ? { model: "first/test", message: "replacement" }
        : { model: "second/test" },
      state: { lastRunStatus: "error" },
    });
    if (inherited) {
      expect(saved.operatorSource?.source.sourceRunId).toBe("renew");
    }
    expect(nextCheck).toBeLessThan(reset);
    if (promptOnly) {
      expect(saved.state.nextRunAtMs).toBeGreaterThanOrEqual(reset);
    } else if (edit === "early") {
      expect(receiptId).toBeTypeOf("string");
      expect(changeId).toBeTypeOf("string");
      expect(changeId).not.toBe(receiptId);
      expect(saved.state.runningScheduleChangeId).toBe(changeId);
      expect(nextCheck).toBeGreaterThan(Date.now());
      expect(saved.state.nextRunAtMs).toBe(nextCheck);
    } else {
      expect(nextCheck).toBe(edit === "overdue" ? Date.now() - 1 : Date.now());
      expect(saved.state.nextRunAtMs).toBe(Date.now() + 30_000);
      expect(h.events.find((event) => event.action === "finished")?.nextRunAtMs).toBe(
        saved.state.nextRunAtMs,
      );
    }
    expect(await h.cron.run(job.id, "due")).toMatchObject({ ran: false });
    const due = saved.state.nextRunAtMs;
    expect(await runWhenDue(h.cron, job.id)).toEqual({ ok: true, ran: true });
    const finished = h.cron.getJob(job.id)!;
    expect(finished).toMatchObject({
      enabled: edit === "repeat",
      state: { lastRunAtMs: due, lastRunStatus: "ok" },
    });
    expect(finished.state.runningScheduleChangeId).toBeUndefined();
  });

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

  it("evaluates a new every trigger right after the save and sends its failure to the owner", async () => {
    const evaluateCronTrigger = vi.fn<Evaluator>(async () => ({
      kind: "error",
      code: "internal_error",
      error: "Cannot read properties of undefined (reading 'trim')",
    }));
    const runCronFailureRepair = vi.fn<NonNullable<CronServiceDeps["runCronFailureRepair"]>>(
      async () => undefined,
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

      await s.tick();
      expect(evaluateCronTrigger).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(runCronFailureRepair).toHaveBeenCalledOnce());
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

  it("checks an edited interval watcher before its obsolete busy retry", async () => {
    const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const }));
    const s = await startWatchers({
      isExecutionIdle: () => false,
      evaluateCronTrigger: async () => evaluated(true),
      runIsolatedAgentJob,
    });
    try {
      const job = await s.cron.add(
        watcher({ schedule: { kind: "every", everyMs: 30_000 }, idleOnly: true }),
      );
      await s.tick();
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
      "calls fetch_page(), which is not a built-in tool or a tool in this job's payload.toolsAllow",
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
