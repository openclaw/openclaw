import { describe, expect, it, vi } from "vitest";
import {
  createCronRegressionState,
  createDueIsolatedJob,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { restoreCronOperatorSource } from "../../gateway/cron-operator-source.js";
import {
  OperatorRefusalError,
  operatorRefusalText,
  refuseMissingCronPinnedAccount,
} from "../../gateway/operator-refusal.js";
import { recoveryFixture } from "../../gateway/operator-run-recovery.test-support.js";
import { createReadService } from "../../gateway/server-methods/cron-read.test-support.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { markCronJobActive } from "../active-jobs.js";
import { CRON_AGENT_SELECTION_REQUIRED_MESSAGE } from "../agent-id.js";
import { CronOperatorSourceError, cronOperatorSourceRefusal } from "../operator-source-error.js";
import { readCronRunHistoryPageForTests } from "../run-history.test-support.js";
import { cronScriptFailureMetadata, formatCronScriptFailure } from "../script-failure.js";
import { loadCronStore, saveCronStore } from "../store.js";
import { cronStoreKey } from "../store/key.js";
import { createCronScriptRuntime } from "../trigger-script.js";
import type { CronJob, CronJobExecutionResult, CronRunOutcome, CronStoredJob } from "../types.js";
import { normalizeCronRunErrorText } from "./execution-errors.js";
import {
  createAlertJob,
  createAlertState,
  finalizeAlertOutcome,
  type SendCronFailureAlert,
} from "./failure-alerts.test-support.js";
import { resolveCronOperatorExecutionRevision } from "./jobs-tool-policy.js";
import { applyJobResultAndDrainNotifications } from "./notification.test-helpers.js";
import { handOver, start as startCronService, stop as stopCronService } from "./ops-lifecycle.js";
import { readJob as readCronJob } from "./ops-read.js";
import { run as forceCronRun } from "./ops-run.js";
import { finishCronRun } from "./run-history.js";
import { restoreFinalizedStartupRun } from "./startup-run-repair.js";
import type { CronServiceDeps, DeferredCronNotifications } from "./state.js";
import { executeJobCore } from "./timer-execution.js";
import { authorCronRunCompletion } from "./timer-job-runner.js";
import { finalizeCompletedCronRunOutcomes } from "./timer-outcome-finalization.js";
import { applyTriggerNoFireResult } from "./timer-outcomes.js";

const fixtures = setupCronRegressionFixtures({ prefix: "cron-failure-alert-outcome-" });

describe("cron failure alert outcome write-back", () => {
  const dueAt = Date.parse("2026-08-01T15:00:00.000Z");
  const endedAt = dueAt + 10;

  it("retains a stored operator-source incident when an authorized force run retries the refused source", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const store = fixtures.makeStorePath();
      const profile = ensureProfileForEmail("fixture-operator-source@example.test");
      setUserProfileRole(profile.id, "scheduler");
      const fixture = await recoveryFixture(stateDir, profile.id, {
        scopes: ["operator.read", "operator.cron"],
        config: {
          gateway: {
            roles: {
              default: "reader",
              definitions: {
                scheduler: {
                  scopes: ["operator.read", "operator.cron"],
                  agents: "*",
                  sessions: { others: "none" },
                },
                reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
              },
            },
          },
        },
      });
      setUserProfileRole(profile.id, "reader");
      const job: CronStoredJob = createAlertJob({ id: "stored-operator-envelope", dueAt });
      delete job.state.runningAtMs;
      job.delivery = { mode: "none" };
      job.failureAlert = { after: 1, cooldownMs: 0, channel: "telegram", to: "19098680" };
      job.operatorSource = {
        source: {
          kind: "gateway",
          version: 1,
          agentId: "main",
          sourceRunId: "fixture-source",
          snapshot: fixture.snapshot,
        },
        executionRevision: resolveCronOperatorExecutionRevision(job),
      };
      const refusal =
        "Your role on this Gateway does not allow it. Ask a Gateway admin to do it, or to add the permission to your role.";
      const legacy = new CronOperatorSourceError(
        new Error(`I did not run this automation. ${refusal}`),
      ).message;
      const current = new CronOperatorSourceError(
        new OperatorRefusalError("role-denies", { action: "run this automation" }),
      ).message;
      let now = dueAt - 1_000;
      const makeState = (preUpgrade: boolean) => {
        const send = vi.fn<SendCronFailureAlert>(async ({ onDeliverySettled }) => {
          await onDeliverySettled({ delivered: true, status: "delivered" });
        });
        const state = createAlertState({
          storePath: store.storePath,
          nowMs: () => now,
          sendCronFailureAlert: send,
        });
        state.deps.runIsolatedAgentJob = async ({ job: scheduled, abortSignal }) => {
          const context = fixture.context;
          const admitted = await restoreCronOperatorSource({
            job: scheduled,
            context,
            signal: abortSignal,
            deliveryAttemptFence: null,
            sourceGuard() {},
          }).catch((error: unknown) => error);
          expect(admitted).toBeInstanceOf(CronOperatorSourceError);
          expect(admitted).toMatchObject({ message: current, cause: { refusal: "role-denies" } });
          const result = cronOperatorSourceRefusal(admitted);
          return {
            ...result,
            error: preUpgrade ? legacy : result.error,
            admissionDisposition: "rejected",
          };
        };
        return { state, send };
      };
      const before = makeState(true);
      let runtime = before;
      const reads = createReadService({
        storePath: store.storePath,
        cronEnabled: false,
        enqueueSystemEvent() {},
        runIsolatedAgentJob: vi.fn(),
      });
      vi.spyOn(reads, "getDefaultAgentId").mockReturnValue("main");
      vi.spyOn(reads, "getJob").mockImplementation((id) =>
        runtime.state.store?.jobs.find((entry) => entry.id === id),
      );
      fixture.context.cron = reads;
      const fail = async (at: number, expected: string) => {
        now = at;
        await expect(forceCronRun(runtime.state, job.id, "force")).resolves.toMatchObject({
          ok: true,
          ran: true,
        });
        await Promise.all(runtime.send.mock.results.map(({ value }) => value));
        const saved = (await loadCronStore(store.storePath)).jobs[0]!;
        expect(saved.enabled).toBe(false);
        expect(saved.state.lastError).toBe(expected);
        return saved.state;
      };

      await saveCronStore(store.storePath, { version: 1, jobs: [job] });
      await startCronService(before.state);
      await fail(endedAt, legacy);
      const saved = await fail(endedAt + 60_000, legacy);
      expect(before.send).toHaveBeenCalledOnce();
      expect(saved.consecutiveErrors).toBe(2);
      expect(saved.failureAlertIncident?.signature).toMatch(
        new RegExp(`^[a-f0-9]{64}~${sha256Hex(legacy)}@0$`),
      );
      stopCronService(before.state);
      await before.state.schedulerDrain;

      const after = makeState(false);
      runtime = after;
      try {
        await startCronService(after.state);
        expect(after.state.store?.jobs[0]?.state).toMatchObject({
          failureAlertIncident: saved.failureAlertIncident,
          lastError: legacy,
          lastFailureAlertAtMs: endedAt,
          consecutiveErrors: 2,
        });
        const reminderAt = endedAt + 24 * 60 * 60_000;
        const quiet = await fail(reminderAt - 1, current);
        expect.soft(after.send).not.toHaveBeenCalled();
        expect(quiet.lastFailureAlertAtMs).toBe(endedAt);
        expect.soft(quiet.failureAlertIncident).toEqual(saved.failureAlertIncident);
        await fail(reminderAt, current);
        expect(after.send).toHaveBeenCalledOnce();
        expect
          .soft(after.send.mock.lastCall?.[0].payload.text)
          .toContain("failed 4 times in a row");
        expect(
          readCronRunHistoryPageForTests({
            storeKey: cronStoreKey(store.storePath),
            jobId: job.id,
            sortDir: "asc",
          }).entries.map((entry) => entry.error),
        ).toEqual([legacy, legacy, current, current]);
      } finally {
        stopCronService(after.state);
        await after.state.schedulerDrain;
      }
    }));

  it.each(["trigger", "payload"] as const)(
    "continues a persisted sandbox refusal streak after restarting with new %s wording",
    async (source) => {
      const store = fixtures.makeStorePath();
      const job: CronStoredJob = createAlertJob({ id: `stored-${source}-refusal`, dueAt });
      delete job.state.runningAtMs;
      if (source === "trigger") {
        job.payload = { kind: "command", argv: ["never-executed"] };
        job.trigger = { script: "return { fire: true }" };
      } else {
        job.payload = { kind: "script", script: "throw new Error('sandbox must refuse first')" };
      }
      job.sourceConversation = { sessionKey: "agent:main:dashboard:parent", sessionId: "parent" };
      job.delivery = { mode: "none" };
      job.failureAlert = { after: 1, cooldownMs: 0, channel: "telegram", to: "19098680" };
      const sandboxGuidance =
        "This script runs outside a chat and cannot use the restricted environment your session requires. Use a conversation automation that supports these restrictions instead.";
      const historicalText = `I did not authorize this script. ${sandboxGuidance}`;
      const currentText = `OpenClaw did not authorize this script. ${sandboxGuidance}`;
      const wrapError = (error: string) =>
        source === "trigger"
          ? `cron trigger evaluation failed (internal_error): ${error}`
          : `cron script payload failed (internal_error): ${error}`;
      const legacy = wrapError(historicalText);
      const current = wrapError(currentText);
      let now = dueAt - 1_000;
      const mint = vi.fn(async () => {
        throw new Error("Parent sandbox must refuse before minting");
      });
      const runCommandJob = vi.fn(async () => {
        throw new Error("Refused trigger must not execute the command");
      });
      const makeState = (preUpgrade: boolean) => {
        const send = vi.fn<SendCronFailureAlert>(async ({ onDeliverySettled }) => {
          await onDeliverySettled({ delivered: true, status: "delivered" });
        });
        const state = createAlertState({
          storePath: store.storePath,
          nowMs: () => now,
          sendCronFailureAlert: send,
        });
        state.deps.admitScheduledOccurrence = async () => ({
          childParent: { sandbox: "required", assertCurrent() {} },
          async admitRequester() {},
          mint,
          release() {},
        });
        const scripts = createCronScriptRuntime({ config: {} });
        const historical = {
          kind: "error",
          code: "internal_error",
          error: historicalText,
        } as const;
        if (source === "trigger") {
          state.deps.evaluateCronTrigger = preUpgrade
            ? async () => historical
            : scripts.evaluateTrigger;
        } else {
          state.deps.runScriptJob = async (request) => {
            const execution = preUpgrade ? historical : await scripts.executePayload(request);
            expect(execution.kind).toBe("error");
            if (execution.kind !== "error") {
              throw new Error("A sandboxed parent must refuse the script payload");
            }
            return {
              status: "error",
              error: formatCronScriptFailure("payload", execution.code, execution.error),
              ...cronScriptFailureMetadata("payload", execution.code),
            };
          };
        }
        state.deps.runCommandJob = runCommandJob;
        return { state, send };
      };
      const readJob = async () => (await loadCronStore(store.storePath)).jobs[0]!;
      const readErrors = () =>
        readCronRunHistoryPageForTests({
          storeKey: cronStoreKey(store.storePath),
          jobId: job.id,
          sortDir: "asc",
        }).entries.map((entry) => entry.error);
      const runSandboxFailure = async (
        runtime: ReturnType<typeof makeState>,
        at: number,
        expected: string,
      ) => {
        now = at;
        const stored = await readJob();
        const result = await executeJobCore(runtime.state, stored, undefined, {
          migrationPending: false,
        });
        expect(result).toMatchObject({
          status: "error",
          error: expected,
          failureNotificationDetail: {
            kind: "script-failure",
            source,
            code: "internal_error",
          },
        });
        await finalizeCompletedCronRunOutcomes(runtime.state, [
          {
            jobId: stored.id,
            job: stored,
            activeJobMarker: markCronJobActive(stored.id),
            ...authorCronRunCompletion(stored, result),
            startedAt: now - 10,
            endedAt: now,
          },
        ]);
        await Promise.all(runtime.send.mock.results.map(({ value }) => value));
        return await readJob();
      };

      await saveCronStore(store.storePath, { version: 1, jobs: [job] });
      const before = makeState(true);
      await startCronService(before.state);
      await runSandboxFailure(before, endedAt, legacy);
      const saved = await runSandboxFailure(before, endedAt + 60_000, legacy);
      expect(before.send).toHaveBeenCalledOnce();
      expect(saved.state.consecutiveErrors).toBe(2);
      expect(saved.state.failureAlertIncident?.signature).toMatch(
        new RegExp(`^[a-f0-9]{64}~${sha256Hex(legacy)}@0$`),
      );
      expect(readErrors()).toEqual([legacy, legacy]);
      stopCronService(before.state);
      await before.state.schedulerDrain;

      const after = makeState(false);
      try {
        await startCronService(after.state);
        expect(after.state.store?.jobs.find((entry) => entry.id === job.id)?.state).toMatchObject({
          failureAlertIncident: saved.state.failureAlertIncident,
          lastFailureAlertAtMs: endedAt,
          lastError: legacy,
          consecutiveErrors: 2,
        });
        const reminderAt = endedAt + 24 * 60 * 60_000;
        const quiet = await runSandboxFailure(after, reminderAt - 1, current);
        expect(after.send).not.toHaveBeenCalled();
        expect(quiet.state.lastFailureAlertAtMs).toBe(endedAt);
        expect.soft(quiet.state.failureAlertIncident).toEqual(saved.state.failureAlertIncident);
        const reminded = await runSandboxFailure(after, reminderAt, current);
        expect(after.send).toHaveBeenCalledOnce();
        expect
          .soft(after.send.mock.lastCall?.[0].payload.text)
          .toContain("failed 4 times in a row");
        expect(reminded.state.lastError).toBe(current);
        expect(readErrors()).toEqual([legacy, legacy, current, current]);
        expect(runCommandJob).not.toHaveBeenCalled();
        expect(mint).not.toHaveBeenCalled();
      } finally {
        stopCronService(after.state);
        await after.state.schedulerDrain;
      }
    },
  );

  async function runFailure(params: {
    id: string;
    sendCronFailureAlert: SendCronFailureAlert;
    fallbackAudience?: "blocked" | "creator" | "shared";
  }) {
    const store = fixtures.makeStorePath();
    const job: CronStoredJob = createAlertJob({ id: params.id, dueAt });
    if (params.fallbackAudience === "blocked") {
      job.sessionTarget = "session:agent:main:shared-report";
      job.delivery = { mode: "announce", directPolicy: "block" };
    } else if (params.fallbackAudience === "creator") {
      job.agentId = "main";
      job.sessionTarget = "session:agent:main:daily-report";
      job.sourceConversation = {
        sessionKey: "agent:main:creator",
        sessionId: "creator",
      };
    }
    await saveCronStore(store.storePath, { version: 1, jobs: [job] });
    const state = createAlertState({
      storePath: store.storePath,
      nowMs: () => endedAt,
      sendCronFailureAlert: params.sendCronFailureAlert,
    });
    const enqueueSessionEvent = vi
      .fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>()
      .mockResolvedValue({ ok: true });
    state.deps.enqueueSessionEvent = enqueueSessionEvent;
    await finalizeAlertOutcome({
      state,
      job,
      status: "error",
      error: "provider unavailable",
      startedAt: dueAt,
      endedAt,
    });
    return { store, state, job, enqueueSessionEvent };
  }

  it("keeps a stored refusal incident and its streak through a copy change", async () => {
    const store = fixtures.makeStorePath();
    const job = createAlertJob({ id: "stored-refusal-incident", dueAt });
    job.delivery = { mode: "none" };
    job.failureAlert = { after: 1, cooldownMs: 0, channel: "telegram", to: "19098680" };
    const missingAccount = new Error('Auth profile "openai:example" was not found.');
    const legacy = normalizeCronRunErrorText(
      new Error(
        "I did not run this automation. Its pinned inference account no longer exists. Pick another account with `openclaw automations edit <jobId> --model <provider/model>@<account>`, or remove the pin with `--model <provider/model>`.",
        { cause: missingAccount },
      ),
    );
    const current = normalizeCronRunErrorText(refuseMissingCronPinnedAccount(missingAccount));
    const providerFailure = "Selected inference account catalog changed";
    let now = endedAt;
    const makeState = () => {
      const send = vi.fn<SendCronFailureAlert>(async (params) => {
        await params.onDeliverySettled({ delivered: true, status: "delivered" });
      });
      const state = createAlertState({
        storePath: store.storePath,
        nowMs: () => now,
        sendCronFailureAlert: send,
      });
      return { state, send };
    };
    let runtime = makeState();
    const readJob = async () => (await loadCronStore(store.storePath)).jobs[0]!;
    const fail = async (error: string, at: number) => {
      now = at;
      const stored = await readJob();
      await finalizeCompletedCronRunOutcomes(runtime.state, [
        {
          jobId: stored.id,
          job: stored,
          activeJobMarker: markCronJobActive(stored.id),
          ...authorCronRunCompletion(stored, { status: "error", error, provider: "openai" }),
          startedAt: now - 10,
          endedAt: now,
        },
      ]);
      await Promise.all(runtime.send.mock.results.map((result) => result.value));
      return (await readJob()).state;
    };
    await saveCronStore(store.storePath, { version: 1, jobs: [job] });
    await fail(providerFailure, endedAt);
    const firstRefusedAt = endedAt + 60_000;
    await fail(legacy, firstRefusedAt);
    const saved = await fail(legacy, firstRefusedAt + 60_000);
    expect(runtime.send).toHaveBeenCalledTimes(2);
    expect(runtime.send.mock.lastCall?.[0].payload.text).toContain(
      'Automation "stored-refusal-incident" failed\nCause: automation-account-missing',
    );
    expect(saved).toMatchObject({
      consecutiveErrors: 3,
      lastError: legacy,
      lastFailureAlertAtMs: firstRefusedAt,
    });
    expect(saved.failureAlertIncident?.signature).toMatch(
      new RegExp(`^[a-f0-9]{64}~${sha256Hex(legacy)}@1$`),
    );

    runtime = makeState();
    const reminderAt = firstRefusedAt + 24 * 60 * 60_000;
    const withinQuietPeriod = await fail(current, reminderAt - 1);
    expect.soft(runtime.send).not.toHaveBeenCalled();
    expect.soft(withinQuietPeriod.lastFailureAlertAtMs).toBe(firstRefusedAt);
    expect.soft(withinQuietPeriod.failureAlertIncident).toEqual(saved.failureAlertIncident);

    const atReminder = await fail(current, reminderAt);
    expect.soft(runtime.send).toHaveBeenCalledOnce();
    expect
      .soft(runtime.send.mock.lastCall?.[0].payload.text)
      .toContain('Automation "stored-refusal-incident" failed 4 times in a row');
    expect(atReminder.lastError).toBe(current);
    expect(
      readCronRunHistoryPageForTests({
        storeKey: cronStoreKey(store.storePath),
        jobId: job.id,
        sortDir: "asc",
      }).entries.map((entry) => entry.error),
    ).toEqual([providerFailure, legacy, legacy, current, current]);

    await fail(
      operatorRefusalText("automation-owner-removed", "run this automation"),
      reminderAt + 60_000,
    );
    expect(runtime.send).toHaveBeenCalledTimes(2);
    expect(runtime.send.mock.lastCall?.[0].payload.text).toContain(
      'Automation "stored-refusal-incident" failed\nCause: automation-owner-removed',
    );
  });

  it.each([
    { name: "the original owner", initialOwner: "alpha" },
    { name: "an unresolved owner", initialOwner: undefined },
  ])(
    "keeps $name for delayed failure fallback after the default changes",
    async ({ initialOwner }) => {
      const store = fixtures.makeStorePath();
      const job = createAlertJob({ id: "alert-delayed-fallback-routing", dueAt });
      job.wakeMode = "now";
      await saveCronStore(store.storePath, { version: 1, jobs: [job] });
      const delivery = createDeferred();
      const send = vi.fn<SendCronFailureAlert>(async (params) => {
        await delivery.promise;
        await params.onDeliverySettled({ delivered: false, status: "not-delivered" });
      });
      let currentDefault = initialOwner;
      const state = createAlertState({
        storePath: store.storePath,
        nowMs: () => endedAt,
        sendCronFailureAlert: send,
      });
      state.deps.defaultAgentId = undefined;
      state.deps.resolveDefaultAgentId = () => currentDefault;
      await finalizeAlertOutcome({
        state,
        job,
        status: "error",
        error: "provider unavailable",
        startedAt: dueAt,
        endedAt,
      });
      expect(send).toHaveBeenCalledOnce();
      currentDefault = "beta";
      delivery.resolve();
      const [settlement] = await Promise.allSettled([send.mock.results[0]?.value]);
      expect((await loadCronStore(store.storePath)).jobs[0]?.state).toMatchObject({
        lastFailureAlertAtMs: endedAt,
        lastFailureNotificationDelivered: false,
        lastFailureNotificationDeliveryStatus: "not-delivered",
      });
      if (initialOwner) {
        expect(settlement).toMatchObject({ status: "fulfilled" });
        expect(state.deps.enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
          expect.any(String),
          expect.objectContaining({ agentId: "alpha" }),
        );
      } else {
        expect(settlement).toMatchObject({
          status: "rejected",
          reason: expect.objectContaining({
            code: "AGENT_SELECTION_REQUIRED",
            message: CRON_AGENT_SELECTION_REQUIRED_MESSAGE,
          }),
        });
        expect(state.deps.enqueueSessionEvent).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["explicit transport owner", "queue session owner"] as const)(
    "delivers to the %s when the default getter becomes unavailable after commit",
    async (owner) => {
      const store = fixtures.makeStorePath();
      const job = createAlertJob({ id: "alert-owned-without-default", dueAt });
      job.wakeMode = "now";
      if (owner === "explicit transport owner") {
        job.agentId = "alpha";
      } else {
        job.sessionTarget = "session:agent:session-owner:main";
        job.sessionKey = "agent:creator-owner:main";
      }
      await saveCronStore(store.storePath, { version: 1, jobs: [job] });
      const send = vi.fn<SendCronFailureAlert>(async (params) => {
        await params.onDeliverySettled({ delivered: true, status: "delivered" });
      });
      const state = createAlertState({
        storePath: store.storePath,
        nowMs: () => endedAt,
        sendCronFailureAlert: send,
      });
      if (owner === "queue session owner") {
        state.deps.sendCronFailureAlert = undefined;
      }
      state.deps.resolveDefaultAgentId = () => "other";
      const finished = vi.fn(() => {
        state.deps.resolveDefaultAgentId = () => {
          throw new Error("default routing unavailable");
        };
      });
      state.deps.onEvent = (event) => {
        if (event.action === "finished") {
          finished();
        }
      };
      await finalizeAlertOutcome({
        state,
        job,
        status: "error",
        error: "provider unavailable",
        startedAt: dueAt,
        endedAt,
      });
      expect(finished).toHaveBeenCalledOnce();
      expect((await loadCronStore(store.storePath)).jobs[0]?.state).toMatchObject({
        lastRunStatus: "error",
        lastFailureAlertAtMs: endedAt,
      });
      if (owner === "explicit transport owner") {
        expect(send).toHaveBeenCalledOnce();
        await send.mock.results[0]?.value;
        expect((await loadCronStore(store.storePath)).jobs[0]?.state).toMatchObject({
          lastFailureNotificationDelivered: true,
          lastFailureNotificationDeliveryStatus: "delivered",
        });
        expect(state.deps.enqueueSessionEvent).not.toHaveBeenCalled();
      } else {
        expect(send).not.toHaveBeenCalled();
        expect(state.deps.enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining('Automation "alert-owned-without-default" failed'),
          expect.objectContaining({
            agentId: "session-owner",
            sessionKey: "agent:session-owner:main",
          }),
        );
      }
    },
  );

  it.each([
    ["execution", "not-delivered", 1],
    ["execution", "delivered", 1],
    ["execution", "unknown", 1],
    ["delivery", "not-delivered", 1],
    ["delivery", "delivered", 1],
    ["delivery", "unknown", 1],
    ["execution", "not-delivered", 2],
  ] as const)(
    "retries only confirmed non-delivery across a skip after %s failure, %s alert, threshold %i",
    async (failure, initialStatus, after) => {
      const store = fixtures.makeStorePath();
      let now = dueAt;
      let deliveryStatus = initialStatus;
      const firstAlertAt = dueAt + (after - 1) * 60_000;
      const job = createAlertJob({ id: crypto.randomUUID(), dueAt });
      job.agentId = "main";
      job.owner = { agentId: "main", sessionKey: "agent:main:owner" };
      job.failureAlert = { after, cooldownMs: 60_000 };
      job.activeHours = {
        start: new Date(firstAlertAt + 120_000).toISOString().slice(11, 16),
        end: new Date(firstAlertAt + 60_000).toISOString().slice(11, 16),
        timezone: "UTC",
      };
      job.delivery = {
        mode: failure === "delivery" ? "webhook" : "none",
        to: "https://primary.example.test",
        failureDestination: { mode: "webhook", to: "https://alerts.example.test" },
      };
      const send = vi.fn<SendCronFailureAlert>(async (params) => {
        await params.onDeliverySettled({
          status: deliveryStatus,
          delivered: deliveryStatus === "unknown" ? undefined : deliveryStatus === "delivered",
        });
      });
      const state = createAlertState({
        storePath: store.storePath,
        nowMs: () => now,
        sendCronFailureAlert: send,
      });
      state.deps.runCronFailureRepair = vi.fn();
      const onEvent = vi.fn();
      state.deps.onEvent = onEvent;
      await saveCronStore(store.storePath, { version: 1, jobs: [job] });
      const failureResult: CronJobExecutionResult =
        failure === "execution"
          ? { status: "error", error: "same execution failure" }
          : {
              status: "ok",
              delivered: false,
              deliveryAttempted: true,
              deliveryError: "same delivery rejection",
            };
      const complete = async (result: CronJobExecutionResult, runId?: string) => {
        const current = (await loadCronStore(store.storePath)).jobs[0]!;
        await finalizeCompletedCronRunOutcomes(state, [
          {
            jobId: job.id,
            job: current,
            activeJobMarker: markCronJobActive(job.id),
            ...authorCronRunCompletion(current, result),
            startedAt: now,
            endedAt: now + 10,
            ...(runId
              ? {
                  request: {
                    executionJob: current,
                    preserveCadence: true,
                    scheduleOwnershipAtMs: now,
                    runId,
                  },
                }
              : {}),
          },
        ]);
        await Promise.all(send.mock.results.map(({ value }) => value));
      };
      if (after === 2) {
        await complete(failureResult);
        expect(send).not.toHaveBeenCalled();
        now += 60_000;
      }
      for (let run = 0; run < 4; run++) {
        if (run === 2 && initialStatus === "not-delivered") {
          deliveryStatus = "delivered";
        }
        await complete(failureResult);
        const attempts = initialStatus === "not-delivered" ? Math.min(run + 1, 3) : 1;
        expect(send).toHaveBeenCalledTimes(attempts);
        expect(state.deps.enqueueSessionEvent).toHaveBeenCalledTimes(
          initialStatus === "not-delivered" ? 1 : 0,
        );
        expect(state.deps.runCronFailureRepair).not.toHaveBeenCalled();
        expect((await loadCronStore(store.storePath)).jobs[0]?.state.lastFailureAlertAtMs).toBe(
          firstAlertAt,
        );
        now += 60_000;
        if (run === 0) {
          const current = (await loadCronStore(store.storePath)).jobs[0]!;
          const skipped = await executeJobCore(state, current, undefined, {
            migrationPending: false,
          });
          expect(skipped.status).toBe("skipped");
          await complete(skipped);
          expect(onEvent).toHaveBeenCalledWith(
            expect.objectContaining({
              action: "finished",
              status: "skipped",
              failureNotificationDelivery: undefined,
            }),
            expect.anything(),
          );
          expect(send).toHaveBeenCalledOnce();
          now += 60_000;
          if (after === 2) {
            const runId = "quiet-manual-run";
            await complete(
              {
                status: "ok",
                triggerEval: { fired: false, stateChanged: false },
              },
              runId,
            );
            const history = readCronRunHistoryPageForTests({
              storeKey: cronStoreKey(store.storePath),
              jobId: job.id,
              runId,
            }).entries;
            expect(history).toMatchObject([{ status: "skipped" }]);
            expect(history[0]?.failureNotificationDelivery).toBeUndefined();
            now += 1_000;
            await complete(failureResult);
            expect(send).toHaveBeenCalledOnce();
            now += 60_000;
          }
        }
      }
    },
  );

  it.each([
    ["not-delivered", "skipped"],
    ["delivered", "skipped"],
    ["unknown", "skipped"],
    ["not-delivered", "error"],
    ["delivered", "error"],
    ["unknown", "error"],
    ["not-delivered", "threshold reset"],
  ] as const)(
    "settles a pending alert (%s) after %s without a new notification",
    async (status, intervening) => {
      const { storePath } = fixtures.makeStorePath();
      const job = createAlertJob({ id: crypto.randomUUID(), dueAt });
      delete job.state.runningAtMs;
      job.agentId = "main";
      job.delivery = { mode: "none" };
      const rebuild = intervening === "threshold reset";
      job.failureAlert = {
        mode: "webhook",
        to: "https://example.test/alert",
        after: rebuild ? 2 : 1,
      };
      if (rebuild) {
        job.trigger = { script: "return { fire: true }" };
      }
      job.activeHours = { start: "15:01", end: "15:00", timezone: "UTC" };
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      let now = dueAt - 2_500;
      const gate = createDeferred();
      const send = vi.fn<SendCronFailureAlert>(async ({ onDeliverySettled }) => {
        await gate.promise;
        await onDeliverySettled({
          status,
          delivered: status === "unknown" ? undefined : status === "delivered",
        });
      });
      const state = createAlertState({ storePath, nowMs: () => now, sendCronFailureAlert: send });
      state.deps.runIsolatedAgentJob = async () => ({ status: "error", error: "report failed" });
      let fire = true;
      state.deps.evaluateCronTrigger = async () => ({ kind: "evaluated", fire });
      const run = () => forceCronRun(state, job.id, "force");
      try {
        if (rebuild) {
          await run();
          expect(send).not.toHaveBeenCalled();
          now += 500;
        }
        await run();
        expect(send).toHaveBeenCalledOnce();
        if (rebuild) {
          fire = false;
          now += 500;
          await forceCronRun(state, job.id, "force", { runId: "quiet-manual-run" });
          expect((await loadCronStore(storePath)).jobs[0]?.state.consecutiveErrors).toBe(0);
          fire = true;
        }
        now = intervening === "skipped" ? dueAt + 500 : dueAt - 1_000;
        await run();
        const middle = (await loadCronStore(storePath)).jobs[0]?.state;
        expect(middle?.lastRunStatus).toBe(rebuild ? "error" : intervening);
        if (rebuild) {
          expect(middle?.consecutiveErrors).toBe(1);
        }
        expect(send).toHaveBeenCalledOnce();
        gate.resolve();
        await send.mock.results[0]?.value;
        expect(
          (await loadCronStore(storePath)).jobs[0]?.state.lastFailureNotificationDeliveryStatus,
        ).toBe(status);
        expect(send).toHaveBeenCalledOnce();
        expect(state.deps.enqueueSessionEvent).toHaveBeenCalledTimes(
          status === "not-delivered" ? 1 : 0,
        );
        now = dueAt + 61_000;
        await run();
        await Promise.all(send.mock.results.map(({ value }) => value));
        expect(send).toHaveBeenCalledTimes(status === "not-delivered" ? 2 : 1);
        expect(state.deps.enqueueSessionEvent).toHaveBeenCalledTimes(
          status === "not-delivered" ? 1 : 0,
        );
        const history = readCronRunHistoryPageForTests({
          storeKey: state.deps.storeKey,
          jobId: job.id,
        });
        expect(history.entries.map((entry) => entry.status)).toEqual(
          rebuild
            ? ["error", "error", "skipped", "error", "error"]
            : ["error", intervening, "error"],
        );
        expect(history.entries[1]?.failureNotificationDelivery).toBeUndefined();
      } finally {
        gate.resolve();
        await Promise.allSettled(send.mock.results.map(({ value }) => value));
        stopCronService(state);
        await state.schedulerDrain;
      }
    },
  );

  it.each(["shared", "blocked", "creator"] as const)(
    "keeps transport details in the job record for the %s fallback",
    async (fallbackAudience) => {
      const err = new Error(
        `webhook rejected: token=abcdefghijklmnopqrstuvwxyz123456 ${"x".repeat(2_000)}`,
      );
      let hostStatements = 0;
      const send = vi.fn<SendCronFailureAlert>(async (params) => {
        const statements = observeHostDataSql();
        try {
          await params.onDeliverySettled({
            delivered: false,
            status: "not-delivered",
            error: err.message,
          });
          hostStatements = statements.calls.reduce((sum, call) => sum + call.mock.calls.length, 0);
        } finally {
          statements.restore();
        }
      });
      const { store, enqueueSessionEvent } = await runFailure({
        id: "alert-outcome-redacted-error",
        sendCronFailureAlert: send,
        fallbackAudience,
      });
      expect(send).toHaveBeenCalledOnce();
      await send.mock.results[0]?.value;
      expect(hostStatements).toBe(0);
      expect(
        (await loadCronStore(store.storePath)).jobs[0]?.state.lastFailureNotificationDeliveryStatus,
      ).toBe("not-delivered");
      const persisted = (await loadCronStore(store.storePath)).jobs[0]?.state
        .lastFailureNotificationDeliveryError;
      expect(persisted).toHaveLength(1_000);
      expect(formatErrorMessage(err).length).toBeGreaterThan(1_000);
      expect(persisted).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
      const [fallbackMessage, target] = enqueueSessionEvent.mock.calls[0] ?? [];
      expect(fallbackMessage).toContain("The failure alert couldn't be sent.");
      expect(fallbackMessage).not.toContain("not-delivered");
      expect(fallbackMessage).not.toContain("webhook rejected");
      expect(fallbackMessage).not.toContain("<prompt-data>");
      if (fallbackAudience === "blocked") {
        expect(target).toMatchObject({ sessionKey: "agent:main:shared-report", deliver: false });
      } else if (fallbackAudience === "creator") {
        expect(target).toMatchObject({
          sessionKey: "agent:main:creator",
          requireExactSessionKey: true,
          deliver: false,
        });
      }
      expect(fallbackMessage).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    },
  );

  it.each(["not-delivered", "delivered", "unknown"] as const)(
    "settles a pending %s alert across a same-store cron reload",
    async (status) => {
      const gate = createDeferred();
      const send = vi.fn<SendCronFailureAlert>(async ({ onDeliverySettled }) => {
        await gate.promise;
        await onDeliverySettled({
          status,
          delivered: status === "unknown" ? undefined : status === "delivered",
        });
      });
      const { store, state, job } = await runFailure({
        id: "alert-outcome-handoff",
        sendCronFailureAlert: send,
      });
      const replacement = createAlertState({
        storePath: store.storePath,
        nowMs: () => endedAt,
        sendCronFailureAlert: send,
      });
      try {
        expect(send).toHaveBeenCalledOnce();
        handOver(state);
        await startCronService(replacement);
        gate.resolve();
        await send.mock.results[0]?.value;
        expect(
          (await loadCronStore(store.storePath)).jobs[0]?.state
            .lastFailureNotificationDeliveryStatus,
        ).toBe(status);
        expect(
          (await readCronJob(replacement, job.id))?.state.lastFailureNotificationDeliveryStatus,
        ).toBe(status);
        expect(state.deps.enqueueSessionEvent).toHaveBeenCalledTimes(
          status === "not-delivered" ? 1 : 0,
        );
        expect(send).toHaveBeenCalledOnce();
      } finally {
        gate.resolve();
        stopCronService(replacement);
        await Promise.all([state.schedulerDrain, replacement.schedulerDrain]);
      }
    },
  );

  it.each(["sibling cycle", "newer run", "retired lifecycle"] as const)(
    "rejects a delayed outcome after a %s takes ownership",
    async (replacement) => {
      const gate = createDeferred();
      const send = vi.fn<SendCronFailureAlert>(async (params) => {
        await gate.promise;
        await params.onDeliverySettled(
          replacement === "sibling cycle"
            ? { delivered: true, status: "delivered" }
            : { delivered: false, status: "not-delivered" },
        );
      });
      const { store, state, job } = await runFailure({
        id: "alert-outcome-stale",
        sendCronFailureAlert: send,
      });
      const laterAt = endedAt + (replacement === "sibling cycle" ? 600_000 : 1_000);
      if (replacement === "retired lifecycle") {
        stopCronService(state);
      } else if (replacement === "sibling cycle") {
        const siblingSend = vi.fn<SendCronFailureAlert>(async (params) => {
          await params.onDeliverySettled({
            delivered: false,
            status: "not-delivered",
            error: "recipient not reached",
          });
        });
        const sibling = createAlertState({
          storePath: store.storePath,
          nowMs: () => laterAt,
          sendCronFailureAlert: siblingSend,
        });
        const siblingJob = structuredClone(job);
        siblingJob.state.runningAtMs = laterAt;
        await finalizeAlertOutcome({
          state: sibling,
          job: siblingJob,
          status: "error",
          error: "provider unavailable again",
          startedAt: laterAt - 10,
          endedAt: laterAt,
        });
        expect(siblingSend).toHaveBeenCalledOnce();
        await siblingSend.mock.results[0]?.value;
        expect((await loadCronStore(store.storePath)).jobs[0]?.state.lastFailureAlertAtMs).toBe(
          laterAt,
        );
      } else {
        const currentJob = state.store?.jobs[0];
        if (!currentJob) {
          throw new Error("expected persisted cron job");
        }
        currentJob.state.runningAtMs = laterAt;
        await finalizeAlertOutcome({
          state,
          job: currentJob,
          status: "error",
          error: "provider still unavailable",
          startedAt: laterAt,
          endedAt: laterAt + 10,
        });
        expect(send).toHaveBeenCalledOnce();
      }
      gate.resolve();
      await send.mock.results[0]?.value;
      await Promise.resolve();
      await state.op;
      await Promise.resolve();
      await state.op;
      const persisted = (await loadCronStore(store.storePath)).jobs[0]?.state;
      if (replacement === "sibling cycle") {
        expect(persisted?.lastFailureAlertAtMs).toBe(laterAt);
        expect(persisted?.lastFailureNotificationDelivered).not.toBe(true);
      } else {
        expect(persisted).toMatchObject(
          replacement === "newer run"
            ? {
                lastRunAtMs: laterAt,
                lastFailureAlertAtMs: endedAt,
                lastFailureNotificationDeliveryStatus: "not-requested",
              }
            : { lastFailureNotificationDeliveryStatus: "unknown" },
        );
        expect(state.deps.enqueueSessionEvent).not.toHaveBeenCalled();
      }
    },
  );

  it("restores the live fields when the outcome persist fails", async () => {
    const sendGate = createDeferred();
    const sendCronFailureAlert = vi.fn<SendCronFailureAlert>(async (params) => {
      await sendGate.promise;
      await params.onDeliverySettled({ delivered: false, status: "not-delivered" });
    });
    const { store, state, job } = await runFailure({
      id: "alert-outcome-persist-restore",
      sendCronFailureAlert,
    });

    const database = openOpenClawStateDatabase().db;
    database.exec(`
      CREATE TRIGGER reject_outcome_write
      BEFORE UPDATE ON cron_jobs
      WHEN NEW.store_key = '${cronStoreKey(store.storePath)}' AND NEW.job_id = '${job.id}'
      BEGIN
        SELECT RAISE(ABORT, 'outcome write failed');
      END;
    `);
    try {
      sendGate.resolve();
      await sendCronFailureAlert.mock.results[0]?.value;
      await Promise.resolve();
      await state.op;
      await Promise.resolve();
      await state.op;

      const live = state.store?.jobs[0]?.state;
      expect(live?.lastFailureNotificationDeliveryStatus).toBe("unknown");
      expect(live?.lastFailureNotificationDelivered).toBeUndefined();
      expect(live?.lastFailureNotificationDeliveryError).toBeUndefined();
      const durable = (await loadCronStore(store.storePath)).jobs[0]?.state;
      expect(durable?.lastFailureNotificationDeliveryStatus).toBe("unknown");
      expect(durable?.lastFailureNotificationDelivered).toBeUndefined();
      expect(durable?.lastFailureNotificationDeliveryError).toBeUndefined();
      expect(state.deps.enqueueSessionEvent).toHaveBeenCalledOnce();
    } finally {
      database.exec("DROP TRIGGER IF EXISTS reject_outcome_write;");
    }
  });
});

function createFixture() {
  const store = fixtures.makeStorePath();
  const clock = { now: Date.parse("2026-08-01T15:00:00Z") };
  const job = createDueIsolatedJob({
    id: "recovery-monitor",
    nowMs: clock.now,
    nextRunAtMs: clock.now,
  });
  job.schedule = { kind: "every", everyMs: 60_000, anchorMs: clock.now };
  job.delivery = { mode: "none" };
  job.failureAlert = { after: 1, cooldownMs: 60_000 };
  const sendCronFailureAlert = vi.fn(async () => undefined);
  const state = createCronRegressionState({
    storePath: store.storePath,
    nowMs: () => clock.now,
    sendCronFailureAlert,
    runIsolatedAgentJob: vi.fn(),
  });
  return { store, clock, job, state, sendCronFailureAlert };
}

async function finalize(
  context: ReturnType<typeof createFixture>,
  job: CronJob,
  result: CronRunOutcome,
) {
  await finalizeCompletedCronRunOutcomes(context.state, [
    {
      jobId: job.id,
      job: structuredClone(job),
      activeJobMarker: markCronJobActive(job.id),
      ...authorCronRunCompletion(job, result),
      startedAt: context.clock.now,
      endedAt: context.clock.now + 10,
    },
  ]);
}

describe("cron failure incident startup recovery", () => {
  it("reopens a recurring failure after recovering a released split-commit success", async () => {
    const context = createFixture();
    const { store, clock, state, sendCronFailureAlert } = context;
    await saveCronStore(store.storePath, { version: 1, jobs: [context.job] });
    await finalize(context, context.job, { status: "error", error: "monitor failed" });
    expect(sendCronFailureAlert).toHaveBeenCalledOnce();
    const pendingJob = (await loadCronStore(store.storePath)).jobs[0]!;
    clock.now += 1_000;
    pendingJob.state.runningAtMs = clock.now;
    await saveCronStore(store.storePath, { version: 1, jobs: [pendingJob] });
    await finishCronRun(state, {
      job: pendingJob,
      event: {
        jobId: pendingJob.id,
        action: "finished",
        status: "ok",
        completionStatus: "succeeded",
        runAtMs: clock.now,
        durationMs: 10,
        deliveryStatus: "not-requested",
        nextRunAtMs: context.job.createdAtMs + 60_000,
      },
    });
    const recorded = readCronRunHistoryPageForTests({
      storeKey: cronStoreKey(store.storePath),
      jobId: pendingJob.id,
      status: "ok",
    }).entries;
    expect(recorded).toMatchObject([{ status: "ok", runAtMs: clock.now }]);
    const before = (await loadCronStore(store.storePath)).jobs[0]!;
    expect(before.state.failureAlertIncident?.signature).toBeDefined();
    expect(before.state.runningAtMs).toBe(clock.now);
    expect(sendCronFailureAlert).toHaveBeenCalledOnce();
    try {
      await startCronService(state);
      const recovered = (await loadCronStore(store.storePath)).jobs[0]!;
      expect(recovered.state.runningAtMs).toBeUndefined();
      expect(recovered.state.failureAlertIncident).toBeUndefined();
      expect(recovered.state.lastFailureAlertAtMs).toBeUndefined();
      expect(recovered.state.lastRunStatus).toBe("ok");
      expect(sendCronFailureAlert).toHaveBeenCalledOnce();

      clock.now += 1_000;
      await finalize(context, recovered, { status: "error", error: "monitor failed" });
      expect(sendCronFailureAlert).toHaveBeenCalledTimes(2);
    } finally {
      stopCronService(state);
      await state.schedulerDrain;
    }
  });

  it.each(["trigger", "payload"] as const)(
    "reconciles a quiet startup check after a %s failure without historical notifications",
    async (source) => {
      const { state, job, clock, sendCronFailureAlert } = createFixture();
      await applyJobResultAndDrainNotifications(state, job, {
        status: "error",
        error: "plugin refresh failed",
        ...cronScriptFailureMetadata(source, "plugin_reload_failed"),
        startedAt: clock.now,
        endedAt: clock.now,
      });
      const notifications: DeferredCronNotifications = [];
      restoreFinalizedStartupRun({
        state,
        job,
        runningAtMs: clock.now + 1_000,
        entry: {
          action: "finished",
          jobId: job.id,
          status: "ok",
          ts: clock.now + 1_001,
          runAtMs: clock.now + 1_000,
        },
        triggerEval: { fired: false, stateChanged: false },
        deferredNotifications: notifications,
      });
      expect(notifications).toEqual([]);
      expect(sendCronFailureAlert).toHaveBeenCalledOnce();
      expect(job.state.failureAlertIncident?.scope).toBe(source === "trigger" ? undefined : "run");
    },
  );

  it("keeps a replayed failure without script detail unresolved through a quiet trigger check", async () => {
    const { state, job, clock, sendCronFailureAlert } = createFixture();
    await applyJobResultAndDrainNotifications(state, job, {
      status: "error",
      error: "plugin refresh failed",
      ...cronScriptFailureMetadata("trigger", "plugin_reload_failed"),
      startedAt: clock.now,
      endedAt: clock.now,
    });
    const notifications: DeferredCronNotifications = [];
    restoreFinalizedStartupRun({
      state,
      job,
      runningAtMs: clock.now + 1_000,
      entry: {
        action: "finished",
        jobId: job.id,
        status: "error",
        error: "script failed",
        ts: clock.now + 1_001,
        runAtMs: clock.now + 1_000,
      },
      deferredNotifications: notifications,
    });
    applyTriggerNoFireResult(
      state,
      job,
      {
        startedAt: clock.now + 2_000,
        endedAt: clock.now + 2_001,
        triggerEval: { fired: false, stateChanged: false },
      },
      { deferredNotifications: notifications },
    );
    expect(notifications).toEqual([]);
    expect(job.state.failureAlertIncident?.scope).toBe("run");
    expect(sendCronFailureAlert).toHaveBeenCalledOnce();
  });
});
