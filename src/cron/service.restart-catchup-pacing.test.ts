import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  beginLearningCandidate,
  keepsLearning,
  learningProgress,
} from "../agents/knowledge-scribe-scope.js";
import { observeLearningResponse } from "../agents/provider-transport-fetch.js";
import { toPublicCronJob } from "./public-job.js";
import {
  cronTestDeps,
  cronTestInput,
  cronTestJob,
} from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import {
  createCronServiceWithStateForTest,
  setupCronServiceSuite,
  writeCronStoreSnapshot,
} from "./service.test-harness.js";
import { waitForCronRunQueue } from "./service/run-queue.js";
import { captureCronSchedulerWakeForTest } from "./service/scheduler-actor.test-support.js";
import type { CronServiceDeps } from "./service/state.js";
import { loadCronStore } from "./store.js";
import type { CronJob, CronJobCreate } from "./types.js";

const FIRST_RUN_AT = Date.parse("2026-09-06T12:00:00.000Z");
const MINUTE = 60_000;
const PACED_DELAY = 30 * MINUTE;
const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "openclaw-cron-paced-restart-",
  baseTimeIso: new Date(FIRST_RUN_AT - MINUTE).toISOString(),
});

type RestartCase = {
  label: string;
  paced: boolean;
  restartAfterMs: number;
  expectedNextAfterMs: number;
};

function restartService(storePath: string, overrides: Partial<CronServiceDeps>) {
  return new CronService(
    cronTestDeps({
      storePath,
      log: logger,
      enqueueSessionEvent: undefined,
      runSessionEvent: undefined,
      ...overrides,
    }),
  );
}

function pacedReminder(name: string, expr: string, paced = true): CronJobCreate {
  return cronTestInput({
    name,
    schedule: { kind: "cron", expr, tz: "UTC", staggerMs: 0 },
    ...(paced ? { pacing: { min: "15m", max: "4h" } } : {}),
    payload: { kind: "agentTurn", message: "Check the reminder" },
    delivery: { mode: "none" },
  });
}

function pacedServices(
  storePath: string,
  runIsolatedAgentJob: CronServiceDeps["runIsolatedAgentJob"],
) {
  const create = () => restartService(storePath, { runIsolatedAgentJob });
  return { original: create(), restarted: create() };
}

describe("CronService restart catch-up with dynamic cadence", () => {
  const learning = cronTestInput({
    ...pacedReminder("learn", "0 12 * * *", false),
    declarationKey: "knowledge:scribe:conversations",
    payload: {
      kind: "agentTurn",
      message:
        "Settings:\n- Conversations: active and archived, from any time.\n- Keep caught up: continue while work remains and wake on new chat activity.\n",
    },
  });
  const publicState = async (cron: CronService) =>
    (await cron.list()).map(toPublicCronJob)[0]?.state;
  const throttle = (code = "rate_limit_exceeded", extra: Record<string, string> = {}) =>
    observeLearningResponse(
      Response.json(
        { error: { type: "tokens", code } },
        {
          status: 429,
          headers: {
            "retry-after-ms": "235",
            "retry-after": "1",
            "x-ratelimit-limit-tokens": "40000000",
            "x-ratelimit-remaining-tokens": "141768",
            "x-ratelimit-reset-tokens": "59.787s",
            ...extra,
          },
        },
      ),
    );
  it("backs off through repeated temporary limits without a retry header across restart", async () => {
    const { storePath } = await makeStorePath();
    let attempts = 0;
    const { original, restarted } = pacedServices(storePath, async () => {
      if (++attempts === 4) {
        const summary = "Scribe status: on — 1 learned, 0 skipped, 0 incomplete, 0 remaining";
        Object.assign(learningProgress.getStore() ?? {}, {
          report: summary,
          saved: true,
          advanced: true,
          remaining: 0,
        });
        return { status: "ok", summary };
      }
      await observeLearningResponse(
        Response.json({ error: { code: "rate_limit_exceeded", type: "tokens" } }, { status: 429 }),
      );
      return { status: "error", provider: "openai", error: "429 Too Many Requests" };
    });
    try {
      await original.start();
      const job = await original.add(learning);
      vi.setSystemTime(FIRST_RUN_AT);
      await original.run(job.id, "due");
      expect((await original.readJob(job.id))?.state.nextRunAtMs).toBe(FIRST_RUN_AT + 30000);
      original.stop();
      await restarted.start();
      for (const offset of [30000, 90000]) {
        vi.setSystemTime(FIRST_RUN_AT + offset);
        await restarted.run(job.id, "due");
      }
      expect(await restarted.readJob(job.id)).toMatchObject({
        enabled: true,
        state: {
          consecutiveErrors: 3,
          nextRunAtMs: FIRST_RUN_AT + 390000,
          learningProviderRetryAtMs: FIRST_RUN_AT + 390000,
        },
      });
      vi.setSystemTime(FIRST_RUN_AT + 390000);
      await restarted.run(job.id, "due");
      const recovered = await restarted.readJob(job.id);
      expect(recovered).toMatchObject({
        enabled: true,
        state: { lastRunStatus: "ok", consecutiveErrors: 0 },
      });
      expect(recovered?.state.learningProviderRetryAtMs).toBeUndefined();
    } finally {
      original.stop();
      restarted.stop();
    }
  });
  it.each(["restart", "busy", "edit", "retime", "busy edit", "mid-run", "due busy", "cancel"])(
    "holds the automatic provider floor through %s",
    async (kind) => {
      const { storePath } = await makeStorePath();
      let idle = true;
      const recoverySchedule = {
        kind: "cron",
        expr: "5,15 12 * * *",
        tz: "UTC",
        staggerMs: 0,
      } as const;
      const run = vi
        .fn<CronServiceDeps["runIsolatedAgentJob"]>()
        .mockImplementationOnce(async ({ job }) => {
          if (kind === "mid-run") {
            await cron.update(job.id, { schedule: recoverySchedule });
          }
          await throttle(undefined, { "retry-after": "660" });
          return { status: "error", provider: "openai", error: "429 Too Many Requests" };
        })
        .mockImplementation(async () => {
          if (kind === "cancel") {
            return {
              status: "error",
              error: "cancelled",
              hadPotentialSideEffects: true,
              errorClassification: { kind: "aborted" },
            };
          }
          const summary = "Scribe status: on — 1 learned, 0 skipped, 0 incomplete, 0 remaining";
          Object.assign(learningProgress.getStore()!, {
            report: summary,
            advanced: true,
            remaining: 0,
            incomplete: 0,
          });
          return { status: "ok", summary };
        });
      const cron = restartService(storePath, {
        isExecutionIdle: () => idle,
        runIsolatedAgentJob: run,
      });
      const { cron: restarted, state } = createCronServiceWithStateForTest(
        cronTestDeps({ storePath, log: logger, runIsolatedAgentJob: run }),
      );
      try {
        await cron.start();
        const job = await cron.add({ ...learning, idleOnly: true });
        await cron.run(job.id, "if-enabled");
        const deadline = FIRST_RUN_AT + 10 * MINUTE;
        if (kind === "retime" || kind === "busy edit" || kind === "mid-run") {
          if (kind !== "mid-run") {
            await cron.update(job.id, { enabled: true, schedule: recoverySchedule });
            idle = kind !== "busy edit";
            await cron.run(job.id, "if-enabled");
          }
          expect(run).toHaveBeenCalledTimes(kind === "retime" ? 2 : 1);
          expect((await cron.readJob(job.id))?.state).toMatchObject({
            learningProviderRetryAtMs: deadline,
            nextRunAtMs: FIRST_RUN_AT + 15 * MINUTE,
          });
          expect((await publicState(cron))?.learningProviderRetryAtMs).toBeUndefined();
          return;
        }
        if (kind === "due busy") {
          idle = false;
          vi.setSystemTime(deadline);
          await cron.run(job.id, "due");
          const visible = await publicState(cron);
          expect(visible?.admissionDeferred?.retryAtMs).toBe(deadline + 30000);
          expect(visible?.learningProviderRetryAtMs).toBe(visible?.admissionDeferred?.retryAtMs);
          expect(run).toHaveBeenCalledTimes(1);
          return;
        }
        if (kind === "edit") {
          await cron.update(job.id, {
            enabled: true,
            payload: {
              kind: "agentTurn",
              message:
                learning.payload.kind === "agentTurn"
                  ? learning.payload.message.replace("active and archived", "active only")
                  : "",
            },
          });
          expect(await cron.readJob(job.id)).toMatchObject({
            state: { learningProviderRetryAtMs: deadline, consecutiveErrors: 1 },
          });
          return;
        }
        await cron.run(job.id, "if-enabled");
        expect(run).toHaveBeenCalledTimes(2);
        if (kind === "busy") {
          idle = false;
          await cron.run(job.id, "if-enabled");
          expect((await cron.readJob(job.id))?.state.admissionDeferred?.retryAtMs).toBe(deadline);
        }
        cron.stop();
        vi.setSystemTime(FIRST_RUN_AT + MINUTE);
        const { wake } = await captureCronSchedulerWakeForTest(() => restarted.start());
        vi.setSystemTime(deadline - 1);
        await wake(state);
        await waitForCronRunQueue(state);
        expect(run).toHaveBeenCalledTimes(2);
        const due = kind === "cancel" ? FIRST_RUN_AT + 24 * 60 * MINUTE : deadline;
        expect((await restarted.readJob(job.id))?.state.nextRunAtMs).toBe(due);
        vi.setSystemTime(deadline);
        await wake(state);
        await waitForCronRunQueue(state);
        expect(run).toHaveBeenCalledTimes(kind === "cancel" ? 2 : 3);
      } finally {
        cron.stop();
        restarted.stop();
      }
    },
  );
  it("a checkpoint before throttling resets only the empty streak", async () => {
    const { storePath } = await makeStorePath();
    let runs = 0;
    const cron = restartService(storePath, {
      runIsolatedAgentJob: async () => {
        if (++runs === 2) {
          const progress = learningProgress.getStore();
          if (progress) {
            progress.saved = true;
            progress.checkedEffect = true;
          }
        }
        beginLearningCandidate();
        await throttle(
          undefined,
          runs === 1 ? { "retry-after": "95" } : { "retry-after": "0", "retry-after-ms": "0" },
        );
        beginLearningCandidate();
        await observeLearningResponse(new Response(null, { status: 200 }));
        await throttle();
        return {
          status: "error",
          provider: "openai",
          error: "429 Too Many Requests",
          hadPotentialSideEffects: runs === 2,
        };
      },
    });
    try {
      await cron.start();
      const job = await cron.add(learning);
      let due = FIRST_RUN_AT;
      for (const gap of [95000, 30000, 30000, 60000]) {
        vi.setSystemTime(due);
        await cron.run(job.id, "due");
        due += gap;
        expect(await cron.readJob(job.id)).toMatchObject({
          enabled: true,
          state: { nextRunAtMs: due, consecutiveErrors: runs },
        });
      }
    } finally {
      cron.stop();
    }
  });
  it("breaks the empty throttle streak on an ordinary failed batch", async () => {
    const { storePath } = await makeStorePath();
    let runs = 0;
    const cron = restartService(storePath, {
      runIsolatedAgentJob: async () => {
        if (++runs === 2) {
          return { status: "error", error: "503 Service unavailable" };
        }
        await throttle();
        return { status: "error", provider: "openai", error: "429 Too Many Requests" };
      },
    });
    try {
      await cron.start();
      const job = await cron.add(learning);
      vi.setSystemTime(FIRST_RUN_AT);
      for (let i = 0; i < 4; i++) {
        await cron.run(job.id, "if-enabled");
        vi.setSystemTime(Date.now() + MINUTE);
      }
      expect(await cron.readJob(job.id)).toMatchObject({
        enabled: true,
        state: { consecutiveErrors: 4, learningEmptyThrottles: 2 },
      });
    } finally {
      cron.stop();
    }
  });
  it.each([
    "local cooldown",
    "due cooldown",
    "second cancellation",
    "503",
    "cancelled",
    "skipped",
    "late cancellation",
    "possible write",
    "cancel after write",
  ])("settles a provider wait after %s", async (kind) => {
    const { storePath } = await makeStorePath();
    let attempts = 0;
    const cron = restartService(storePath, {
      runIsolatedAgentJob: async () => {
        if (++attempts === 1) {
          await throttle(undefined, kind === "due cooldown" ? {} : { "retry-after": "600" });
          return { status: "error", provider: "openai", error: "429 Too Many Requests" };
        } else if (attempts === 2 && (kind === "503" || kind === "possible write")) {
          return {
            status: "error",
            error: "HTTP 503 Service Unavailable",
            hadPotentialSideEffects: kind === "possible write",
          };
        } else if (
          kind === "second cancellation" ||
          kind === "cancelled" ||
          kind === "late cancellation" ||
          kind === "cancel after write"
        ) {
          if (kind === "cancel after write") {
            Object.assign(learningProgress.getStore()!, { saved: true, checkedEffect: true });
          }
          return {
            status: "error",
            error: "cancelled",
            hadPotentialSideEffects:
              kind === "cancel after write" || (kind === "second cancellation" && attempts === 2),
            errorClassification: { kind: "aborted" },
          };
        } else if (kind === "skipped") {
          return { status: "skipped", executionStarted: false };
        }
        return {
          status: "error",
          provider: "openai",
          error: "429 Too Many Requests",
          localModelCooldown:
            kind === "local cooldown" || kind === "due cooldown" || kind === "503",
          rateLimitResetAt:
            FIRST_RUN_AT + (kind === "due cooldown" || kind === "503" ? 900000 : 60000),
        };
      },
    });
    try {
      await cron.start();
      const job = await cron.add({
        ...learning,
        schedule: { kind: "cron", expr: "0,5 12 * * *", tz: "UTC", staggerMs: 0 },
      });
      vi.setSystemTime(FIRST_RUN_AT);
      await cron.run(job.id, "due");
      if (kind === "due cooldown") {
        expect((await cron.readJob(job.id))?.state.nextRunAtMs).toBe(FIRST_RUN_AT + 30000);
        vi.setSystemTime(FIRST_RUN_AT + 30000);
        await cron.run(job.id, "due");
        expect(attempts).toBe(2);
        expect((await publicState(cron))?.learningProviderRetryAtMs).toBe(FIRST_RUN_AT + 900000);
        return;
      }
      const late = kind === "late cancellation";
      vi.setSystemTime(FIRST_RUN_AT + (late ? 590000 : kind === "503" ? 295000 : 10000));
      await cron.run(job.id, "if-enabled");
      if (kind === "second cancellation") {
        await cron.run(job.id, "if-enabled");
        expect(attempts).toBe(3);
      }
      if (kind === "503") {
        expect((await publicState(cron))?.learningProviderRetryAtMs).toBe(FIRST_RUN_AT + 600000);
        vi.setSystemTime(FIRST_RUN_AT + 600000);
        await cron.run(job.id, "due");
        expect(attempts).toBe(3);
        expect((await publicState(cron))?.learningProviderRetryAtMs).toBe(FIRST_RUN_AT + 900000);
        return;
      }
      if (kind === "cancel after write") {
        expect((await cron.readJob(job.id))?.state.learningEmptyThrottles).toBeUndefined();
      }
      const next =
        kind === "second cancellation" || kind === "possible write" || kind === "cancel after write"
          ? 24 * 60 * MINUTE
          : late
            ? 620000
            : 600000;
      expect(await cron.readJob(job.id)).toMatchObject({
        enabled: true,
        state: { nextRunAtMs: FIRST_RUN_AT + next },
      });
    } finally {
      cron.stop();
    }
  });
  it.each([
    "insufficient_quota",
    "unknown",
    "no-retry",
    "mixed",
    "late 503",
    "missing response",
    "unverified write",
    "authentication",
    "daily",
  ])("pauses on %s despite retry headers", async (kind) => {
    const { storePath } = await makeStorePath();
    const cron = restartService(storePath, {
      runIsolatedAgentJob: async () => {
        if (kind === "daily") {
          await observeLearningResponse(
            Response.json(
              {
                error: {
                  code: "rate_limit_exceeded",
                  type: "requests",
                  message: "Daily request limit reached",
                },
              },
              { status: 429 },
            ),
          );
          return { status: "error", provider: "openai", error: "429 Too Many Requests" };
        }
        if (kind === "authentication") {
          return {
            status: "error",
            error: "Authentication refused",
            errorClassification: { kind: "reason", reason: "auth_permanent" },
          };
        }
        beginLearningCandidate();
        if (kind === "mixed") {
          await observeLearningResponse(new Response(null, { status: 503 }));
        } else {
          await throttle(undefined, kind === "no-retry" ? { "x-should-retry": "false" } : {});
        }
        beginLearningCandidate();
        if (kind === "missing response") {
          beginLearningCandidate();
        }
        if (kind === "late 503" || kind === "missing response") {
          await observeLearningResponse(new Response(null, { status: 503 }));
          return { status: "error", error: "HTTP 503 Service Unavailable" };
        }
        await observeLearningResponse(new Response(null, { status: 200 }));
        await throttle(
          kind === "mixed" || kind === "no-retry" || kind === "unverified write" ? undefined : kind,
        );
        return {
          status: "error",
          provider: "openai",
          error: "429 Too Many Requests. See RPM limits. Retry-After: 95 seconds.",
          hadPotentialSideEffects: kind === "unverified write",
        };
      },
    });
    try {
      await cron.start();
      const job = await cron.add(learning);
      vi.setSystemTime(FIRST_RUN_AT);
      await cron.run(job.id, "due");
      expect((await cron.readJob(job.id))?.enabled).toBe(false);
    } finally {
      cron.stop();
    }
  });
  it("settles callback-only writes before webhook delivery and failure alerts", async () => {
    const { storePath } = await makeStorePath();
    const sendCronWebhook = vi.fn<NonNullable<CronServiceDeps["sendCronWebhook"]>>(async () => ({
      status: "delivered",
    }));
    const sendCronFailureAlert = vi.fn().mockResolvedValue(undefined);
    const cron = restartService(storePath, {
      sendCronWebhook,
      sendCronFailureAlert,
      runIsolatedAgentJob: async ({ onPotentialSideEffects }) => {
        onPotentialSideEffects?.();
        return { status: "ok", summary: "Scribe status: failed — incomplete" };
      },
    });
    try {
      await cron.start();
      const url = "https://example.com/test";
      const job = await cron.add({
        ...learning,
        delivery: { mode: "webhook", to: url },
        failureAlert: { mode: "webhook", to: url, after: 1 },
      });
      vi.setSystemTime(FIRST_RUN_AT);
      await cron.run(job.id, "due");
      const saved = await cron.readJob(job.id);
      expect(saved?.state).toMatchObject({
        lastRunStatus: "error",
        nextRunAtMs: FIRST_RUN_AT + 24 * 60 * MINUTE,
      });
      expect(sendCronWebhook.mock.calls[0]?.[0].event).toMatchObject({
        status: "error",
        error: saved?.state.lastError,
      });
      expect(sendCronFailureAlert).not.toHaveBeenCalled();
    } finally {
      cron.stop();
    }
  });
  it("does not continue on an unverified model status", async () => {
    const { storePath } = await makeStorePath();
    const cron = restartService(storePath, {
      runIsolatedAgentJob: async () => ({
        status: "ok",
        summary: "Scribe status: on — 8 learned, 0 skipped, 0 incomplete, 12 remaining",
      }),
    });
    try {
      await cron.start();
      const job = await cron.add(learning);
      vi.setSystemTime(FIRST_RUN_AT);
      await cron.run(job.id, "due");
      expect((await cron.readJob(job.id))?.state.nextRunAtMs).toBe(FIRST_RUN_AT + 24 * 60 * MINUTE);
    } finally {
      cron.stop();
    }
  });
  it("leaves shared and retargeted sessions on their fixed schedule", () => {
    expect(keepsLearning({ ...learning, sessionTarget: "current" })).toBe(true);
    expect(keepsLearning({ ...learning, sessionTarget: "main" })).toBe(false);
    expect(keepsLearning({ ...learning, sessionTarget: "session:agent:main:review" })).toBe(false);
  });
  const productiveRun = () =>
    vi.fn<CronServiceDeps["runIsolatedAgentJob"]>().mockImplementationOnce(async () => {
      const summary = "Scribe status: on — 8 learned, 0 skipped, 0 incomplete, 12 remaining";
      Object.assign(learningProgress.getStore()!, {
        report: summary,
        advanced: true,
        remaining: 12,
        incomplete: 0,
      });
      return { status: "ok", summary };
    });
  it("keeps a caught-up job's after-hours activity pending until opening", async () => {
    const { storePath } = await makeStorePath();
    const run = productiveRun();
    const cron = restartService(storePath, { runIsolatedAgentJob: run });
    try {
      await cron.start();
      const job = await cron.add({
        ...learning,
        schedule: { kind: "cron", expr: "0 4 * * *", tz: "UTC", staggerMs: 0 },
        activeHours: { start: "09:00", end: "17:00", timezone: "UTC" },
      });
      vi.setSystemTime(FIRST_RUN_AT + 6 * 60 * MINUTE);
      await cron.run(job.id, "if-enabled");
      vi.setSystemTime(FIRST_RUN_AT + 16 * 60 * MINUTE);
      await cron.run(job.id, "due");
      expect(run).not.toHaveBeenCalled();
      const opening = FIRST_RUN_AT + 21 * 60 * MINUTE;
      expect((await cron.readJob(job.id))?.state.nextRunAtMs).toBe(opening);
      vi.setSystemTime(opening);
      await cron.run(job.id, "due");
      expect(run).toHaveBeenCalledOnce();
    } finally {
      cron.stop();
    }
  });
  it("resumes unfinished learning at the next opening without running outside active hours", async () => {
    const { storePath } = await makeStorePath();
    const run = productiveRun().mockResolvedValue({ status: "ok" });
    const cron = restartService(storePath, { runIsolatedAgentJob: run });
    try {
      await cron.start();
      const job = await cron.add({
        ...learning,
        activeHours: { start: "09:00", end: "12:01", timezone: "UTC" },
      });
      vi.setSystemTime(FIRST_RUN_AT + 59000);
      await cron.run(job.id, "due");
      vi.setSystemTime(FIRST_RUN_AT + 61000);
      await cron.run(job.id, "due");
      expect(run).toHaveBeenCalledTimes(1);
      const opening = FIRST_RUN_AT + 21 * 60 * MINUTE;
      expect((await cron.readJob(job.id))?.state.nextRunAtMs).toBe(opening);
      vi.setSystemTime(opening);
      await cron.run(job.id, "due");
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      cron.stop();
    }
  });
  it("does not retry an operator-stopped continuation", async () => {
    const { storePath } = await makeStorePath();
    const run = productiveRun().mockResolvedValue({
      status: "error",
      error: "stopped",
      errorClassification: { kind: "aborted" },
    });
    const cron = restartService(storePath, { runIsolatedAgentJob: run });
    try {
      await cron.start();
      const job = await cron.add(learning);
      vi.setSystemTime(FIRST_RUN_AT);
      await cron.run(job.id, "due");
      vi.setSystemTime(FIRST_RUN_AT + 2000);
      await cron.run(job.id, "due");
      expect(run).toHaveBeenCalledTimes(2);
      expect((await cron.readJob(job.id))?.state.nextRunAtMs).toBe(FIRST_RUN_AT + 24 * 60 * MINUTE);
    } finally {
      cron.stop();
    }
  });
  it.each([
    { sessionTarget: "session:agent:main:review" as const },
    { sessionKey: "agent:main:new" },
    { agentId: "other" },
  ])("retires a pending continuation on a location-only edit: %j", async (patch) => {
    const { storePath } = await makeStorePath();
    const run = productiveRun();
    const runSessionEvent = vi
      .fn<NonNullable<CronServiceDeps["runSessionEvent"]>>()
      .mockResolvedValue({ status: "ok" });
    const cron = restartService(storePath, {
      runIsolatedAgentJob: run,
      runSessionEvent,
      defaultAgentId: "main",
    });
    try {
      await cron.start();
      const job = await cron.add(
        "sessionKey" in patch
          ? { ...learning, sessionTarget: "current", sessionKey: "agent:main:old" }
          : learning,
      );
      vi.setSystemTime(FIRST_RUN_AT);
      await cron.run(job.id, "due");
      expect((await cron.readJob(job.id))?.state.nextRunAtMs).toBe(FIRST_RUN_AT + 2000);
      await cron.update(job.id, patch);
      const edited = await cron.readJob(job.id);
      vi.setSystemTime(FIRST_RUN_AT + 2000);
      await cron.run(job.id, "due");
      expect(run).toHaveBeenCalledTimes(1);
      expect(runSessionEvent).not.toHaveBeenCalled();
      expect(edited?.state.nextRunAtMs).toBe(FIRST_RUN_AT + 24 * 60 * MINUTE);
    } finally {
      cron.stop();
    }
  });
  it("retires an adaptive retry when only the saved prompt changes", async () => {
    const { storePath } = await makeStorePath();
    const cron = restartService(storePath, {
      runIsolatedAgentJob: async () => ({
        status: "error",
        error: "HTTP 503",
      }),
    });
    try {
      await cron.start();
      const job = await cron.add(learning);
      vi.setSystemTime(FIRST_RUN_AT);
      await cron.run(job.id, "due");
      expect((await cron.readJob(job.id))?.state.nextRunAtMs).toBe(FIRST_RUN_AT + 30000);
      await cron.update(job.id, {
        payload: { kind: "agentTurn", message: "Read the last 30 days" },
      });
      expect((await cron.readJob(job.id))?.state.nextRunAtMs).toBe(FIRST_RUN_AT + 24 * 60 * MINUTE);
    } finally {
      cron.stop();
    }
  });
  it("makes an idle-only chat wake due after the busy deferral", async () => {
    const { storePath } = await makeStorePath();
    let idle = false;
    const run = vi.fn(async () => ({
      status: "ok" as const,
      summary: "Scribe status: on — 1 learned, 0 skipped, 0 incomplete, 0 remaining",
    }));
    const cron = restartService(storePath, {
      isExecutionIdle: () => idle,
      runIsolatedAgentJob: run,
    });
    try {
      await cron.start();
      const job = await cron.add({
        ...learning,
        idleOnly: true,
        schedule: { kind: "cron", expr: "0 4 * * *", tz: "UTC" },
      });
      await cron.run(job.id, "if-enabled");
      expect(run).not.toHaveBeenCalled();
      idle = true;
      vi.setSystemTime(Date.now() + 35000);
      await cron.run(job.id, "due");
      expect(run).toHaveBeenCalledOnce();
    } finally {
      cron.stop();
    }
  });
  it("clears an earlier retry when a forced run catches up", async () => {
    const { storePath } = await makeStorePath();
    const run = vi
      .fn<CronServiceDeps["runIsolatedAgentJob"]>()
      .mockResolvedValueOnce({ status: "error", error: "HTTP 503" })
      .mockImplementation(async () => {
        const summary = "Scribe status: on — 1 learned, 0 skipped, 0 incomplete, 0 remaining";
        Object.assign(learningProgress.getStore()!, {
          report: summary,
          advanced: true,
          remaining: 0,
          incomplete: 0,
        });
        return { status: "ok", summary };
      });
    const cron = restartService(storePath, { runIsolatedAgentJob: run });
    try {
      await cron.start();
      const job = await cron.add(learning);
      vi.setSystemTime(FIRST_RUN_AT);
      await cron.run(job.id, "due");
      await cron.run(job.id, "force");
      expect((await cron.readJob(job.id))?.state.nextRunAtMs).toBe(FIRST_RUN_AT + 24 * 60 * MINUTE);
    } finally {
      cron.stop();
    }
  });
  it("does not replay a failure after possible writes", async () => {
    const { storePath } = await makeStorePath();
    const cron = restartService(storePath, {
      runIsolatedAgentJob: async () => ({
        status: "error",
        error: "HTTP 503",
        hadPotentialSideEffects: true,
      }),
    });
    try {
      await cron.start();
      const job = await cron.add(learning);
      vi.setSystemTime(FIRST_RUN_AT);
      await cron.run(job.id, "due");
      expect((await cron.readJob(job.id))?.state.nextRunAtMs).toBe(FIRST_RUN_AT + 24 * 60 * MINUTE);
    } finally {
      cron.stop();
    }
  });
  it.each([
    {
      status: "ok",
      summary: "Scribe status: needs attention — 0 learned, 1 skipped, 1 incomplete, 0 remaining",
    },
    { status: "error", error: "HTTP 503" },
  ] as const)("alerts on pause after unsuccessful $status batches", async (outcome) => {
    const { storePath } = await makeStorePath();
    const send = vi.fn().mockResolvedValue(undefined);
    const cron = restartService(storePath, {
      sendCronFailureAlert: send,
      runIsolatedAgentJob: async () => ({ ...outcome }),
    });
    try {
      await cron.start();
      const job = await cron.add({
        ...learning,
        failureAlert: { after: 3, channel: "telegram", to: "123", cooldownMs: 0 },
      });
      for (let i = 0; i < 3; i++) {
        vi.setSystemTime((await cron.readJob(job.id))!.state.nextRunAtMs!);
        await cron.run(job.id, "due");
      }
      expect((await cron.readJob(job.id))?.enabled).toBe(false);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      cron.stop();
    }
  });
  it("does not reuse a consumed paced deadline after reported writes", async () => {
    const { storePath } = await makeStorePath();
    const run = vi
      .fn<CronServiceDeps["runIsolatedAgentJob"]>()
      .mockResolvedValueOnce({ status: "ok", nextCheck: { delayMs: PACED_DELAY } })
      .mockResolvedValue({
        status: "error",
        error: "provider overloaded",
        hadPotentialSideEffects: true,
      });
    const { original, restarted } = pacedServices(storePath, run);
    try {
      await original.start();
      const job = await original.add(pacedReminder("paced write", "0 12 * * *"));
      vi.setSystemTime(FIRST_RUN_AT);
      await original.run(job.id, "due");
      expect((await original.readJob(job.id))?.state.pacedNextRunAtMs).toBe(
        FIRST_RUN_AT + PACED_DELAY,
      );
      vi.setSystemTime(FIRST_RUN_AT + PACED_DELAY);
      await original.run(job.id, "due");
      expect((await original.readJob(job.id))?.state.nextRunAtMs).toBe(
        FIRST_RUN_AT + 24 * 60 * MINUTE,
      );
      vi.setSystemTime(FIRST_RUN_AT + PACED_DELAY + MINUTE);
      expect(await original.run(job.id, "due")).toMatchObject({ ok: true, ran: false });
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      original.stop();
      restarted.stop();
    }
  });

  it.each([
    "Session target preparation outlived its attempt: This agent run is no longer active. Start a new turn to retry.",
    "temporary timeout",
  ])("retries a failed paced check across restart: %s", async (error) => {
    const { storePath } = await makeStorePath();
    const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>();
    runIsolatedAgentJob
      .mockResolvedValueOnce({ status: "ok", nextCheck: { delayMs: PACED_DELAY } })
      .mockResolvedValueOnce({ status: "error", error })
      .mockResolvedValueOnce({ status: "error", error })
      .mockResolvedValue({ status: "ok" });
    const { original, restarted } = pacedServices(storePath, runIsolatedAgentJob);
    try {
      await original.start();
      const job = await original.add(pacedReminder("paced daily check", "0 12 * * *"));
      vi.setSystemTime(FIRST_RUN_AT);
      await original.run(job.id, "due");
      vi.setSystemTime(FIRST_RUN_AT + PACED_DELAY);
      await original.run(job.id, "due");
      const firstRetryAtMs = FIRST_RUN_AT + PACED_DELAY + 30_000;
      expect((await original.readJob(job.id))?.state).toMatchObject({
        lastRunStatus: "error",
        nextRunAtMs: firstRetryAtMs,
        pacedNextRunAtMs: firstRetryAtMs,
      });
      original.stop();
      vi.setSystemTime(firstRetryAtMs - 1_000);
      await restarted.start();
      expect((await restarted.readJob(job.id))?.state.nextRunAtMs).toBe(firstRetryAtMs);
      vi.setSystemTime(firstRetryAtMs);
      await restarted.run(job.id, "due");
      const secondRetryAtMs = firstRetryAtMs + 60_000;
      expect((await restarted.readJob(job.id))?.state).toMatchObject({
        nextRunAtMs: secondRetryAtMs,
        pacedNextRunAtMs: secondRetryAtMs,
      });
      vi.setSystemTime(secondRetryAtMs);
      await restarted.run(job.id, "due");
      const completed = await restarted.readJob(job.id);
      expect(completed?.state.nextRunAtMs).toBe(FIRST_RUN_AT + 24 * 60 * MINUTE);
      expect(completed?.state.pacedNextRunAtMs).toBeUndefined();
      expect(runIsolatedAgentJob).toHaveBeenCalledTimes(4);
    } finally {
      original.stop();
      restarted.stop();
    }
  });

  it.each<RestartCase>([
    {
      label: "a paced cron deadline during a failed force run's backoff",
      paced: true,
      restartAfterMs: 10 * MINUTE + 1_000,
      expectedNextAfterMs: PACED_DELAY,
    },
    {
      label: "backoff after a failed scheduled cron run",
      paced: false,
      restartAfterMs: 10_000,
      expectedNextAfterMs: 30_000,
    },
  ])("preserves $label", async (scenario) => {
    const store = await makeStorePath();
    const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>();
    runIsolatedAgentJob.mockResolvedValue({ status: "ok" });
    runIsolatedAgentJob.mockResolvedValueOnce(
      scenario.paced
        ? { status: "ok", nextCheck: { delayMs: PACED_DELAY } }
        : { status: "error", error: "temporary timeout" },
    );
    const { original, restarted } = pacedServices(store.storePath, runIsolatedAgentJob);

    try {
      await original.start();
      const job = await original.add(pacedReminder("paced reminder", "* * * * *", scenario.paced));
      expect(job.state.nextRunAtMs).toBe(FIRST_RUN_AT);
      vi.setSystemTime(FIRST_RUN_AT);
      await expect(original.run(job.id, "due")).resolves.toMatchObject({ ok: true, ran: true });
      if (scenario.paced) {
        vi.setSystemTime(FIRST_RUN_AT + 10 * MINUTE - 1_000);
        runIsolatedAgentJob.mockResolvedValueOnce({
          status: "error",
          error: "temporary timeout",
        });
        await expect(original.run(job.id, "force")).resolves.toMatchObject({ ok: true, ran: true });
      }
      original.stop();

      const before = (await loadCronStore(store.storePath)).jobs[0];
      const initialNextAfterMs = scenario.paced ? PACED_DELAY : 30_000;
      expect(before?.state.nextRunAtMs).toBe(FIRST_RUN_AT + initialNextAfterMs);
      expect(before?.state.pacedNextRunAtMs).toBe(
        scenario.paced ? FIRST_RUN_AT + PACED_DELAY : undefined,
      );
      const completedRuns = scenario.paced ? 2 : 1;
      expect(runIsolatedAgentJob).toHaveBeenCalledTimes(completedRuns);

      vi.setSystemTime(FIRST_RUN_AT + scenario.restartAfterMs);
      await restarted.start();
      expect(runIsolatedAgentJob).toHaveBeenCalledTimes(completedRuns);
      const after = (await loadCronStore(store.storePath)).jobs[0];
      const expectedNextRunAtMs = FIRST_RUN_AT + scenario.expectedNextAfterMs;
      expect(after?.state.nextRunAtMs).toBe(expectedNextRunAtMs);
      expect(after?.state.lastRunAtMs).toBe(before?.state.lastRunAtMs);
      expect(after?.state.pacedNextRunAtMs).toBe(
        scenario.paced && scenario.restartAfterMs < PACED_DELAY
          ? FIRST_RUN_AT + PACED_DELAY
          : undefined,
      );

      vi.setSystemTime(expectedNextRunAtMs);
      await expect(restarted.run(job.id, "due")).resolves.toMatchObject({ ok: true, ran: true });
      expect(runIsolatedAgentJob).toHaveBeenCalledTimes(completedRuns + 1);
    } finally {
      original.stop();
      restarted.stop();
      await store.cleanup();
    }
  });
});

function dailyJob(
  id: string,
  state: CronJob["state"],
  schedule: CronJob["schedule"] = { kind: "cron", expr: "0 12 * * *", tz: "UTC" },
): CronJob {
  return cronTestJob({
    id,
    createdAtMs: Date.parse("2026-07-01T12:00:00.000Z"),
    updatedAtMs: Date.parse("2026-07-29T08:00:00.000Z"),
    schedule,
    payload: { kind: "command", argv: ["echo", "FIRED"] },
    state,
  });
}
describe("CronService restart catch-up after a schedule change", () => {
  beforeEach(() => vi.setSystemTime(new Date("2026-07-28T07:18:00.000Z")));
  it("does not replay a cron slot that predates the new schedule", async () => {
    const store = await makeStorePath();
    const runCommandJob = vi.fn(async () => ({ status: "ok" as const, summary: "done" }));
    const jobId = "restart-pre-activation-slot";
    const lastRunUnderOldSchedule = Date.parse("2026-07-27T16:00:00.000Z");
    const createService = () => restartService(store.storePath, { runCommandJob, nowMs: Date.now });

    vi.setSystemTime(new Date("2026-07-28T07:18:00.000Z"));
    await writeCronStoreSnapshot({
      storePath: store.storePath,
      jobs: [
        {
          ...dailyJob(
            jobId,
            {
              nextRunAtMs: Date.parse("2026-07-28T16:00:00.000Z"),
              lastRunAtMs: lastRunUnderOldSchedule,
              lastStatus: "ok",
            },
            { kind: "cron", expr: "0 19 * * *", tz: "Europe/Istanbul" },
          ),
          updatedAtMs: lastRunUnderOldSchedule,
        },
      ],
    });

    const editor = createService();
    try {
      await editor.start();
      await editor.update(jobId, {
        schedule: { kind: "cron", expr: "0 21 * * *", tz: "Europe/Istanbul" },
      });
      const activatedAtMs = Date.parse("2026-07-28T07:18:00.000Z");
      expect(editor.getJob(jobId)?.state.scheduleActivatedAtMs).toBe(activatedAtMs);

      vi.setSystemTime(new Date("2026-07-28T08:18:00.000Z"));
      await editor.update(jobId, { name: "renamed daily briefing" });
      await editor.update(jobId, {
        schedule: { kind: "cron", expr: "0 21 * * *", tz: "Europe/Istanbul" },
      });
      const idempotentlyUpdated = editor.getJob(jobId);
      expect(idempotentlyUpdated?.state.scheduleActivatedAtMs).toBe(activatedAtMs);
      expect(idempotentlyUpdated?.updatedAtMs).toBe(Date.parse("2026-07-28T08:18:00.000Z"));
    } finally {
      editor.stop();
    }
    expect(runCommandJob).not.toHaveBeenCalled();

    vi.setSystemTime(new Date("2026-07-28T10:18:00.000Z"));
    const restarted = createService();
    try {
      await restarted.start();

      expect(runCommandJob).not.toHaveBeenCalled();
      const job = (await restarted.list({ includeDisabled: true })).find(
        (entry) => entry.id === jobId,
      );
      expect(job?.state.lastRunAtMs).toBe(lastRunUnderOldSchedule);
      expect(job?.state.nextRunAtMs).toBe(Date.parse("2026-07-28T18:00:00.000Z"));
    } finally {
      restarted.stop();
      await store.cleanup();
    }
  });

  it("replays one genuine missed slot after schedule activation", async () => {
    const store = await makeStorePath();
    const runCommandJob = vi.fn(async () => ({ status: "ok" as const, summary: "done" }));
    const now = Date.parse("2026-07-30T13:18:00.000Z");
    const id = "restart-missed-slot";
    await writeCronStoreSnapshot({
      storePath: store.storePath,
      jobs: [
        dailyJob(id, {
          nextRunAtMs: Date.parse("2026-07-31T12:00:00.000Z"),
          lastRunAtMs: Date.parse("2026-07-28T12:00:00.000Z"),
          lastStatus: "ok",
          scheduleActivatedAtMs: Date.parse("2026-07-29T08:00:00.000Z"),
        }),
      ],
    });
    const service = restartService(store.storePath, { runCommandJob, nowMs: () => now });
    try {
      await service.start();
      expect(runCommandJob).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(service.getJob(id)?.state.lastRunAtMs).toBe(now));
    } finally {
      service.stop();
      await store.cleanup();
    }
  });
});
