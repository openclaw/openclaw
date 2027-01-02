import { describe, expect, it, vi } from "vitest";
import { createCronRegressionState } from "../../../test/helpers/cron/service-regression-fixtures.js";
import { operatorRefusalText } from "../../gateway/operator-refusal.js";
import { runGatewayCronSessionEvent } from "../../gateway/server-cron-event-dispatch.js";
import { acquireStateDatabaseSchemaLease } from "../../infra/gateway-state-owner.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import * as profileReads from "../../state/user-profile-reads.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { resolveCronRunErrorReason } from "../run-error-reason.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../scheduled-occurrence.test-support.js";
import { cronScriptFailureOutcome } from "../script-failure.js";
import { withCronStore } from "../store.worker.test-support.js";
import { cronJobNeedsCreatorReauthorization } from "../tools-allow.js";
import { createCronScriptRuntime } from "../trigger-script.js";
import { applyJobPatch, createJob } from "./jobs.js";
import type { CronServiceDeps, DeferredCronNotifications } from "./state.js";
import { executeJobCore } from "./timer-execution.js";
import { applyJobResult, applyTriggerNoFireResult } from "./timer-outcomes.js";
import { resolveTransientCronRetryDecision } from "./timer-trigger.js";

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
  if (result.status === "ok" && result.triggerEval?.fired === false) {
    applyTriggerNoFireResult(
      state,
      job,
      { startedAt: attemptAt, endedAt: completedAt, triggerEval: result.triggerEval },
      { deferredNotifications },
    );
    return deferredNotifications;
  }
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

describe("resolveTransientCronRetryDecision", () => {
  it.each(["trigger", "payload"] as const)(
    "asks the owner to renew a blocked script %s without running a repair",
    async (source) => {
      await withCronStore("cron-script-owner", async ({ workspaceDir }) => {
        const runtime = createCronScriptRuntime({
          config: { agents: { defaults: { workspace: workspaceDir, skipBootstrap: true } } },
        });
        const ownerSessionKey = "agent:main:telegram:work:direct:123";
        const job = createJob(
          { deps: { nowMs: () => startedAt } },
          {
            name: "Scheduled report",
            enabled: true,
            agentId: "main",
            owner: { agentId: "main", sessionKey: ownerSessionKey, accountId: "work" },
            schedule: { kind: "every", everyMs: 60_000 },
            sessionTarget: "isolated",
            wakeMode: "next-heartbeat",
            payload:
              source === "trigger"
                ? { kind: "agentTurn", message: "Collect the report", toolsAllow: ["read"] }
                : { kind: "script", script: 'return { notify: "done" };', toolsAllow: ["read"] },
            trigger: source === "trigger" ? { script: "return { fire: false };" } : undefined,
            delivery: { mode: "none" },
            failureAlert: { after: 1 },
          },
          {
            scheduledToolPolicy: {
              version: 1,
              mode: "account",
              ownerSessionKey,
              ownerAccountId: "work",
            },
          },
        );
        const run = vi.fn<NonNullable<CronServiceDeps["runScriptJob"]>>(async (params) => {
          const result = await runtime.executePayload(params);
          if (result.kind !== "error") {
            throw new Error("Unexpected script execution");
          }
          return cronScriptFailureOutcome("payload", result);
        });
        const notices = await executeAndApply(job, {
          admitScheduledOccurrence: async () => TEST_SCHEDULED_OCCURRENCE,
          evaluateCronTrigger: runtime.evaluateTrigger,
          runScriptJob: run,
        });
        expect(run).toHaveBeenCalledTimes(source === "payload" ? 1 : 0);
        expect(job.state.lastError).toContain("no recorded creator channel");
        expect(job.enabled).toBe(true);
        expect(notices).toMatchObject([
          {
            kind: "auto-disabled",
            noticeMode: "owner-post",
            text: expect.stringContaining("ask the agent to save this automation's tools again"),
          },
        ]);
        expect(cronJobNeedsCreatorReauthorization({ job })).toBe(true);
        expect(job.state.lastFailureAlertAtMs).toBe(endedAt);
        expect(job.state.failureAlertIncident?.scope).toBe(
          source === "trigger" ? "trigger" : "run",
        );
        applyJobPatch(
          job,
          { payload: job.payload },
          {
            scheduledToolPolicy: job.scheduledToolPolicy,
            toolsAllowProvenance: {
              version: 1,
              source: "final-executable-surface",
              callerOrigin: { kind: "external", channel: "telegram" },
            },
          },
        );
        expect(cronJobNeedsCreatorReauthorization({ job })).toBe(false);
        if (source === "payload") {
          return;
        }
        const quiet = await executeAndApply(
          job,
          {
            evaluateCronTrigger: async () => ({ kind: "evaluated", fire: false }),
          },
          startedAt + 60_000,
        );
        expect(quiet).toEqual([]);
        expect(job.state.failureAlertIncident).toBeUndefined();
        expect(job.state.lastFailureAlertAtMs).toBeUndefined();
        const later = await executeAndApply(
          job,
          {
            evaluateCronTrigger: async () => ({
              kind: "error",
              code: "internal_error",
              error: "new check failed",
            }),
          },
          startedAt + 120_000,
        );
        expect(later.map((notice) => notice.kind)).toEqual(["failure-repair"]);
      });
    },
  );

  it("keeps a failed agent run open across a quiet condition check", async () => {
    const job = createJob(
      { deps: { nowMs: () => startedAt } },
      {
        name: "Conditional report",
        enabled: true,
        owner: { sessionKey: "agent:main:owner" },
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "next-heartbeat",
        trigger: { script: "return { fire: true };" },
        payload: { kind: "agentTurn", message: "Collect the report" },
        delivery: { mode: "none" },
        failureAlert: { after: 1 },
      },
    );
    const run = vi.fn<NonNullable<CronServiceDeps["runIsolatedAgentJob"]>>(async () => ({
      status: "error",
      error: "report failed",
    }));
    const check = (fire: boolean, at: number) =>
      executeAndApply(
        job,
        {
          evaluateCronTrigger: async () => ({ kind: "evaluated", fire }),
          runIsolatedAgentJob: run,
        },
        at,
      );
    expect(await check(true, startedAt)).toMatchObject([{ kind: "failure-repair" }]);
    expect(await check(false, startedAt + 60_000)).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(job.state.failureAlertIncident?.scope).toBe("run");
    expect(job.state.lastFailureAlertAtMs).toBe(endedAt);
  });

  it.each([
    { error: operatorRefusalText("role-denies", "run this automation"), kept: false },
    { error: operatorRefusalText("sign-in-ended", "run this automation"), kept: false },
    { error: "report failed", kept: true },
  ])("a quiet condition check ends only a wait for access: $error", async ({ error, kept }) => {
    const job = createJob(
      { deps: { nowMs: () => startedAt } },
      {
        name: "Conditional report",
        enabled: true,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "next-heartbeat",
        trigger: { script: "return { fire: true };" },
        payload: { kind: "agentTurn", message: "Collect the report" },
        delivery: { mode: "none" },
      },
    );
    const check = (fire: boolean, at: number) =>
      executeAndApply(
        job,
        {
          evaluateCronTrigger: async () => ({ kind: "evaluated", fire }),
          runIsolatedAgentJob: async () => ({ status: "error", error }),
        },
        at,
      );
    await check(true, startedAt);
    expect(job.state).toMatchObject({ lastError: error, lastRunStatus: "error" });
    await check(false, startedAt + 60_000);
    expect(job.state.lastError).toBe(kept ? error : undefined);
    expect(job.state.lastRunStatus).toBe(kept ? "error" : undefined);
    expect(job.enabled).toBe(true);
  });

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
          noticeMode: "post-or-queue",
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
          noticeMode: "post-or-queue",
          payload: { text: expect.stringContaining("human owner no longer exists") },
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

  it.each([
    ["at", "HTTP 529", "overloaded"],
    ["every", "HTTP 529", "overloaded"],
    ["at", "This operation was aborted", "timeout"],
  ] as const)(
    "keeps the retry schedule and stored reason for %s jobs after %s",
    async (scheduleKind, error, reason) => {
      const job = makeJob(scheduleKind);
      await executeAndApply(job, {
        runIsolatedAgentJob: vi.fn(async () => ({
          status: "error" as const,
          error,
          provider: "provider-fixture",
        })),
      });
      expect(job.state.lastErrorReason).toBe(reason);
      expect(job.enabled).toBe(true);
      expect(job.state.nextRunAtMs).toBe(endedAt + 30_000);
    },
  );

  it("retries a one-shot whose unattributed failure is a versioned HTTP 5xx (#197710)", async () => {
    const job = makeJob("at");
    await executeAndApply(job, {
      runIsolatedAgentJob: vi.fn(async () => ({ status: "error" as const, error: "HTTP/2 502" })),
    });
    expect(job.enabled).toBe(true);
    expect(job.state.nextRunAtMs).toBe(endedAt + 30_000);
  });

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
