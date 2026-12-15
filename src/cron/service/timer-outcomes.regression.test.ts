import { expect, it, vi } from "vitest";
import {
  createCronRegressionState as createCronServiceState,
  createDefaultIsolatedRunner,
  createDueIsolatedJob,
  createIsolatedRegressionJob,
  noopLogger,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import type { RestartRecoveryOperatorSource } from "../../gateway/operator-run-recovery-source.codec.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { runCronCommandJob } from "../command-runner.js";
import { resolveCronRunErrorReason } from "../run-error-reason.js";
import * as schedule from "../schedule.js";
import { cronScriptFailureMetadata } from "../script-failure.js";
import { loadCronStore, saveCronStore } from "../store.js";
import { cronStoreKey } from "../store/key.js";
import type { CronJobExecutionResult, CronStoredJob } from "../types.js";
import { finalizeUpdatedJob } from "./jobs-mutation.js";
import {
  computeJobNextRunAtMs,
  needsCronTimerMaintenance,
  recomputeSingleJobForMaintenance,
  resolveJobErrorBackoffUntilMs,
} from "./jobs-scheduling.js";
import { update } from "./ops-mutations.js";
import type { CronServiceDeps, DeferredCronNotifications } from "./state.js";
import { runPostPersistCronNotifications } from "./store.js";
import { authorCronRunCompletion } from "./timer-job-runner.js";
import { applyJobResult, applyOutcomeToAuthoritativeJob } from "./timer-outcomes.js";
import { isRunnableJob } from "./timer-runnable.js";
import { onTimer, runMissedJobs } from "./timer.test-support.js";

const timerRegressionFixtures = setupCronRegressionFixtures({ prefix: "cron-outcomes-" });
const startedAt = Date.parse("2026-10-05T00:00:00.000Z");
const meaningfulResult = {
  outcome: "progress",
  summary: "First report ready.",
  atMs: startedAt + 10,
};

it("retains the last meaningful result across quiet checks and execution failures", () => {
  const { job, apply } = outcomeFixture(startedAt);
  apply({ status: "ok", result: { outcome: "progress", summary: "First report ready." } });
  expect(job.state.lastMeaningfulResult).toEqual(meaningfulResult);
  for (const outcome of [
    { status: "ok", result: { outcome: "no_change" } },
    {
      status: "error",
      error: "Run failed",
      result: { outcome: "done", summary: "Premature result." },
    },
  ] as const) {
    apply({ ...outcome, startedAt: startedAt + 100, endedAt: startedAt + 120 });
    expect(job.state.lastRunAtMs).toBe(startedAt + 100);
    expect(job.state.lastDurationMs).toBe(20);
    expect(job.state.lastMeaningfulResult).toEqual(meaningfulResult);
  }
});

function outcomeFixture(
  runAt: number,
  overrides: Partial<CronStoredJob> = {},
  deps: Partial<Parameters<typeof createCronServiceState>[0]> = {},
) {
  const job = {
    ...createIsolatedRegressionJob({
      id: "outcome",
      name: "outcome",
      scheduledAt: runAt,
      schedule: { kind: "every", everyMs: 60_000, anchorMs: runAt },
      payload: { kind: "agentTurn", message: "report" },
    }),
    ...overrides,
  };
  const state = createCronServiceState({
    storePath: `/tmp/cron-${job.id}.json`,
    nowMs: () => runAt,
    runIsolatedAgentJob: createDefaultIsolatedRunner(),
    ...deps,
  });
  const deferredNotifications: DeferredCronNotifications = [];
  const apply = (
    result: Omit<Parameters<typeof applyJobResult>[2], "startedAt" | "endedAt" | "errorReason"> &
      Partial<Pick<Parameters<typeof applyJobResult>[2], "startedAt" | "endedAt">>,
    options: Partial<Parameters<typeof applyJobResult>[3]> = {},
  ) =>
    applyJobResult(
      state,
      job,
      {
        startedAt: runAt,
        endedAt: runAt + 10,
        ...result,
        errorReason: resolveCronRunErrorReason(
          result.error,
          result.provider,
          result.errorClassification,
        ),
      },
      { deferredNotifications, ...options },
    );
  return { state, job, apply, deferredNotifications };
}

function restartFailure() {
  return {
    status: "error",
    error: "Gateway restarting.",
    errorClassification: { kind: "aborted" },
    interruptedByRestart: true,
    endedAt: startedAt + 1,
  } as const;
}

function triggerOutcomeFixture() {
  const { state, job, deferredNotifications } = outcomeFixture(startedAt, {
    trigger: { script: "return { fire: false }" },
    delivery: { mode: "none" },
    failureAlert: { after: 1 },
    state: { scheduleErrorCount: 2 },
  });
  const finish = (
    result: CronJobExecutionResult,
    opts: Omit<Parameters<typeof applyOutcomeToAuthoritativeJob>[3], "deferredNotifications"> = {},
  ) => {
    const at = job.state.nextRunAtMs ?? startedAt;
    applyOutcomeToAuthoritativeJob(
      state,
      job,
      {
        ...authorCronRunCompletion(job, result),
        job: structuredClone(job),
        jobId: job.id,
        errorReason: resolveCronRunErrorReason(
          result.error,
          result.provider,
          result.errorClassification,
        ),
        startedAt: at,
        endedAt: at + 10,
      },
      { deferredNotifications, ...opts },
    );
  };
  const tick = (fired: boolean) =>
    finish({ status: "ok", triggerEval: { fired, stateChanged: false } });
  return { job, finish, tick, deferredNotifications };
}

const evalTimeout = {
  status: "error",
  error: "deadline exceeded",
  ...cronScriptFailureMetadata("trigger", "timeout"),
  triggerEval: { fired: false, stateChanged: false },
} as const;

it.each([
  ["payload failure", false, false, 1],
  ["payload failure followed by a trigger timeout", false, true, 2],
  ["required delivery failure followed by a trigger timeout", true, true, 1],
] as const)("a quiet tick preserves a %s", (_label, delivery, timeout, errors) => {
  const { job, finish, tick } = triggerOutcomeFixture();
  tick(true);
  if (delivery) {
    job.delivery = { mode: "announce" };
  }
  finish({
    ...(delivery
      ? ({ status: "ok", delivered: false, deliveryError: "delivery failed" } as const)
      : ({ status: "error", error: "payload failed" } as const)),
    triggerEval: { fired: true, stateChanged: false },
  });
  expect(job.state.failureAlertIncident?.scope).toBe("run");
  if (timeout) {
    finish(evalTimeout);
  }
  const before = structuredClone(job.state);
  expect(before.failureAlertIncident?.scope).toBe("run");
  tick(false);
  expect(job.state).toMatchObject({
    lastStatus: "error",
    lastRunStatus: "error",
    lastError: timeout ? evalTimeout.error : "payload failed",
    lastRunAtMs: before.lastRunAtMs,
    consecutiveErrors: errors,
    scheduleErrorCount: 0,
    failureAlertIncident: before.failureAlertIncident,
    lastFailureAlertAtMs: before.lastFailureAlertAtMs,
    triggerEvalCount: timeout ? 4 : 3,
  });
  finish(evalTimeout);
  expect(job.state.consecutiveErrors).toBe(errors + 1);
});

it("recovers a live trigger failure without notification detail on the next quiet tick", () => {
  const { job, finish, tick, deferredNotifications } = triggerOutcomeFixture();
  finish({
    status: "error",
    error: "evaluation failed",
    triggerEval: { fired: false, stateChanged: false },
  });
  expect(deferredNotifications).toHaveLength(1);
  expect(job.state.consecutiveErrors).toBe(1);
  expect.soft(job.state.failureAlertIncident?.scope).toBe("trigger");
  tick(false);
  expect.soft(job.state.failureAlertIncident).toBeUndefined();
  expect(job.state.consecutiveErrors).toBe(0);
});

it("only a current quiet evaluation recovers a trigger-only incident", () => {
  const { job, finish, tick } = triggerOutcomeFixture();
  finish(evalTimeout);
  const previous = structuredClone(job.state);
  finish(
    { status: "ok", triggerEval: { fired: false, stateChanged: false } },
    { triggerStateRetired: true },
  );
  expect(job.state).toMatchObject({
    lastRunStatus: "error",
    lastStatus: "error",
    lastError: evalTimeout.error,
    consecutiveErrors: 1,
    failureAlertIncident: previous.failureAlertIncident,
    triggerEvalCount: 1,
  });
  tick(false);
  expect(job.state.consecutiveErrors).toBe(0);
  expect(job.state.failureAlertIncident).toBeUndefined();
  expect(job.state.lastFailureAlertAtMs).toBeUndefined();
  expect(job.state.lastStatus).toBeUndefined();
  expect(job.state.lastRunStatus).toBeUndefined();
  expect(job.state.lastError).toBeUndefined();
  expect(job.state.lastErrorReason).toBeUndefined();
  expect(job.state.lastRunAtMs).toBe(previous.lastRunAtMs);
  finish(evalTimeout);
  expect(job.state.consecutiveErrors).toBe(1);
});

it("only resets schedule errors after a quiet tick computes a valid next slot", () => {
  const { job, finish, tick } = triggerOutcomeFixture();
  finish(
    { status: "ok", triggerEval: { fired: false, stateChanged: false } },
    {
      request: { preserveCadence: true, scheduleOwnershipAtMs: startedAt },
    },
  );
  expect(job.state.scheduleErrorCount).toBe(2);
  job.schedule = { kind: "cron", expr: "invalid" };
  tick(false);
  expect(job.enabled).toBe(false);
  expect(job.state.scheduleErrorCount).toBe(3);
  expect(job.state.autoDisabled?.reason).toBe("schedule-errors");
});

it("keeps the last successful run unchanged on a clean no-fire tick", () => {
  const { job, tick } = triggerOutcomeFixture();
  tick(true);
  const runAt = job.state.lastRunAtMs;
  tick(false);
  expect(job.state).toMatchObject({
    lastRunAtMs: runAt,
    lastRunStatus: "ok",
    lastStatus: "ok",
    consecutiveErrors: 0,
    scheduleErrorCount: 0,
    triggerEvalCount: 2,
  });
  expect(job.state.failureAlertIncident).toBeUndefined();
});

it("clears the failure streak and incident when a fired payload succeeds", () => {
  const { job, finish, tick } = triggerOutcomeFixture();
  finish({
    status: "error",
    error: "payload failed",
    triggerEval: { fired: true, stateChanged: false },
  });
  expect(job.state.consecutiveErrors).toBe(1);
  expect(job.state.failureAlertIncident).toBeDefined();
  tick(true);
  expect(job.state).toMatchObject({ lastRunStatus: "ok", lastStatus: "ok", consecutiveErrors: 0 });
  expect(job.state.lastError).toBeUndefined();
  expect(job.state.failureAlertIncident).toBeUndefined();
  expect(job.state.lastFailureAlertAtMs).toBeUndefined();
});

it("neither increments nor forgives prior failures on a restart interruption", () => {
  const { job, finish, tick, deferredNotifications } = triggerOutcomeFixture();
  job.state.consecutiveErrors = 2;
  finish(restartFailure());
  expect(job.state.consecutiveErrors).toBe(2);
  tick(false);
  expect(job.state).toMatchObject({
    lastRunStatus: "error",
    lastStatus: "error",
    lastError: "cron: job interrupted by gateway restart",
    consecutiveErrors: 2,
  });
  expect(job.enabled).toBe(true);
  expect(job.state.failureAlertIncident).toBeUndefined();
  expect(deferredNotifications).toEqual([]);
});

it("preserves a deferred one-shot restart retry through schedule maintenance", () => {
  const { state, job, apply, deferredNotifications } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(startedAt - 1_000).toISOString() },
    state: { consecutiveErrors: 0 },
  });
  apply(restartFailure());
  const slot = job.state.nextRunAtMs!;
  expect(slot).toBeGreaterThan(startedAt);
  const nowMs = slot + 1;
  const retryAtMs = nowMs + 120_000;
  job.state.admissionDeferred = {
    reason: "Waiting after restart",
    sinceMs: nowMs,
    attempts: 1,
    retryAtMs,
  };
  job.state.startupCatchupAtMs = undefined;
  expect(needsCronTimerMaintenance(job, nowMs)).toBe(false);
  expect(
    recomputeSingleJobForMaintenance(
      state,
      job,
      { nowMs, recomputeExpired: true, deferredNotifications },
      { reservations: new Map(), isJobActive: () => false },
    ),
  ).toBe(false);
  expect(job.state.nextRunAtMs).toBe(slot);
  expect(isRunnableJob({ job, nowMs: retryAtMs - 1 })).toBe(false);
  expect(isRunnableJob({ job, nowMs: retryAtMs })).toBe(true);
});

const operatorSource: RestartRecoveryOperatorSource = {
  version: 1,
  agentId: "main",
  sessionKey: "agent:main:watcher-owner",
  sourceRunId: "creator-run",
  snapshot: {
    profileId: "fixture-operator",
    scopes: ["operator.write"],
    assignedRole: null,
    githubLogin: null,
    grant: null,
    aliasBindingIds: [],
    authPolicy: {
      generation: "",
      grantGeneration: "fixture-generation",
      role: "operator",
      authMethod: "token",
    },
    controlUiAdmin: true,
    localOperator: false,
    sourceIngress: "control-ui",
  },
};

it.each(["aborted", "internal_error"] as const)(
  "a key-linked watcher whose condition ends with %s stays enabled",
  (code) => {
    const { job, apply } = outcomeFixture(startedAt, {
      trigger: { script: "return { fire: false }" },
      operatorSource: { source: operatorSource, executionRevision: "fixture-revision" },
    });
    apply({
      status: "error",
      error: `cron trigger evaluation failed (${code})`,
      ...cronScriptFailureMetadata("trigger", code),
    });
    expect(job.enabled).toBe(true);
    expect(job.state.nextRunAtMs).toBeDefined();
    expect(job.state.autoDisabled).toBeUndefined();
  },
);

it.each([false, true])("never invents an event retry slot during outcome replay=%s", (replay) => {
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "event", source: "mcp-events", options: {} },
    state: { sourceIdentity: "source-generation" },
  });
  apply(
    { status: "error", error: "rate limit", endedAt: startedAt + 1 },
    replay ? { replay: true, replaySchedule: { nextRunAtMs: startedAt + 60_000 } } : {},
  );
  expect(job.enabled).toBe(true);
  expect(job.state.lastRunStatus).toBe("error");
  expect(job.state.consecutiveErrors).toBe(1);
  expect(job.state.nextRunAtMs).toBeUndefined();
  expect(job.state.sourceIdentity).toBe("source-generation");
});

it.each([
  { priorErrors: 0, restart: false },
  { priorErrors: 9, restart: false },
  { priorErrors: 10, restart: false },
  { priorErrors: 0, restart: true },
  { priorErrors: 9, restart: true },
])(
  "preserves $priorErrors failures after interruption (restart: $restart)",
  ({ priorErrors, restart }) => {
    const { job, apply, deferredNotifications } = outcomeFixture(startedAt, {
      state: { consecutiveErrors: priorErrors },
      failureAlert: { after: 1, cooldownMs: 0 },
    });
    apply({ ...restartFailure(), interruptedByRestart: restart });

    expect(job).toMatchObject({
      enabled: true,
      state: {
        lastError: restart ? "cron: job interrupted by gateway restart" : "Gateway restarting.",
        lastRunStatus: "error",
        consecutiveErrors: priorErrors,
      },
    });
    expect(job.state.autoDisabled).toBeUndefined();
    expect(job.state.failureAlertIncident).toBeUndefined();
    const nextRunAtMs = startedAt + (priorErrors === 0 ? (restart ? 30_001 : 60_000) : 3_600_001);
    expect(job.state.nextRunAtMs).toBe(nextRunAtMs);
    expect(needsCronTimerMaintenance(job, startedAt + 60_000)).toBe(false);
    expect(needsCronTimerMaintenance(job, nextRunAtMs)).toBe(false);
    expect(isRunnableJob({ job, nowMs: nextRunAtMs - 1 })).toBe(false);
    expect(isRunnableJob({ job, nowMs: nextRunAtMs })).toBe(true);
    expect(deferredNotifications).toEqual([]);
  },
);

it("caps restart recovery independently for each recurring slot, including provider backoff", () => {
  const everyMs = 3_600_000;
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "every", everyMs, anchorMs: startedAt },
  });
  for (const slot of [startedAt, startedAt + everyMs]) {
    apply({ ...restartFailure(), startedAt: slot, endedAt: slot + 1 });
    const retry = slot + 30_001;
    expect(job.state.nextRunAtMs).toBe(retry);
    let attempt = retry;
    if (slot === startedAt) {
      apply({
        status: "error",
        error: "429 rate limit exceeded",
        startedAt: retry,
        endedAt: retry + 1,
      });
      const backoff = job.state.nextRunAtMs;
      expect(backoff).toBeGreaterThan(retry);
      expect(backoff).toBeLessThan(slot + everyMs);
      attempt = backoff! + 5_000;
      job.state.nextRunAtMs = attempt;
    }
    apply({ ...restartFailure(), startedAt: attempt, endedAt: attempt + 1 });
    expect(job.state.nextRunAtMs).toBe(slot + everyMs);
  }
});

it("holds a legacy two-second restart retry until the error backoff expires", () => {
  const { job, apply } = outcomeFixture(startedAt);
  apply(restartFailure());
  const early = startedAt + 2_001;
  job.state.nextRunAtMs = early;
  job.state.startupCatchupAtMs = early;
  expect(isRunnableJob({ job, nowMs: early })).toBe(false);
  expect(isRunnableJob({ job, nowMs: startedAt + 30_001 })).toBe(true);
});

it.each([
  { priorErrors: 2.5, delayMs: 60_000, nextErrors: 3 },
  { priorErrors: "invalid", delayMs: 30_000, nextErrors: 1 },
  { priorErrors: Number.NaN, delayMs: 30_000, nextErrors: 1 },
  { priorErrors: Infinity, delayMs: 30_000, nextErrors: 1 },
  { priorErrors: 0, delayMs: 30_000, nextErrors: 1 },
  { priorErrors: undefined, delayMs: 30_000, nextErrors: 1 },
])(
  "uses the admission floor for a restart with $priorErrors failures",
  ({ priorErrors, delayMs, nextErrors }) => {
    const { job, apply, deferredNotifications } = outcomeFixture(startedAt);
    Object.assign(job.state, { consecutiveErrors: priorErrors });
    apply(restartFailure());

    const nextRunAtMs = startedAt + 1 + delayMs;
    expect(job.state.nextRunAtMs).toBe(nextRunAtMs);
    expect(resolveJobErrorBackoffUntilMs(job)).toBe(nextRunAtMs);
    expect(job.state.consecutiveErrors).toBe(priorErrors);
    expect(isRunnableJob({ job, nowMs: nextRunAtMs - 1 })).toBe(false);
    expect(isRunnableJob({ job, nowMs: nextRunAtMs })).toBe(true);
    expect(job.enabled).toBe(true);
    expect(deferredNotifications).toEqual([]);

    expect(() =>
      apply({
        status: "error",
        error: "Synthetic failure",
        startedAt: nextRunAtMs,
        endedAt: nextRunAtMs + 1,
      }),
    ).not.toThrow();
    expect(job.state.consecutiveErrors).toBe(nextErrors);
    expect(job.enabled).toBe(true);
    expect(job.state.nextRunAtMs).toBeGreaterThan(nextRunAtMs);
  },
);

it.each([false, true])(
  "preserves every cadence after a restart retry (explicit anchor: %s)",
  (explicitAnchor) => {
    const everyMs = 12 * 60 * 60 * 1_000;
    const { job, apply } = outcomeFixture(startedAt, {
      createdAtMs: startedAt,
      schedule: { kind: "every", everyMs, ...(explicitAnchor ? { anchorMs: startedAt } : {}) },
      state: { consecutiveErrors: 0 },
    });
    apply(restartFailure());
    const retryAtMs = startedAt + 30_001;
    expect(job.state.nextRunAtMs).toBe(retryAtMs);
    apply({ status: "ok", startedAt: retryAtMs, endedAt: retryAtMs + 10 });
    expect(job.state.consecutiveErrors).toBe(0);
    expect(job.state.nextRunAtMs).toBe(startedAt + everyMs);
  },
);

it("preserves every cadence after a transient recurring retry succeeds", () => {
  const scheduledAt = Date.parse("2026-05-29T02:28:00.000Z");
  const everyTwelveHoursMs = 12 * 60 * 60 * 1_000;
  const retryStartedAt = scheduledAt + 1_001;

  const { job, apply } = outcomeFixture(retryStartedAt, {
    schedule: { kind: "every", everyMs: everyTwelveHoursMs, anchorMs: scheduledAt },
    state: { nextRunAtMs: retryStartedAt, consecutiveErrors: 1 },
  });
  apply({ status: "ok", endedAt: retryStartedAt });
  expect(job.state.lastStatus).toBe("ok");
  expect(job.state.nextRunAtMs).toBe(scheduledAt + everyTwelveHoursMs);
});

it.each([
  ["every", { kind: "every", everyMs: 60 * 60_000, anchorMs: startedAt }],
  ["cron", { kind: "cron", expr: "0 6,10,14,18 * * 1-5", tz: "UTC" }],
] as const)("runs a %s job on its first slot after the provider's reset", (_, jobSchedule) => {
  const resetAt = startedAt + 6 * 24 * 60 * 60 * 1000 + 30 * 60_000;
  const { job, apply, deferredNotifications } = outcomeFixture(startedAt, {
    schedule: jobSchedule,
    failureAlert: { after: 1, cooldownMs: 0 },
  });
  apply({
    status: "error",
    error: "429 rate limited",
    provider: "openai",
    rateLimitResetAt: resetAt,
  });
  expect(job.enabled).toBe(true);
  expect(job.state.nextRunAtMs).toBe(computeJobNextRunAtMs(job, resetAt - 1));
  for (const nowMs of [startedAt + 10 * 60_000, startedAt + 2 * 60 * 60_000]) {
    expect(needsCronTimerMaintenance(job, nowMs)).toBe(false);
  }
  expect(deferredNotifications.map((notice) => notice.kind)).toContain("failure-alert");
});

it.each([
  ["every", { kind: "every", everyMs: 60 * 60_000, anchorMs: startedAt }],
  ["cron", { kind: "cron", expr: "0 6,10,14,18 * * 1-5", tz: "UTC" }],
] as const)("a forced success returns a parked %s job to its cadence", (_, jobSchedule) => {
  const resetAt = startedAt + 6 * 24 * 60 * 60 * 1000 + 30 * 60_000;
  const { job, apply, deferredNotifications } = outcomeFixture(
    startedAt,
    { schedule: jobSchedule, failureAlert: { after: 1, cooldownMs: 0 } },
    { resolveUserTimezone: () => "UTC" },
  );
  apply({
    status: "error",
    error: "429 rate limited",
    provider: "openai",
    rateLimitResetAt: resetAt,
  });
  const parkedAtMs = job.state.nextRunAtMs;
  expect(parkedAtMs).toBeGreaterThan(resetAt);
  const alert = deferredNotifications.find((notice) => notice.kind === "failure-alert");
  expect(alert?.kind === "failure-alert" && alert.payload.text).toContain(
    jobSchedule.kind === "every" ? "Next run: 2026-10-11 01:00 UTC" : "Next run: 2026-10-12 ",
  );

  const forcedAt = startedAt + 65 * 60_000;
  apply(
    { status: "ok", startedAt: forcedAt, endedAt: forcedAt + 10 },
    { scheduleMode: "preserve" },
  );
  const nextRunAtMs = computeJobNextRunAtMs(job, forcedAt + 10, { preserveEveryAnchor: true });
  expect(nextRunAtMs).toBeLessThan(startedAt + 24 * 60 * 60 * 1000);
  expect(job.state.nextRunAtMs).toBe(nextRunAtMs);
  expect(job.state.forcePreservedNextRunAtMs).toBeUndefined();
  expect(needsCronTimerMaintenance(job, forcedAt + 20)).toBe(false);
  expect(isRunnableJob({ job, nowMs: nextRunAtMs! })).toBe(true);
});

it.each([
  { resetMs: undefined, retryMs: 30_010, alert: false },
  { resetMs: -1, retryMs: 30_010, alert: false },
  { resetMs: 20_000, retryMs: 30_010, alert: false },
  { resetMs: 3_600_000, retryMs: 3_600_000, alert: true },
])("keeps a one-shot retry past its provider reset ($resetMs)", ({ resetMs, retryMs, alert }) => {
  const { job, apply, deferredNotifications } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(startedAt).toISOString() },
    failureAlert: { after: 1, cooldownMs: 0 },
  });
  apply({
    status: "error",
    error: "429 rate limited",
    provider: "openai",
    rateLimitResetAt: resetMs === undefined ? undefined : startedAt + resetMs,
  });
  expect(job.enabled).toBe(true);
  expect(job.state.consecutiveErrors).toBe(1);
  expect(job.state.nextRunAtMs).toBe(startedAt + retryMs);
  expect(deferredNotifications.some((notice) => notice.kind === "failure-alert")).toBe(alert);
});

it("moves a quick retry to a reset just past its backoff instead of the next daily slot", () => {
  const resetAt = startedAt + 45_000;
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "cron", expr: "0 6 * * *", tz: "UTC" },
  });
  apply({
    status: "error",
    error: "429 rate limited",
    provider: "openai",
    rateLimitResetAt: resetAt,
  });
  expect(job.state.nextRunAtMs).toBe(resetAt);
});

it.each([
  { path: "isolated", expr: "0 6,10,14,18 * * 1-5", resetMs: 6 * 24 * 60 * 60_000 + 30 * 60_000 },
  { path: "session-target", expr: "0 6,10,14,18 * * 1-5", resetMs: 6 * 24 * 60 * 60_000 },
  { path: "isolated", expr: "*/5 * * * *", resetMs: 20 * 60_000 + 30_000 },
  { path: "isolated", expr: "at", resetMs: 60 * 60_000 },
  { path: "session-target", expr: "at", resetMs: 60 * 60_000 },
] as const)(
  "keeps the $path job ($expr) at its first slot after the provider's reset across restart",
  async ({ path, expr, resetMs }) => {
    const store = timerRegressionFixtures.makeStorePath();
    const now = Date.parse("2026-08-03T06:00:00.000Z");
    const resetAt = now + resetMs;
    const job: CronStoredJob = {
      ...createIsolatedRegressionJob({
        id: `rate-limited-${path}`,
        name: "rate limited",
        scheduledAt: now,
        schedule:
          expr === "at"
            ? { kind: "at", at: new Date(now).toISOString() }
            : { kind: "cron", expr, tz: "UTC", staggerMs: 0 },
        payload: { kind: "agentTurn", message: "report" },
        state: { nextRunAtMs: now },
      }),
      ...(path === "session-target" ? { sessionTarget: "session:agent:main:target" as const } : {}),
    };
    await saveCronStore(store.storePath, { version: 1, jobs: [job] });
    const run = vi.fn(async (): ReturnType<CronServiceDeps["runIsolatedAgentJob"]> => ({
      status: "error" as const,
      error: "429 rate limited",
      provider: "openai",
      rateLimitResetAt: resetAt,
    }));
    const state = createCronServiceState({
      storePath: store.storePath,
      nowMs: () => now,
      runIsolatedAgentJob: run,
      runSessionEvent: run,
    });
    await onTimer(state);
    expect(run).toHaveBeenCalledOnce();
    const [persisted] = (await loadCronStore(store.storePath)).jobs;
    const expectedNext = expr === "at" ? resetAt : computeJobNextRunAtMs(job, resetAt - 1);
    expect(persisted?.state.nextRunAtMs).toBe(expectedNext);

    const missedSlot = expr === "at" ? now + 30_000 : computeJobNextRunAtMs(job, now)!;
    let restartedAt = missedSlot + 1_000;
    const restarted = createCronServiceState({
      storePath: store.storePath,
      nowMs: () => restartedAt,
      runIsolatedAgentJob: run,
      runSessionEvent: run,
    });
    if (expr === "at" && path === "isolated") {
      const paused = await update(state, job.id, { enabled: false });
      expect(paused.state.nextRunAtMs).toBeUndefined();
      const resumed = await update(restarted, job.id, { enabled: true });
      expect(resumed.state.nextRunAtMs).toBe(resetAt);
    }
    await runMissedJobs(restarted, { deferAgentWork: true });
    expect((await loadCronStore(store.storePath)).jobs[0]?.state.nextRunAtMs).toBe(expectedNext);
    if (expr === "at") {
      await onTimer(restarted);
      expect(run).toHaveBeenCalledOnce();
      run.mockResolvedValueOnce({ status: "ok" });
      restartedAt = resetAt;
      await onTimer(restarted);
      expect(run).toHaveBeenCalledTimes(2);
      expect((await loadCronStore(store.storePath)).jobs[0]).toMatchObject({
        enabled: false,
        state: { lastRunStatus: "ok", consecutiveErrors: 0 },
      });
    }
  },
);

it.each(["timer maintenance", "startup catch-up"] as const)(
  "persists schedule auto-disable before notifying during %s",
  async (path) => {
    const store = timerRegressionFixtures.makeStorePath();
    const now = Date.parse("2026-08-01T11:00:00.000Z");
    const malformed = createIsolatedRegressionJob({
      id: `malformed-${path}`,
      name: `malformed ${path}`,
      scheduledAt: now,
      schedule: { kind: "cron", expr: "invalid" },
      payload: { kind: "agentTurn", message: "malformed" },
      state: { scheduleErrorCount: 2 },
    });
    const jobs =
      path === "startup catch-up"
        ? [
            createDueIsolatedJob({ id: "due-startup-catch-up", nowMs: now, nextRunAtMs: now }),
            malformed,
          ]
        : [malformed];
    await saveCronStore(store.storePath, { version: 1, jobs });

    const order: string[] = [];
    const enqueueSessionEvent = vi.fn(() => {
      const persisted = openOpenClawStateDatabase()
        .db.prepare("SELECT enabled FROM cron_jobs WHERE store_key = ? AND job_id = ?")
        .get(cronStoreKey(store.storePath), malformed.id) as { enabled: number };
      expect(persisted.enabled).toBe(0);
      order.push("notify");
    });
    const state = createCronServiceState({
      storePath: store.storePath,
      nowMs: () => now,
      enqueueSessionEvent,
      runIsolatedAgentJob: createDefaultIsolatedRunner(),
    });
    if (path === "startup catch-up") {
      await runMissedJobs(state);
    } else {
      await onTimer(state);
    }

    expect(order).toEqual(["notify"]);
    expect(state.store?.jobs.find((job) => job.id === malformed.id)?.enabled).toBe(false);
    expect(
      (await loadCronStore(store.storePath)).jobs.find((job) => job.id === malformed.id),
    ).toMatchObject({ enabled: false });
  },
);

it("records failure diagnostics and keeps the job scheduled on its tenth consecutive failure", async () => {
  const enqueueSessionEvent = vi.fn();
  const sendCronFailureAlert = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(
    async () => undefined,
  );
  const log = { ...noopLogger, warn: vi.fn() };
  const diagnostics = {
    summary: "exec stderr tail",
    entries: [
      {
        ts: startedAt,
        source: "exec",
        severity: "error",
        message: "exec stderr tail",
        exitCode: 1,
      },
    ],
  } satisfies NonNullable<Parameters<typeof applyJobResult>[2]["diagnostics"]>;
  const { state, job, apply, deferredNotifications } = outcomeFixture(
    startedAt,
    { state: { consecutiveErrors: 8 }, failureAlert: { after: 10, cooldownMs: 0 } },
    { enqueueSessionEvent, sendCronFailureAlert, log },
  );
  apply({ status: "error", error: "ninth failure", diagnostics: structuredClone(diagnostics) });
  expect(job.enabled).toBe(true);
  expect(job.state.consecutiveErrors).toBe(9);
  expect(job.state.autoDisabled).toBeUndefined();
  expect(deferredNotifications).toHaveLength(0);
  expect(job.state.lastDiagnostics).toEqual(diagnostics);
  expect(job.state.lastDiagnosticSummary).toBe("exec stderr tail");
  expect(log.warn).toHaveBeenCalledWith(
    {
      jobId: job.id,
      jobName: job.name,
      error: "ninth failure",
      diagnosticsSummary: "exec stderr tail",
    },
    "cron: job run returned error status",
  );

  apply({
    status: "error",
    error: "tenth failure",
    startedAt: startedAt + 60_000,
    endedAt: startedAt + 60_010,
  });
  expect(job.enabled).toBe(true);
  expect(job.state.nextRunAtMs).toBeGreaterThan(startedAt + 60_010);
  expect(job.state.autoDisabled).toBeUndefined();
  expect(deferredNotifications).toHaveLength(1);
  await runPostPersistCronNotifications(state, structuredClone(deferredNotifications));
  expect(sendCronFailureAlert).toHaveBeenCalledOnce();
  expect(sendCronFailureAlert.mock.calls[0]?.[0].payload.text).toContain(
    'Automation "outcome" failed 10 times in a row',
  );
  expect(enqueueSessionEvent).not.toHaveBeenCalled();
});

it("replaces the retained end when a manual failure schedules a retry", () => {
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(startedAt - 2_000).toISOString() },
    state: { oneShotEnded: true },
  });
  apply({ status: "error", error: "429 rate limit exceeded" }, { scheduleMode: "preserve" });
  expect(job.state.nextRunAtMs).toBeGreaterThan(startedAt);
  expect(job.state.oneShotEnded).toBeUndefined();
});

it.each([
  { failure: "command exited with code 1", argv: [process.execPath, "-e", "process.exit(1)"] },
  { failure: "ENOENT", argv: ["openclaw-command-that-does-not-exist"] },
])("rearms a source-bound one-shot on Enable after $failure", async ({ argv, failure }) => {
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(startedAt).toISOString() },
    payload: { kind: "command", argv },
    operatorSource: { source: operatorSource, executionRevision: "fixture-revision" },
  });
  const result = await runCronCommandJob({ job });
  expect(result.error).toContain(failure);
  expect(result.errorClassification?.kind).toBe("permanent");
  apply(result);
  expect(job.enabled).toBe(false);
  expect(job.state.nextRunAtMs).toBeUndefined();
  const nextJob = { ...structuredClone(job), enabled: true };
  const now = startedAt + 60_000;
  finalizeUpdatedJob({
    job,
    nextJob,
    now,
    schedulingInputsRequested: true,
    scheduleChanged: false,
  });
  expect(nextJob.state.nextRunAtMs).toBe(now);
});

it("keeps a future occurrence out of History when an early manual run is permanently refused", () => {
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(startedAt + 60_000).toISOString() },
    operatorSource: { source: operatorSource, executionRevision: "fixture-revision" },
  });
  apply(
    { status: "error", errorClassification: { kind: "permanent" } },
    { scheduleMode: "preserve" },
  );
  expect(job.enabled).toBe(false);
  expect(job.state.oneShotEnded).toBeUndefined();
});

it.each([
  { name: "stale", options: { scheduleOwnership: "stale" } },
  { name: "forced", options: { scheduleMode: "preserve" } },
] as const)("keeps a $name schedule enabled while alerting on its tenth failure", ({ options }) => {
  const { job, apply, deferredNotifications } = outcomeFixture(startedAt, {
    state: { consecutiveErrors: 9, nextRunAtMs: startedAt + 60_000 },
  });

  apply({ status: "error", error: "tenth failure" }, options);

  expect(job.enabled).toBe(true);
  expect(job.state.consecutiveErrors).toBe(10);
  expect(job.state.autoDisabled).toBeUndefined();
  expect(deferredNotifications).toHaveLength(1);
});

it.each([
  { status: "ok", throws: true, at: "2026-03-02T12:00:00.000Z", durationMs: 50 },
  { status: "error", throws: true, at: "2026-03-02T12:05:00.000Z", durationMs: 25 },
  { status: "ok", throws: false, at: "2026-04-13T15:40:00.000Z", durationMs: 50 },
  { status: "error", throws: false, at: "2026-04-13T15:45:00.000Z", durationMs: 25 },
] as const)(
  "retains $status without inventing a next slot (schedule throws: $throws; #30905, #66019)",
  ({ status, throws, at, durationMs }) => {
    const caseStartedAt = Date.parse(at);
    const endedAt = caseStartedAt + durationMs;
    const { job, apply } = outcomeFixture(
      caseStartedAt,
      {
        schedule: {
          kind: "cron",
          expr: "0 7 * * *",
          tz: throws ? "Invalid/Timezone" : "Asia/Shanghai",
        },
        state: { nextRunAtMs: caseStartedAt - 1_000, runningAtMs: caseStartedAt - 500 },
      },
      { nowMs: () => endedAt },
    );
    const nextRunSpy = throws
      ? undefined
      : vi.spyOn(schedule, "computeNextRunAtMs").mockReturnValue(undefined);
    try {
      const shouldDelete = apply({
        status,
        ...(status === "ok"
          ? { delivered: true }
          : { error: throws ? "synthetic failure" : "429 rate limit exceeded" }),
        endedAt,
      });
      expect(shouldDelete).toBe(false);
      expect(job.state.runningAtMs).toBeUndefined();
      expect(job.state.lastRunAtMs).toBe(caseStartedAt);
      expect(job.state.lastStatus).toBe(status);
      expect(job.state.consecutiveErrors).toBe(status === "error" ? 1 : 0);
      expect(job.state.nextRunAtMs).toBeUndefined();
      expect(job.enabled).toBe(true);
      if (throws) {
        expect(job.state.scheduleErrorCount).toBe(1);
        expect(job.state.lastError).toMatch(/^schedule error:/);
      }
    } finally {
      nextRunSpy?.mockRestore();
    }
  },
);

it.each([
  {
    id: "permanent-script-failure",
    payload: { kind: "script", script: "throw new Error('request timed out')" },
    error: "cron script failed after a tool side effect: request timed out",
    errorClassification: { kind: "permanent" },
    expectedReason: undefined,
    expectedRetryMs: undefined,
  },
  {
    id: "transient-script-timeout",
    payload: { kind: "script", script: "while (true) {}" },
    error: "cron script payload failed (timeout): wall-clock timeout exceeded",
    errorClassification: { kind: "reason", reason: "timeout" },
    expectedReason: "timeout",
    expectedRetryMs: 30_000,
  },
  {
    id: "transient-agent-transport",
    payload: { kind: "agentTurn", message: "ping" },
    error: "stream disconnected before completion: upstream reset",
    provider: "anthropic",
    errorClassification: undefined,
    expectedReason: "timeout",
    expectedRetryMs: 30_000,
  },
] as const)(
  "applies bounded retry classification for $id",
  ({ payload, error, provider, errorClassification, expectedReason, expectedRetryMs }) => {
    const endedAt = startedAt + 500;
    const { job, apply } = outcomeFixture(
      startedAt,
      {
        schedule: { kind: "at", at: new Date(startedAt).toISOString() },
        payload,
        state: { runningAtMs: startedAt },
      },
      { nowMs: () => endedAt },
    );

    apply({
      status: "error",
      error,
      provider,
      ...(errorClassification ? { errorClassification } : {}),
      executionStarted: true,
      endedAt,
    });

    expect(job.state.lastErrorReason).toBe(expectedReason);
    expect(job.state.nextRunAtMs).toBe(
      expectedRetryMs === undefined ? undefined : endedAt + expectedRetryMs,
    );
    expect(job.enabled).toBe(expectedRetryMs !== undefined);
  },
);

it.each(["ok", "error"] as const)("force run preserves the every cadence after %s", (status) => {
  const nowMs = Date.now();
  const everyMs = 24 * 60 * 60 * 1_000;
  const lastScheduledRunMs = nowMs - 6 * 60 * 60 * 1_000;
  const expectedNextMs = lastScheduledRunMs + everyMs;

  const { job, apply } = outcomeFixture(nowMs, {
    schedule: { kind: "every", everyMs, anchorMs: lastScheduledRunMs - everyMs },
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    delivery: undefined,
    payload: { kind: "systemEvent", text: "daily check-in" },
    state: { lastRunAtMs: lastScheduledRunMs, nextRunAtMs: expectedNextMs },
  });

  apply(
    {
      status,
      ...(status === "error" ? { error: "429 rate limit exceeded" } : {}),
      endedAt: nowMs + 2_000,
    },
    { scheduleMode: "preserve" },
  );

  expect(job.state.lastRunAtMs).toBe(nowMs);
  expect(job.state.lastStatus).toBe(status);
  expect(job.state.nextRunAtMs).toBe(expectedNextMs);
});

function parentPause(
  reason: "archived" | "removed" = "archived",
  parentSessionKey = "agent:main:dashboard:parent",
) {
  return {
    status: "skipped",
    error: `paused: parent ${reason}`,
    parentUnavailable: { reason, parentSessionKey },
  } as const;
}

const pauseNotice = expect.objectContaining({
  kind: "auto-disabled",
  text: "paused: parent archived",
});

it("pauses a parent-linked job once when its parent conversation is gone", () => {
  const { job, apply, deferredNotifications } = outcomeFixture(startedAt);
  apply(parentPause());
  expect(job.enabled).toBe(false);
  expect(job.state.nextRunAtMs).toBeUndefined();
  expect(deferredNotifications).toEqual([pauseNotice]);
  apply(parentPause());
  expect(deferredNotifications).toHaveLength(1);
});

it("sends one notice when an alert route also reports skipped runs", () => {
  const { job, apply, deferredNotifications } = outcomeFixture(startedAt, {
    failureAlert: { after: 1, cooldownMs: 0, includeSkipped: true },
  });
  apply(parentPause());
  expect(job.enabled).toBe(false);
  expect(deferredNotifications).toEqual([pauseNotice]);
});

it.each(["legacy", "owner"] as const)(
  "sends a %s pause notice to the agent, not its gone conversation",
  async (origin) => {
    const parentSessionKey = "agent:ops:dashboard:parent";
    const enqueueSessionEvent = vi.fn();
    const { state, apply, deferredNotifications } = outcomeFixture(
      startedAt,
      {
        agentId: undefined,
        ...(origin === "owner"
          ? { owner: { sessionKey: parentSessionKey } }
          : { sessionKey: parentSessionKey }),
      },
      { enqueueSessionEvent },
    );
    apply(parentPause("archived", parentSessionKey));
    await runPostPersistCronNotifications(state, structuredClone(deferredNotifications));
    expect(enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
      "paused: parent archived",
      expect.objectContaining({ agentId: "ops", sessionKey: undefined, createIfMissing: true }),
    );
  },
);

it("sends the pause notice for a one-shot job too", () => {
  const { job, apply, deferredNotifications } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(startedAt).toISOString() },
  });
  apply(parentPause("removed"));
  expect(job.enabled).toBe(false);
  expect(deferredNotifications.filter((notice) => notice.kind === "auto-disabled")).toHaveLength(1);
});

it("leaves a newer operator edit alone when a pause result is stale", () => {
  const { job, apply, deferredNotifications } = outcomeFixture(startedAt);
  apply(parentPause(), { scheduleOwnership: "stale" });
  expect(job.enabled).toBe(true);
  expect(deferredNotifications.filter((notice) => notice.kind === "auto-disabled")).toEqual([]);
});

it("tells an unrouted job's agent session once per sign-in outage and keeps it scheduled", async () => {
  const enqueueSessionEvent = vi.fn();
  const { state, job, apply, deferredNotifications } = outcomeFixture(
    startedAt,
    { delivery: { mode: "none" } },
    { enqueueSessionEvent },
  );
  const fail = (at: number, reason: "timeout" | "auth") =>
    apply({
      status: "error",
      error: reason === "auth" ? "No account is signed in." : "Timed out.",
      errorClassification: { kind: "reason", reason },
      startedAt: startedAt + at,
      endedAt: startedAt + at + 10,
    });
  fail(0, "timeout");
  for (const at of [60_000, 120_000, 180_000]) {
    fail(at, "auth");
  }
  expect(job.enabled).toBe(true);
  expect(job.state.nextRunAtMs).toBeGreaterThan(startedAt + 120_000);
  await runPostPersistCronNotifications(state, structuredClone(deferredNotifications));
  expect(enqueueSessionEvent).toHaveBeenCalledOnce();
  expect(enqueueSessionEvent.mock.calls[0]?.[0]).toContain(
    "It stays scheduled and runs again by itself once an account is signed in.",
  );
  apply({ status: "ok", startedAt: startedAt + 240_000, endedAt: startedAt + 240_010 });
  fail(300_000, "auth");
  expect(deferredNotifications.filter((notice) => notice.kind === "auto-disabled")).toHaveLength(2);
});

it("tells an unrouted one-shot's agent session that its run ended without an account", () => {
  const { job, apply, deferredNotifications } = outcomeFixture(startedAt, {
    delivery: { mode: "none" },
    schedule: { kind: "at", at: new Date(startedAt).toISOString() },
  });
  apply({
    status: "error",
    error: "No account is signed in.",
    errorClassification: { kind: "reason", reason: "auth" },
  });
  expect(job.enabled).toBe(false);
  const notices = deferredNotifications.filter((notice) => notice.kind === "auto-disabled");
  expect(notices).toHaveLength(1);
  expect(notices[0]?.kind === "auto-disabled" ? notices[0].text : "").toContain(
    "This one-time run has ended; sign in, then run it again.",
  );
});
