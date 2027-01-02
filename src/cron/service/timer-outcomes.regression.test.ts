import { describe, expect, it, vi } from "vitest";
import {
  createCronRegressionState as createCronServiceState,
  createDefaultIsolatedRunner,
  createDueIsolatedJob,
  createIsolatedRegressionJob,
  noopLogger,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { FailoverError } from "../../agents/failover/error.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../../agents/model-fallback.types.js";
import {
  OperatorRefusalError,
  operatorRefusalText,
  refuseMissingCronPinnedAccount,
} from "../../gateway/operator-refusal.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { formatErrorMessageWithCode } from "../../infra/errors.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { runCronCommandJob } from "../command-runner.js";
import { buildScheduledExecutionContext } from "../execution-context.js";
import { cronHostRefusal, CronHostRefusalError } from "../host-refusal.js";
import { CronTokenBudgetReachedError } from "../isolated-agent/run-token-budget.js";
import { resolveCronRateLimitResetAt } from "../rate-limit-reset.js";
import { prepareCronRunAdmission } from "../run-admission.js";
import { resolveCronRunErrorReason } from "../run-error-reason.js";
import * as schedule from "../schedule.js";
import { cronScriptFailureMetadata, formatCronScriptFailure } from "../script-failure.js";
import { prAutoFixFailureCode } from "../session-pr-auto-fix.js";
import { loadCronStore, saveCronStore } from "../store.js";
import { cronStoreKey } from "../store/key.js";
import { scriptFailure } from "../trigger-script-result.js";
import type { CronStoredJob } from "../types.js";
import { normalizeCronRunErrorText } from "./execution-errors.js";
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
import { executeJobCore } from "./timer-execution.js";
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

const legacyParentUnavailable =
  "I did not run this automation. Its conversation is unavailable. Recreate the automation from a chat that still has access.";
const currentParentUnavailable =
  "This automation did not run. Its conversation is unavailable. Recreate the automation from a chat that still has access.";
const triggerError = (message: string) =>
  `cron trigger evaluation failed (internal_error): ${message}`;

it("keeps a command trigger's consecutive failure count when paused-parent wording changes", async () => {
  const parentSessionKey = "agent:main:dashboard:removed";
  const runCommandJob = vi.fn();
  const { storePath } = timerRegressionFixtures.makeStorePath();
  let now = startedAt;
  let legacy = true;
  const {
    state,
    job: fixtureJob,
    apply,
    deferredNotifications,
  } = outcomeFixture(
    startedAt,
    {
      payload: { kind: "command", argv: ["never-executed"] },
      schedule: { kind: "every", everyMs: 5 * 60_000, anchorMs: startedAt },
      trigger: { script: "return { fire: false }" },
      sourceConversation: { sessionKey: parentSessionKey, sessionId: "removed" },
      delivery: { mode: "none" },
      failureAlert: { after: 1, cooldownMs: 0, channel: "telegram", to: "19098680" },
    },
    {
      storePath,
      nowMs: () => now,
      runCommandJob,
      admitScheduledOccurrence: async ({ job }) => ({
        pause: { reason: "removed", parentSessionKey },
        release() {},
        async admitRequester() {},
        async mint(run) {
          return {
            result: buildScheduledExecutionContext(job, {
              trigger: "cron",
              occurrence: { runId: run.runId },
              agentId: run.agentId,
              runSessionKey: run.runSessionKey,
              agentMainSessionKey: "agent:main:main",
              agentSandboxMode: "off",
              parentRow: { missing: true },
            }),
            bind() {},
            current: () => undefined,
            release() {},
          };
        },
      }),
      evaluateCronTrigger: async ({ job, occurrence }) => {
        const run = {
          cfg: {},
          agentId: "main",
          runId: "trigger-run",
          runSessionKey: "agent:main:cron:trigger-run",
        };
        try {
          prepareCronRunAdmission({
            ...run,
            jobId: job.id,
            sessionKey: run.runSessionKey,
            deliveryAttemptFence: null,
            scheduledExecution: await occurrence.mint(run),
          });
        } catch (error) {
          // Replay the pre-upgrade error at the trigger catch boundary; no script runs.
          const failure = legacy ? new Error(legacyParentUnavailable) : error;
          return scriptFailure(
            formatErrorMessageWithCode(failure),
            prAutoFixFailureCode({ job }, failure),
          );
        }
        throw new Error("The fixture must not run the trigger script");
      },
    },
  );
  const fail = async (at: number, expected: string) => {
    now = at + 1;
    const outcome = await executeJobCore(state, fixtureJob, undefined, { migrationPending: false });
    expect(outcome).toMatchObject({
      status: "error",
      error: triggerError(expected),
      failureNotificationDetail: {
        kind: "script-failure",
        source: "trigger",
        code: "internal_error",
      },
    });
    apply({ ...outcome, startedAt: at, endedAt: now });
    expect(fixtureJob.enabled).toBe(true);
    expect(fixtureJob.state.lastError).toBe(triggerError(expected));
  };

  await fail(startedAt, legacyParentUnavailable);
  const incident = fixtureJob.state.failureAlertIncident?.signature;
  expect(incident).toMatch(
    new RegExp(`^[a-f0-9]{64}~${sha256Hex(triggerError(legacyParentUnavailable))}@0$`),
  );
  await fail(fixtureJob.state.nextRunAtMs!, legacyParentUnavailable);
  legacy = false;
  await fail(fixtureJob.state.nextRunAtMs!, currentParentUnavailable);
  expect.soft(fixtureJob.state.failureAlertIncident?.signature).toBe(incident);
  expect(fixtureJob.state.lastFailureAlertAtMs).toBe(startedAt + 1);
  const alerts = () => deferredNotifications.filter((entry) => entry.kind === "failure-alert");
  expect(alerts()).toHaveLength(1);

  await fail(startedAt + 24 * 60 * 60_000, currentParentUnavailable);
  expect(alerts()).toHaveLength(2);
  expect(alerts().at(-1)?.payload.text).toContain("failed 4 times in a row");
  expect(runCommandJob).not.toHaveBeenCalled();
});

it.each([
  { name: "no script detail", detail: {} },
  { name: "payload detail", detail: cronScriptFailureMetadata("payload", "internal_error") },
  { name: "different trigger code", detail: cronScriptFailureMetadata("trigger", "invalid_input") },
  {
    name: "extra diagnostic text",
    detail: cronScriptFailureMetadata("trigger", "internal_error"),
    suffix: " | Different underlying error",
  },
  {
    name: "independent provider reason",
    detail: {
      ...cronScriptFailureMetadata("trigger", "internal_error"),
      errorClassification: { kind: "reason", reason: "billing" } as const,
    },
    reason: "billing",
  },
])(
  "keeps $name distinct from the legacy parent-unavailable streak",
  ({ detail, suffix, reason }) => {
    const { job, apply } = outcomeFixture(startedAt);
    apply({
      status: "error",
      error: triggerError(legacyParentUnavailable),
      ...cronScriptFailureMetadata("trigger", "internal_error"),
    });
    const error = triggerError(currentParentUnavailable) + (suffix ?? "");
    apply({ status: "error", error, ...detail });
    expect(job.state.lastError).toBe(error);
    expect(job.state.lastErrorReason).toBe(reason);
    expect(job.state.failureAlertIncident?.signature?.split("~")[1]).toBe(
      `${sha256Hex(reason ?? error)}@1`,
    );
  },
);

const wrappedRefusalCases = [
  {
    cause: "github-not-linked",
    action: "inspect this PR",
    legacy:
      "I did not inspect this PR. Your Gateway profile has no linked GitHub account, so I cannot check that the PR is yours. Link it once in the Control UI under Settings → Profile → Identity, on the configured GitHub host, then ask again.",
  },
  {
    cause: "creator-read-shared-audience",
    action: "search your sessions",
    legacy:
      "I did not search your sessions. Other people can read this conversation, and your other sessions may be private to you. Ask me again in a Draft session, which only you can read.",
  },
] as const;
describe.each(["trigger", "payload"] as const)("wrapped %s refusals", (source) => {
  it.each(wrappedRefusalCases)(
    "uses the shared legacy hash input for $cause",
    ({ cause, action, legacy }) => {
      const { job, apply, deferredNotifications } = outcomeFixture(startedAt, {
        delivery: { mode: "none" },
        failureAlert: { after: 1, cooldownMs: 0, channel: "telegram", to: "19098680" },
      });
      const details = cronScriptFailureMetadata(source, "internal_error");
      const wrapped = (text: string) => formatCronScriptFailure(source, "internal_error", text);
      const diagnostic = " | Synthetic delivery detail";
      const current = operatorRefusalText(cause, action);
      apply({ status: "error", error: wrapped(legacy + diagnostic), ...details });
      const signature = job.state.failureAlertIncident?.signature;
      apply({ status: "error", error: wrapped(current + diagnostic), ...details });
      expect(job.state.failureAlertIncident?.signature).toBe(signature);
      expect(job.state.lastError).toBe(wrapped(current + diagnostic));
      const alerts = () => deferredNotifications.filter((entry) => entry.kind === "failure-alert");
      expect(alerts()).toHaveLength(1);

      // A new route can alert immediately without restarting the failure count.
      job.failureAlert = { after: 1, cooldownMs: 0, channel: "telegram", to: "19098681" };
      apply({ status: "error", error: wrapped(current + diagnostic), ...details });
      expect(alerts()).toHaveLength(2);
      expect(alerts().at(-1)?.payload.text).toContain("failed 3 times in a row");

      apply({ status: "error", error: wrapped(current + " | Changed diagnostic"), ...details });
      expect(job.state.failureAlertIncident?.signature?.split("~")[1]).toBe(
        `${sha256Hex(wrapped(legacy + " | Changed diagnostic"))}@3`,
      );
      apply({
        status: "error",
        error: wrapped(operatorRefusalText(cause, "check this item")),
        ...details,
      });
      expect(job.state.failureAlertIncident?.signature?.split("~")[1]).toBe(
        `${sha256Hex(wrapped(legacy.replace(action, "check this item")))}@4`,
      );
    },
  );
});

it.each(["trigger", "payload"] as const)(
  "keeps the legacy hash for a source refusal inside a typed %s failure",
  (source) => {
    const { job, apply } = outcomeFixture(startedAt);
    const legacy = new CronHostRefusalError(
      new Error(
        "I did not start this request. The sign-in it was started with is no longer valid. Reconnect to the Gateway, then send your message again.",
      ),
    ).message;
    const current = new CronHostRefusalError(new OperatorRefusalError("sign-in-ended")).message;
    const details = cronScriptFailureMetadata(source, "internal_error");
    const diagnostic = " | Synthetic detail";
    const legacyError = formatCronScriptFailure(source, "internal_error", legacy + diagnostic);
    const currentError = formatCronScriptFailure(source, "internal_error", current + diagnostic);
    apply({ status: "error", error: legacyError, ...details });
    const signature = job.state.failureAlertIncident?.signature;
    apply({ status: "error", error: currentError, ...details });
    expect(job.state.failureAlertIncident?.signature).toBe(signature);
    expect(job.state.lastError).toBe(currentError);
  },
);

const sandboxRefusal = operatorRefusalText(
  "automation-script-source-unsupported",
  "authorize this script",
);

it("keeps the same refusal in trigger and payload failures as distinct incidents and streaks", () => {
  const { job, apply, deferredNotifications } = outcomeFixture(startedAt, {
    failureAlert: { after: 1, cooldownMs: 0, channel: "telegram", to: "19098680" },
  });
  const fail = (source: "trigger" | "payload") =>
    apply({
      status: "error",
      error: formatCronScriptFailure(source, "internal_error", sandboxRefusal),
      ...cronScriptFailureMetadata(source, "internal_error"),
    });
  fail("trigger");
  fail("trigger");
  const before = job.state.failureAlertIncident?.signature;
  fail("payload");
  const [notified, streak] = (job.state.failureAlertIncident?.signature ?? "").split("~");
  const legacy = sandboxRefusal.replace(/^OpenClaw did not /u, "I did not ");
  expect(notified).not.toBe(before?.split("~")[0]);
  expect(streak).toBe(
    `${sha256Hex(formatCronScriptFailure("payload", "internal_error", legacy))}@2`,
  );
  const alerts = deferredNotifications.filter((entry) => entry.kind === "failure-alert");
  expect(alerts).toHaveLength(2);
  expect(alerts.at(-1)?.payload.text).not.toContain("times in a row");
});

it.each([
  {
    name: "unrecognized message",
    error: triggerError("OpenClaw did not authorize this script. Provider unavailable."),
  },
  { name: "extra indentation", error: triggerError(" " + sandboxRefusal) },
  {
    name: "payload wrapper under trigger detail",
    error: `cron script payload failed (internal_error): ${sandboxRefusal}`,
  },
  { name: "missing type", error: triggerError(sandboxRefusal), metadata: {} },
  {
    name: "trigger wrapper under payload detail",
    error: triggerError(sandboxRefusal),
    metadata: cronScriptFailureMetadata("payload", "internal_error"),
  },
  {
    name: "payload detail for the trigger-only paused-parent alias",
    error: formatCronScriptFailure("payload", "internal_error", currentParentUnavailable),
    metadata: cronScriptFailureMetadata("payload", "internal_error"),
  },
  {
    name: "payload with unrelated refusal lookalike",
    error: formatCronScriptFailure(
      "payload",
      "internal_error",
      "OpenClaw did not authorize this script. Provider unavailable.",
    ),
    metadata: cronScriptFailureMetadata("payload", "internal_error"),
  },
  {
    name: "operator-source recovery envelope with an unrelated cause",
    error: new CronHostRefusalError(
      new Error("OpenClaw did not start this request. Provider unavailable."),
    ).message,
    metadata: { errorClassification: { kind: "permanent" } as const },
  },
  {
    name: "unrelated leading text before a real operator-source envelope",
    error: "Provider failed. " + new CronHostRefusalError(new Error(sandboxRefusal)).message,
    metadata: { errorClassification: { kind: "permanent" } as const },
  },
  {
    name: "different trigger code",
    error: triggerError(sandboxRefusal),
    metadata: cronScriptFailureMetadata("trigger", "invalid_input"),
  },
  { name: "independent reason", error: triggerError(sandboxRefusal), reason: "billing" as const },
])("does not alias a wrapped refusal with $name", ({ error, metadata, reason }) => {
  const { job, apply } = outcomeFixture(startedAt);
  apply({
    status: "error",
    error,
    ...(metadata ?? cronScriptFailureMetadata("trigger", "internal_error")),
    ...(reason ? { errorClassification: { kind: "reason", reason } } : {}),
  });
  expect(job.state.lastError).toBe(error);
  expect(job.state.failureAlertIncident?.signature?.split("~")[1]).toBe(
    `${sha256Hex(reason ?? error)}@0`,
  );
});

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

it("turns a finished automation off after its run and tells its owner", () => {
  const { job, apply, deferredNotifications } = outcomeFixture(startedAt);
  const result = { outcome: "done", summary: "Release 4.2 shipped." } as const;
  const nextCheck = { delayMs: Infinity };
  apply({ status: "ok", result });
  expect(job.enabled).toBe(true);
  expect(deferredNotifications).toEqual([]);
  apply({ status: "ok", result, nextCheck, delivered: true });
  expect(job).toMatchObject({ enabled: false, state: { lastRunStatus: "ok" } });
  expect(job.state.nextRunAtMs).toBeUndefined();
  expect(job.state.autoDisabled).toBeUndefined();
  expect(deferredNotifications).toMatchObject([
    { kind: "auto-disabled", text: expect.stringContaining("is finished and now off") },
  ]);
  expect(JSON.stringify(deferredNotifications)).not.toContain(result.summary);
});

it.each([{ min: "1m" }, { min: "1m", max: "1h" }])(
  "keeps the normal schedule when a stop has no recorded result: %o",
  (pacing) => {
    const { job, apply } = outcomeFixture(startedAt, { pacing });
    apply({ status: "ok", nextCheck: { delayMs: Infinity } });
    expect(job).toMatchObject({ enabled: true, state: { nextRunAtMs: startedAt + 60_000 } });
  },
);

it.each(["done", "blocked"] as const)(
  "only starts temporary expiry on a completed stop: %s",
  (outcome) => {
    const { job, apply } = outcomeFixture(startedAt, { lifetime: "temporary" });
    const result = { outcome, summary: "Status" };
    apply({ status: "ok", result, delivered: true });
    expect(job.enabled).toBe(true);
    expect(job.state.retiredAtMs).toBeUndefined();
    apply({ status: "ok", result, nextCheck: { delayMs: Infinity }, delivered: true });
    expect(job.enabled).toBe(false);
    expect(job.state.retiredAtMs).toBe(outcome === "done" ? startedAt + 10 : undefined);
  },
);

it("retires a paused temporary job only on explicit successful completion", () => {
  const { job, apply } = outcomeFixture(startedAt, { lifetime: "temporary", enabled: false });
  apply({ status: "ok" }, { scheduleMode: "preserve" });
  expect(job.state.retiredAtMs).toBeUndefined();
  apply(
    {
      status: "ok",
      completionStatus: "succeeded",
      result: { outcome: "done", summary: "Finished" },
      nextCheck: { delayMs: Infinity },
    },
    { scheduleMode: "preserve" },
  );
  expect(job.state.retiredAtMs).toBe(startedAt + 10);
});

it("keeps an automation on when its final report could not be delivered", () => {
  const { job, apply, deferredNotifications } = outcomeFixture(startedAt, {
    lifetime: "temporary",
    delivery: { mode: "webhook", to: "https://example.com/hook" },
  });
  const result = { outcome: "done", summary: "Release 4.2 shipped." } as const;
  apply({ status: "ok", result, nextCheck: { delayMs: Infinity }, completionStatus: "failed" });
  expect(job.enabled).toBe(true);
  expect(job.state.retiredAtMs).toBeUndefined();
  expect(JSON.stringify(deferredNotifications)).not.toContain("now off");
});

it("keeps an automation on when the user changed it while its old task was finishing", () => {
  const { state, job, deferredNotifications } = outcomeFixture(startedAt);
  const finished: Parameters<typeof applyOutcomeToAuthoritativeJob>[2] = {
    jobId: job.id,
    job: structuredClone(job),
    status: "ok",
    completionStatus: "succeeded",
    deliveryState: {
      status: "not-requested",
      failureNotification: { status: "not-requested" },
    },
    errorReason: undefined,
    result: { outcome: "done", summary: "Postgres is dropped." },
    nextCheck: { delayMs: Infinity },
    startedAt,
    endedAt: startedAt + 10,
  };
  job.payload = { kind: "agentTurn", message: "Remind me about the MySQL move" };
  applyOutcomeToAuthoritativeJob(state, job, finished, { deferredNotifications });
  expect(job.enabled).toBe(true);
  finished.job.payload = job.payload;
  applyOutcomeToAuthoritativeJob(state, job, finished, { deferredNotifications });
  expect(job.enabled).toBe(false);
});

it("cancels the planned time when a reminder started early turns itself off", () => {
  const planned = startedAt + 60_000;
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(planned).toISOString() },
  });
  job.state.nextRunAtMs = planned;
  const result = { outcome: "done", summary: "Already handled." } as const;
  apply({ status: "ok", result }, { scheduleMode: "preserve" });
  expect(job).toMatchObject({ enabled: true, state: { nextRunAtMs: planned } });
  apply(
    { status: "ok", completionStatus: "succeeded", result, nextCheck: { delayMs: Infinity } },
    { scheduleMode: "preserve" },
  );
  expect(job.enabled).toBe(false);
  expect(job.state.nextRunAtMs).toBeUndefined();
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

it.each(["aborted", "internal_error"] as const)(
  "a key-linked watcher whose condition ends with %s stays enabled",
  (code) => {
    const { job, apply } = outcomeFixture(startedAt, {
      trigger: { script: "return { fire: false }" },
      ownerProfileId: "fixture-operator",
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

it.each([true, false])("schedules a skipped one-shot with a saved provider reset: %s", (saved) => {
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(startedAt).toISOString() },
  });
  const resetAt = startedAt + 15 * 60_000;
  const attempt = {
    provider: "example",
    model: "chat",
    reason: "rate_limit" as const,
    code: MODEL_FALLBACK_SKIPPED_CODE,
    error: "Provider is in cooldown (rate_limit)",
    ...(saved ? { rateLimitResetAt: resetAt } : {}),
  };
  const error = new FailoverError(attempt.error, {
    ...attempt,
    attempts: [attempt],
    soonestCooldownExpiry: resetAt,
  });
  apply({
    status: "error",
    error: error.message,
    errorClassification: { kind: "reason", reason: error.reason },
    rateLimitResetAt: resolveCronRateLimitResetAt(error),
  });
  expect(job.state.nextRunAtMs).toBe(saved ? resetAt : startedAt + 30_010);
  expect(job.state.consecutiveErrors).toBe(1);
});

it("keeps a deferred startup catch-up when Run Now succeeds after a skip", () => {
  const catchup = startedAt + 3 * 60_000;
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "cron", expr: "0 0 * * *", tz: "UTC" },
    state: { lastRunStatus: "skipped", nextRunAtMs: catchup, startupCatchupAtMs: catchup },
  });
  apply({ status: "ok", delivered: true }, { scheduleMode: "preserve" });
  expect(job.state.nextRunAtMs).toBe(catchup);
});

it.each([
  [{ kind: "every", everyMs: 24 * 60 * 60_000, anchorMs: startedAt }, -5_000, 24],
  [{ kind: "cron", expr: "0 6 * * *", tz: "UTC" }, 1_000, 6],
] as const)("a forced success cancels the retry for %j", (jobSchedule, endOffsetMs, hours) => {
  const resetAt = startedAt + 45_000;
  const { job, apply } = outcomeFixture(startedAt, { schedule: jobSchedule });
  apply({
    status: "error",
    error: "429 rate limited",
    provider: "openai",
    rateLimitResetAt: resetAt,
  });
  expect(job.state.nextRunAtMs).toBe(resetAt);

  apply(
    { status: "ok", delivered: true, startedAt: resetAt - 10_000, endedAt: resetAt + endOffsetMs },
    { scheduleMode: "preserve" },
  );
  expect(job.state.nextRunAtMs).toBe(startedAt + hours * 60 * 60_000);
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
  apply({ status: "error", error: "exec failed", diagnostics: structuredClone(diagnostics) });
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
      error: "exec failed",
      diagnosticsSummary: "exec stderr tail",
    },
    "cron: job run returned error status",
  );

  apply({
    status: "error",
    error: "exec failed",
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
    'Automation "outcome" failed 2 times in a row',
  );
  expect(enqueueSessionEvent).not.toHaveBeenCalled();
});

it.each([
  { order: "after", after: 1, owner: undefined },
  { order: "after", after: 1, owner: { sessionKey: "agent:main:dashboard:owner" } },
  { order: "before", after: 1, owner: undefined },
  { order: "after", after: 2, owner: undefined },
])(
  "alerts an operator refusal $order an unrelated error as its own cause and streak (after $after)",
  ({ order, after, owner }) => {
    const { job, apply, deferredNotifications } = outcomeFixture(startedAt, {
      failureAlert: { after, cooldownMs: 0 },
      ...(owner ? { owner } : {}),
    });
    const refusal = normalizeCronRunErrorText(
      refuseMissingCronPinnedAccount(new Error('Auth profile "openai:work" was not found.')),
    );
    const catalogError = "Selected account catalog changed";
    const [first, second] = order === "after" ? [catalogError, refusal] : [refusal, catalogError];
    const fail = (error: string, index: number) =>
      apply({
        status: "error",
        error,
        provider: "openai",
        errorClassification: { kind: "reason", reason: "unknown" },
        startedAt: startedAt + index * 60_000,
        endedAt: startedAt + index * 60_000 + 10,
      });
    fail(first, 0);
    fail(second, 1);
    expect(job.state.consecutiveErrors).toBe(2);
    const texts = deferredNotifications.map((notification) =>
      notification.kind === "failure-alert" ? notification.payload.text : notification.kind,
    );
    expect(texts).toHaveLength(3 - after);
    for (const text of texts) {
      expect(text).not.toContain("in a row");
    }
    const refusalText = texts.find((text) => text?.includes("pinned inference account"));
    expect(refusalText).toContain("Its pinned inference account no longer exists.");
    expect(refusalText).not.toContain("Cause: unknown");

    job.state.lastFailureAlertAtMs = startedAt - 25 * 60 * 60_000;
    fail(second, 2);
    const reminder = deferredNotifications.at(-1);
    expect(reminder?.kind === "failure-alert" && reminder.payload.text).toContain(
      "failed 2 times in a row",
    );
  },
);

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
])("rearms a one-shot on Enable after $failure", async ({ argv, failure }) => {
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(startedAt).toISOString() },
    payload: { kind: "command", argv },
    ownerProfileId: "fixture-operator",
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

it.each<{ name: string; overrides: Partial<CronStoredJob> }>([
  {
    name: "an operator-owned event subscription",
    overrides: {
      schedule: { kind: "event", source: "mcp-events", options: {} },
      ownerProfileId: "fixture-operator",
    },
  },
  {
    name: "a conversation scribe after its third stopped run",
    overrides: {
      declarationKey: "knowledge:scribe:conversations",
      schedule: { kind: "cron", expr: "0 12 * * *", tz: "UTC" },
      payload: {
        kind: "agentTurn",
        message:
          "Settings:\n- Conversations: active and archived, from any time.\n- Keep caught up: continue while work remains and wake on new chat activity.\n",
      },
      state: { consecutiveErrors: 2 },
    },
  },
])("keeps $name on after a token budget stops one run", ({ overrides }) => {
  const { job, apply } = outcomeFixture(startedAt, overrides);
  apply({
    status: "error",
    error: "This run used at least 6,000 tokens and reached its token budget of 5,000.",
    errorClassification: new CronTokenBudgetReachedError(5_000, 6_000).errorClassification,
  });
  expect(job.enabled).toBe(true);
  expect(job.state.lastRunStatus).toBe("error");
});

it.each<CronStoredJob["schedule"]>([
  { kind: "event", source: "mcp-events", options: {} },
  { kind: "every", everyMs: 60_000 },
])("keeps an automation on $kind and reports once while its owner has no access", (kept) => {
  let now = startedAt;
  const { job, apply, deferredNotifications } = outcomeFixture(
    startedAt,
    {
      schedule: kept,
      ownerProfileId: "gateway-owner",
      delivery: { mode: "announce", channel: "telegram", to: "123" },
    },
    { nowMs: () => now },
  );
  const error = operatorRefusalText("channel-access-ended", "run this automation");
  for (const atMs of [startedAt, startedAt + 60_000, startedAt + 2 * 3_600_000]) {
    now = atMs;
    apply({ ...cronHostRefusal(new CronHostRefusalError(error)), startedAt: atMs, endedAt: atMs });
    expect(job.enabled).toBe(true);
    expect(job.state.lastError).toBe(error);
    expect(deferredNotifications.map(({ kind }) => kind)).toEqual(["failure-alert"]);
  }
});

const withdrawn = operatorRefusalText("requester-access-ended", "run this automation");
it.each([
  [
    "a script whose creator left the chat",
    cronHostRefusal(
      new CronHostRefusalError(operatorRefusalText("channel-access-ended", "run this automation")),
    ),
  ],
  ["a reminder or agent task", { status: "error", error: withdrawn, executionStarted: false }],
  ["a command", cronHostRefusal(new CronHostRefusalError(withdrawn, true))],
] as const)("keeps a due one-time automation waiting for access: %s", (_name, refusal) => {
  let now = startedAt;
  const { job, apply, deferredNotifications } = outcomeFixture(
    startedAt,
    {
      schedule: { kind: "at", at: new Date(startedAt).toISOString() },
      deleteAfterRun: true,
      ownerProfileId: "gateway-owner",
      delivery: { mode: "announce", channel: "telegram", to: "123" },
    },
    { nowMs: () => now },
  );
  const waits: number[] = [];
  for (let refused = 0; refused < 6; refused++) {
    expect(apply({ ...refusal, startedAt: now, endedAt: now })).toBe(false);
    expect(job).toMatchObject({ enabled: true, state: { lastError: refusal.error } });
    expect(job.state.oneShotEnded).toBeUndefined();
    const nextRunAtMs = job.state.nextRunAtMs!;
    const afterRestart = { job: structuredClone(job), skipAtIfAlreadyRan: true };
    expect(isRunnableJob({ ...afterRestart, nowMs: nextRunAtMs - 1 })).toBe(false);
    expect(isRunnableJob({ ...afterRestart, nowMs: nextRunAtMs })).toBe(true);
    waits.push(nextRunAtMs - now);
    now = nextRunAtMs;
  }
  expect(waits).toEqual([30_000, 60_000, 300_000, 900_000, 3_600_000, 3_600_000]);
  expect(deferredNotifications.map(({ kind }) => kind)).toEqual(["failure-alert"]);

  const switchedOff = { ...structuredClone(job), enabled: false };
  finalizeUpdatedJob({
    job,
    nextJob: switchedOff,
    now,
    schedulingInputsRequested: true,
    scheduleChanged: false,
  });
  expect(switchedOff.state.nextRunAtMs).toBeUndefined();
  expect(isRunnableJob({ job: switchedOff, nowMs: now + 3_600_000 })).toBe(false);

  apply({ status: "error", error: "network timeout", startedAt: now, endedAt: now });
  expect(job).toMatchObject({ enabled: true, state: { nextRunAtMs: now + 30_000 } });

  now += 30_000;
  expect(apply({ status: "ok", delivered: true, startedAt: now, endedAt: now })).toBe(true);
  expect(job.state.nextRunAtMs).toBeUndefined();
});

it.each([
  ["at once", 0],
  ["after waiting past the scheduled time", 7_201_000],
])("keeps a future one-time run when a second Run now starts %s", (_name, queuedMs) => {
  const dueAtMs = startedAt + 7_200_000;
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(dueAtMs).toISOString() },
    ownerProfileId: "gateway-owner",
    deleteAfterRun: true,
  });
  job.state.nextRunAtMs = dueAtMs;
  const runNow = { scheduleMode: "preserve", scheduleOwnershipAtMs: startedAt } as const;
  apply(
    { status: "error", error: withdrawn, executionStarted: false, startedAt, endedAt: startedAt },
    runNow,
  );
  const ranAt = startedAt + queuedMs;
  expect(apply({ status: "ok", delivered: true, startedAt: ranAt, endedAt: ranAt }, runNow)).toBe(
    false,
  );
  expect(job).toMatchObject({ enabled: true, state: { nextRunAtMs: dueAtMs } });
});

it("ends a one-time automation once an unavailable user list used up its retries", () => {
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(startedAt).toISOString() },
    ownerProfileId: "gateway-owner",
  });
  const unavailable = {
    status: "error",
    error: operatorRefusalText("automation-owner-catalog-unavailable", "run this automation"),
    executionStarted: false,
    errorClassification: { kind: "transient-preflight" },
  } as const;
  for (const enabled of [true, true, true, false]) {
    apply(unavailable);
    expect(job.enabled).toBe(enabled);
  }
});

it("ends a one-time automation at once when its owner was removed", () => {
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(startedAt).toISOString() },
    ownerProfileId: "removed-owner",
  });
  apply(
    cronHostRefusal(
      new CronHostRefusalError(
        operatorRefusalText("automation-owner-removed", "run this automation"),
      ),
    ),
  );
  expect(job.enabled).toBe(false);
  expect(job.state.nextRunAtMs).toBeUndefined();
});

it.each([
  ["with the same owner", false],
  ["after a takeover cleared the refusal", true],
])("ends a waiting one-time automation after a successful Run now %s", (_name, takenOver) => {
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(startedAt).toISOString() },
    ownerProfileId: "gateway-owner",
  });
  const refusal = { status: "error", error: withdrawn, executionStarted: false } as const;
  apply({ ...refusal, startedAt, endedAt: startedAt });
  const retryAtMs = job.state.nextRunAtMs!;
  const manual = { startedAt: startedAt + 1_000, endedAt: startedAt + 1_000 };
  apply({ ...refusal, ...manual }, { scheduleMode: "preserve" });
  expect(job).toMatchObject({ enabled: true, state: { nextRunAtMs: retryAtMs } });
  if (takenOver) {
    delete job.state.lastError;
  }
  apply({ status: "ok", delivered: true, ...manual }, { scheduleMode: "preserve" });
  expect(job.enabled).toBe(false);
  expect(job.state.nextRunAtMs).toBeUndefined();
  expect(job.state.forcePreservedNextRunAtMs).toBeUndefined();
});

it("keeps a future occurrence out of History when an early manual run is permanently refused", () => {
  const { job, apply } = outcomeFixture(startedAt, {
    schedule: { kind: "at", at: new Date(startedAt + 60_000).toISOString() },
    ownerProfileId: "fixture-operator",
  });
  apply(
    { status: "error", errorClassification: { kind: "permanent" }, executionStarted: false },
    { scheduleMode: "preserve" },
  );
  expect(job.enabled).toBe(false);
  expect(job.state.oneShotEnded).toBeUndefined();
});

it("keeps counting failures of a recurring automation whose last error has no text", () => {
  const { job, apply } = outcomeFixture(startedAt, {
    state: { consecutiveErrors: 3, lastRunStatus: "error", nextRunAtMs: startedAt },
  });
  apply({ status: "error", error: "fourth failure" });
  expect(job.state.consecutiveErrors).toBe(4);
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

it.each(["at", "every"] as const)(
  "preserves restart retry identity on plain pause/resume and demotes on edits (%s)",
  (kind) => {
    const scheduleSpec =
      kind === "at"
        ? { kind: "at" as const, at: new Date(startedAt).toISOString() }
        : { kind: "every" as const, everyMs: 60_000, anchorMs: startedAt };
    const { job: base, apply } = outcomeFixture(startedAt, {
      schedule: scheduleSpec,
      payload: { kind: "agentTurn", message: "original" },
    });
    apply({ ...restartFailure(), sessionId: "sess-a", startedAt, endedAt: startedAt + 1 });
    const atMs = base.state.nextRunAtMs!;
    expect(base.state.restartRetryConsumed).toEqual({ sessionId: "sess-a" });

    const { job: mainJob, apply: applyMain } = outcomeFixture(startedAt, {
      schedule: scheduleSpec,
      sessionTarget: "session:agent:main:main",
      payload: { kind: "agentTurn", message: "ping" },
    });
    applyMain({ ...restartFailure(), sessionId: "sess-main", startedAt, endedAt: startedAt + 1 });
    expect(mainJob.state.restartRetryConsumed).toBe(true);

    const mutate = (
      from: CronStoredJob,
      patch: Partial<CronStoredJob>,
      now: number,
      schedulingInputsRequested = true,
    ) => {
      const nextJob = { ...structuredClone(from), ...patch };
      finalizeUpdatedJob({
        job: from,
        nextJob,
        now,
        schedulingInputsRequested,
        scheduleChanged: false,
      });
      return nextJob;
    };

    const labeled = mutate(
      { ...base, deleteAfterRun: kind === "at" },
      { lifetime: "lasting", deleteAfterRun: false },
      startedAt + 1_000,
      false,
    );
    expect(labeled.state.restartRetryConsumed).toEqual({ sessionId: "sess-a" });
    expect(labeled.state.nextRunAtMs).toBe(atMs);
    const paused = mutate(base, { enabled: false }, startedAt + 1_000);
    if (kind === "at") {
      expect(paused.state.restartRetryConsumed).toEqual({ sessionId: "sess-a" });
      const resumed = mutate(paused, { enabled: true }, startedAt + 2_000);
      expect(resumed.state.restartRetryConsumed).toEqual({ sessionId: "sess-a" });
      expect(resumed.state.nextRunAtMs).toBe(atMs);
    } else {
      expect(paused.state.restartRetryConsumed).toBeUndefined();
      const later = startedAt + 10 * 60_000;
      const resumed = mutate(paused, { enabled: true }, later);
      expect(resumed.state.restartRetryConsumed).toBeUndefined();
      expect(resumed.state.nextRunAtMs).toBeGreaterThan(later);
    }

    const updatedPayload = { kind: "agentTurn" as const, message: "updated" };
    expect(
      typeof mutate(base, { enabled: false, payload: updatedPayload }, startedAt + 1_000).state
        .restartRetryConsumed,
    ).not.toBe("object");
    expect(
      typeof mutate(paused, { enabled: true, payload: updatedPayload }, startedAt + 2_000).state
        .restartRetryConsumed,
    ).not.toBe("object");

    const running = {
      ...structuredClone(base),
      state: { ...base.state, runningAtMs: startedAt + 500 },
    };
    expect(
      mutate(running, { payload: updatedPayload }, startedAt + 600, false).state
        .restartRetryConsumed,
    ).toBe(true);
  },
);
