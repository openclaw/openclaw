import { describe, expect, it, vi } from "vitest";
import { createCronRegressionState } from "../../../test/helpers/cron/service-regression-fixtures.js";
import { runGatewayCronSessionEvent } from "../../gateway/server-cron-event-dispatch.js";
import { acquireStateDatabaseSchemaLease } from "../../infra/gateway-state-owner.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import * as profileReads from "../../state/user-profile-reads.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { resolveCronRunErrorReason } from "../run-error-reason.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../scheduled-occurrence.test-support.js";
import { applyJobPatch } from "./jobs.js";
import type { CronServiceDeps, DeferredCronNotifications } from "./state.js";
import { executeJobCore } from "./timer-execution.js";
import { applyJobResult } from "./timer-outcomes.js";
import {
  holdsFailureNotificationForRetry,
  resolveTransientCronRetryDecision,
} from "./timer-trigger.js";

const startedAt = Date.parse("2026-08-20T12:00:00.000Z");
const endedAt = startedAt + 500;

function makeJob(scheduleKind: "at" | "every") {
  return makeCronJob({
    schedule:
      scheduleKind === "at"
        ? { kind: "at", at: new Date(startedAt).toISOString() }
        : { kind: "every", everyMs: 60 * 60_000, anchorMs: startedAt },
    state: { runningAtMs: startedAt, nextRunAtMs: startedAt },
  });
}

async function executeAndApply(
  job: ReturnType<typeof makeJob>,
  deps: Partial<CronServiceDeps>,
  attemptAt = startedAt,
) {
  const completedAt = attemptAt + (endedAt - startedAt);
  const state = createCronRegressionState({
    storePath: "/tmp/cron-retry-classification.json",
    nowMs: () => completedAt,
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    ...deps,
  });
  state.store = { version: 1, jobs: [job] };
  const result = await executeJobCore(state, job);
  const deferredNotifications: DeferredCronNotifications = [];
  applyJobResult(
    state,
    job,
    {
      ...result,
      errorReason: resolveCronRunErrorReason(
        result.error,
        result.provider,
        result.errorClassification,
      ),
      executionStarted: result.executionStarted ?? true,
      startedAt: attemptAt,
      endedAt: completedAt,
    },
    { deferredNotifications },
  );
  return deferredNotifications;
}

it("holds retry notifications when a trigger with failed runs is removed", () => {
  const job = makeJob("every");
  job.trigger = { script: "return { fire: true }" };
  job.state.consecutiveRunErrors = 4;
  applyJobPatch(job, { trigger: null });
  expect(holdsFailureNotificationForRetry(job, {}, "server_error")).toBe(true);
});

it.each([
  { name: "skipped run", outcome: { status: "skipped", executionStarted: false }, count: 2 },
  {
    name: "failed required delivery",
    outcome: { status: "ok", deliveryAttempted: true, delivered: false },
    count: 2,
  },
  { name: "successful completion", outcome: { status: "ok", delivered: true }, count: undefined },
  {
    name: "interruption after possible writes",
    outcome: {
      status: "error",
      errorClassification: { kind: "aborted" },
      hadPotentialSideEffects: true,
    },
    count: 2,
  },
] as const)("uses the saved payload failure streak correctly after $name", ({ outcome, count }) => {
  const job = makeJob("every");
  job.trigger = { script: "return { fire: true }" };
  job.delivery = { mode: "announce", channel: "telegram", to: "1", bestEffort: false };
  job.failureAlert = { after: 2, channel: "telegram", to: "2" };
  job.state.consecutiveErrors = 0;
  job.state.consecutiveRunErrors = 2;
  const state = createCronRegressionState({
    storePath: "test-cron.json",
    nowMs: () => endedAt,
    runIsolatedAgentJob: async () => ({ status: "ok" }),
  });
  const deferredNotifications: DeferredCronNotifications = [];
  applyJobResult(
    state,
    job,
    { executionStarted: true, errorReason: undefined, ...outcome, startedAt, endedAt },
    { deferredNotifications },
  );
  expect(job.state.consecutiveRunErrors).toBe(count);
  if (outcome.status === "error") {
    expect(deferredNotifications).toEqual([]);
  } else if ("deliveryAttempted" in outcome) {
    expect(deferredNotifications).toMatchObject([
      { kind: "failure-alert", payload: { text: expect.stringContaining("couldn’t deliver") } },
    ]);
  }
});

describe("resolveTransientCronRetryDecision", () => {
  it.each(["at", "every"] as const)(
    "keeps the overload cause and emits a plain warning after possible writes for %s jobs",
    async (scheduleKind) => {
      const job = makeJob(scheduleKind);
      job.owner = { sessionKey: "agent:main:owner" };
      job.failureAlert = { after: 1 };
      job.delivery = { mode: "announce", channel: "telegram", to: "synthetic-owner" };
      const notices = await executeAndApply(job, {
        runIsolatedAgentJob: async () => ({
          status: "error",
          error: "Request failed",
          errorClassification: { kind: "reason", reason: "overloaded" },
          hadPotentialSideEffects: true,
        }),
      });
      expect(job.state.lastErrorReason).toBe("overloaded");
      expect(job.enabled).toBe(scheduleKind === "every");
      expect(job.state.nextRunAtMs).toBe(
        scheduleKind === "every" ? startedAt + 60 * 60_000 : undefined,
      );
      expect(notices).toMatchObject([
        {
          kind: "failure-alert",
          plainOnly: true,
          payload: { text: expect.stringContaining("This run may have made changes") },
        },
      ]);
    },
  );

  it("emits only a plain alert when the automation's human owner is missing", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const job = makeJob("at");
      job.ownerProfileId = "removed-profile";
      job.owner = { sessionKey: "agent:main:owner" };
      job.failureAlert = { after: 1 };
      job.delivery = { mode: "announce", channel: "telegram", to: "synthetic-owner" };
      const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const }));

      const notices = await executeAndApply(job, { runIsolatedAgentJob });

      expect(runIsolatedAgentJob).not.toHaveBeenCalled();
      expect(notices).toMatchObject([
        {
          kind: "failure-alert",
          plainOnly: true,
          payload: { text: expect.stringContaining("Cause: automation-owner-removed") },
        },
      ]);
    });
  });

  it("keeps a due one-shot pending while its owner profile store is unavailable", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const job = makeJob("at");
      job.ownerProfileId = ensureProfileForEmail("scheduled-owner@example.test").id;
      const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const }));

      const readProfile = profileReads.prepareCurrentUserProfileIdentity;
      using _ = vi
        .spyOn(profileReads, "prepareCurrentUserProfileIdentity")
        .mockImplementationOnce(async (...args) => {
          const maintenance = acquireStateDatabaseSchemaLease(resolveOpenClawStateSqlitePath());
          try {
            return await readProfile(...args);
          } finally {
            maintenance.release();
          }
        });
      await executeAndApply(job, { runIsolatedAgentJob });

      expect(runIsolatedAgentJob).not.toHaveBeenCalled();
      expect(job.state.lastError).toContain("profile catalog is not ready");
      expect(job.enabled).toBe(true);
      expect(job.schedule).toEqual({ kind: "at", at: new Date(startedAt).toISOString() });
      const retryAt = job.state.nextRunAtMs!;
      expect(retryAt).toBeGreaterThan(endedAt);

      await executeAndApply(job, { runIsolatedAgentJob }, retryAt);

      expect(runIsolatedAgentJob).toHaveBeenCalledOnce();
      expect(job.state.lastRunStatus).toBe("ok");
      expect(job.state.nextRunAtMs).toBeUndefined();
    });
  });

  it.each([false, true])(
    "ends an invalid-target one-shot, alerting only through a route (alert route: %s)",
    async (route) => {
      const job = makeJob("at");
      job.sessionTarget = "main";
      job.failureAlert = route
        ? { channel: "telegram", to: "synthetic-owner", cooldownMs: 60_000 }
        : false;
      job.state.lastFailureAlertAtMs = endedAt;
      const notifications = await executeAndApply(job, {
        runSessionEvent: (request) =>
          runGatewayCronSessionEvent({ ...request, occurrence: TEST_SCHEDULED_OCCURRENCE }, () => ({
            runtimeConfig: {},
          })),
      });
      expect(job.enabled).toBe(false);
      expect(job.state.nextRunAtMs).toBeUndefined();
      expect(job.state.lastError).toBe("Automation has no valid session destination");
      expect(job.state.autoDisabled).toBeUndefined();
      expect(notifications).toHaveLength(route ? 1 : 0);
      if (route) {
        const notice = notifications[0];
        expect(notice?.kind === "failure-alert" && notice.payload.text).toContain(
          "invalid automation target",
        );
      }
    },
  );

  it.each(["at", "every"] as const)(
    "does not retry an incidental numeric command failure for %s jobs",
    async (scheduleKind) => {
      const job = makeJob(scheduleKind);
      job.payload = { kind: "command", argv: ["local-task"] };
      await executeAndApply(job, {
        runCommandJob: vi.fn(async () => ({
          status: "error" as const,
          error: "529 lines of output",
          errorClassification: { kind: "permanent" as const },
        })),
      });
      expect(job.state.lastErrorReason).toBeUndefined();
      expect(job.enabled).toBe(scheduleKind === "every");
      expect(job.state.nextRunAtMs).toBe(
        scheduleKind === "every" ? startedAt + 60 * 60_000 : undefined,
      );
    },
  );

  it.each(["at", "every"] as const)(
    "retries provider-attributed overload for %s jobs",
    async (scheduleKind) => {
      const job = makeJob(scheduleKind);
      await executeAndApply(job, {
        runIsolatedAgentJob: vi.fn(async () => ({
          status: "error" as const,
          error: "HTTP 529",
          provider: "provider-fixture",
        })),
      });
      expect(job.state.lastErrorReason).toBe("overloaded");
      expect(job.enabled).toBe(true);
      expect(job.state.nextRunAtMs).toBe(endedAt + 30_000);
    },
  );

  it.each([
    { reason: "auth_permanent", consecutiveErrors: 1, expected: "permanent error" },
    { reason: "server_error", consecutiveErrors: 4, expected: "max retries exhausted" },
  ] as const)(
    "does not retry $reason after $consecutiveErrors errors",
    ({ reason, consecutiveErrors, expected }) => {
      expect(
        resolveTransientCronRetryDecision({
          error: "The AI service is having trouble.",
          errorClassification: { kind: "reason", reason },
          executionStarted: true,
          consecutiveErrors,
        }),
      ).toMatchObject({ retryable: false, reason: expected });
    },
  );

  it("keeps permanent-looking and transient provider classifications distinct", () => {
    const error = "HTTP 429: all available credits have been exhausted";

    expect(
      resolveTransientCronRetryDecision({
        error,
        errorClassification: { kind: "reason", reason: "billing" },
        consecutiveErrors: 1,
      }),
    ).toEqual({
      retryable: false,
      consecutiveErrors: 1,
      reason: "permanent error",
    });

    expect(
      resolveTransientCronRetryDecision({
        error,
        errorClassification: { kind: "reason", reason: "rate_limit" },
        consecutiveErrors: 1,
      }),
    ).toMatchObject({
      retryable: true,
      consecutiveErrors: 1,
      retryCategory: "rate_limit",
      reason: "transient retry",
    });
  });
});
