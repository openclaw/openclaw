import { afterEach, expect, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { readCronRunHistoryPageForTests } from "./run-history.test-support.js";
import type { CronEvent } from "./service.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite } from "./service.test-harness.js";
import { type CronAddOptions, type CronServiceDeps } from "./service/state.js";
import { loadCronStore } from "./store.js";
import { cronStoreKey } from "./store/key.js";
import type { CronJobCreate, CronRunOutcome } from "./types.js";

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
  // Child-suite teardown runs before the root harness deletes stores and restores timers.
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

async function completeWatcherRun(params: Awaited<ReturnType<typeof pendingWatcher>>) {
  params.complete();
  expect(await params.run).toEqual({ ok: true, ran: true });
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

export {
  createHarness,
  evaluated,
  expectScheduled,
  expectUnevaluated,
  completeWatcherRun,
  installHarnessCleanup,
  mainWatcher,
  pendingEvaluation,
  pendingWatcher,
  readHistory,
  readStoredJob,
  runWhenDue,
  watcher,
  logger,
  makeStorePath,
  type Evaluator,
  type Harness,
  type CronEventContext,
};
