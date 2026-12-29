import { beforeEach, describe, expect, it, vi } from "vitest";
import { FailoverError } from "../agents/failover/error.js";
import { keepsLearning, learningProgress } from "../agents/knowledge-scribe-scope.js";
import { classifyLearningThroughput } from "./isolated-agent/learning-throughput.js";
import {
  cronTestDeps,
  cronTestInput,
  cronTestJob,
} from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite, writeCronStoreSnapshot } from "./service.test-harness.js";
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
  const tpm =
    "Rate limit reached for synthetic on tokens per min (TPM): Limit 40000000, Used 40000000, Requested 36153. Please try again in 118ms.";
  function throttle(rawError = tpm, reason: "billing" | "rate_limit" = "rate_limit") {
    const failover = new FailoverError("Provider refused the request", { reason, rawError });
    return {
      status: "error" as const,
      error: failover.message,
      errorClassification: classifyLearningThroughput(
        learning,
        { kind: "reason", reason },
        { failover },
      ),
      executionStarted: true,
      hadPotentialSideEffects: false,
    };
  }
  it("backs off learning across throughput refusals and restart, then resumes verified progress", async () => {
    const { storePath } = await makeStorePath();
    const run = vi
      .fn<CronServiceDeps["runIsolatedAgentJob"]>()
      .mockImplementationOnce(async () => ({
        ...throttle(tpm.replace("118ms", "600s")),
        rateLimitResetAt: FIRST_RUN_AT + MINUTE,
      }))
      .mockImplementationOnce(async () => {
        Object.assign(learningProgress.getStore()!, { checkedEffect: true });
        return { ...throttle(), hadPotentialSideEffects: true };
      })
      .mockImplementationOnce(async () => throttle(tpm.split(" Please")[0]))
      .mockImplementationOnce(async () => throttle())
      .mockImplementationOnce(productiveRun());
    const { original, restarted } = pacedServices(storePath, run);
    try {
      await original.start();
      const job = await original.add(learning);
      vi.setSystemTime(FIRST_RUN_AT);
      await original.run(job.id, "due");
      expect((await original.readJob(job.id))?.enabled).toBe(true);
      original.stop();
      vi.setSystemTime(FIRST_RUN_AT + MINUTE);
      await restarted.start();
      await restarted.run(job.id, "due");
      expect(run).toHaveBeenCalledOnce();
      for (const minutes of [10, 11, 16, 31]) {
        const due = FIRST_RUN_AT + minutes * MINUTE;
        expect((await restarted.readJob(job.id))?.state.nextRunAtMs).toBe(due);
        vi.setSystemTime(due);
        await restarted.run(job.id, "due");
      }
      expect(run).toHaveBeenCalledTimes(5);
      expect((await restarted.readJob(job.id))?.state).toMatchObject({
        lastRunStatus: "ok",
        consecutiveErrors: 0,
      });
    } finally {
      original.stop();
      restarted.stop();
    }
  });
  it.each([
    ["possible write", () => ({ ...throttle(), hadPotentialSideEffects: true })],
    [
      "uncertain after checkpoint",
      () => {
        Object.assign(learningProgress.getStore()!, {
          checkedEffect: true,
          unverifiedEffect: true,
        });
        return { ...throttle(), hadPotentialSideEffects: true };
      },
    ],
    [
      "auth after throttle",
      () => ({
        ...throttle(),
        errorClassification: {
          kind: "reason" as const,
          reason: "auth" as const,
          learningPause: "rate_limit" as const,
        },
      }),
    ],
    ["quota", () => throttle(`Quota exceeded. ${tpm}`)],
    ["billing", () => throttle("Billing disabled", "billing")],
    ["unknown 429", () => throttle("429 Too Many Requests. Please try again in 60s.")],
    ["oversized request", () => throttle(tpm.replace("36153", "40000001"))],
  ] as const)("pauses learning on %s without safe replay", async (kind, failure) => {
    const { storePath } = await makeStorePath();
    const cron = restartService(storePath, { runIsolatedAgentJob: async () => failure() });
    try {
      await cron.start();
      const job = await cron.add(learning);
      vi.setSystemTime(FIRST_RUN_AT);
      await cron.run(job.id, "due");
      const saved = await cron.readJob(job.id);
      expect(saved?.enabled).toBe(false);
      expect(saved?.state.nextRunAtMs).toBeUndefined();
      if (kind === "billing") {
        expect(saved?.state.lastError).toContain("check billing");
      } else if (kind === "auth after throttle") {
        expect(saved?.state.lastErrorReason).toBe("auth");
        expect(saved?.state.lastError).toContain("sign in");
      }
    } finally {
      cron.stop();
    }
  });
  it.each(["skip", "busy", "preflight", "abort", "throttle", "503", "checkpoint then 503"])(
    "preserves the learning retry across a manual %s before a regular slot",
    async (action) => {
      const { storePath } = await makeStorePath();
      const opening = FIRST_RUN_AT + 21 * 60 * MINUTE;
      const deadline = opening + 5 * MINUTE;
      const run = vi
        .fn<CronServiceDeps["runIsolatedAgentJob"]>()
        .mockResolvedValueOnce({ ...throttle(), rateLimitResetAt: deadline })
        .mockImplementation(async () => {
          if (action === "abort") {
            return {
              status: "error",
              error: "Cancelled",
              errorClassification: { kind: "aborted" },
              hadPotentialSideEffects: false,
            };
          }
          if (action === "preflight") {
            return { status: "skipped", executionStarted: false };
          }
          if (action === "throttle") {
            return throttle();
          }
          const saved = action === "checkpoint then 503";
          if (saved) {
            Object.assign(learningProgress.getStore()!, { checkedEffect: true });
          }
          return { status: "error", error: "HTTP 503", hadPotentialSideEffects: saved };
        });
      let idle = true;
      const cron = restartService(storePath, {
        runIsolatedAgentJob: run,
        isExecutionIdle: () => idle,
      });
      try {
        await cron.start();
        const job = await cron.add({
          ...learning,
          idleOnly: action === "busy",
          activeHours: {
            start: action === "skip" ? "09:00" : "08:00",
            end: "17:00",
            timezone: "UTC",
          },
        });
        vi.setSystemTime(FIRST_RUN_AT);
        await cron.run(job.id, "due");
        const check = { kind: "cron" as const, expr: "0 9 * * *", tz: "UTC", staggerMs: 0 };
        await cron.update(job.id, { schedule: check });
        expect((await cron.readJob(job.id))?.state.nextRunAtMs).toBe(deadline);
        vi.setSystemTime(opening - MINUTE);
        idle = false;
        const deferred = action === "skip" || action === "busy";
        await cron.run(job.id, deferred ? "if-enabled" : "force");
        expect(run).toHaveBeenCalledTimes(deferred ? 1 : 2);
        const saved = await cron.readJob(job.id);
        expect(saved?.state.nextRunAtMs).toBe(deadline);
        expect(saved?.state.consecutiveErrors).toBe(
          deferred || action === "preflight" || action === "abort" ? 1 : 2,
        );
        await cron.update(job.id, { schedule: { ...check, expr: "2 9 * * *" } });
        expect((await cron.readJob(job.id))?.state.nextRunAtMs).toBe(deadline);
      } finally {
        cron.stop();
      }
    },
  );
  it.each([{ model: "other/replacement" }, { fallbacks: ["other/replacement"] }])(
    "retires the learning failure streak with the old route %j",
    async (route) => {
      const { storePath } = await makeStorePath();
      const sendCronFailureAlert = vi.fn().mockResolvedValue(undefined);
      const cron = restartService(storePath, {
        sendCronFailureAlert,
        runIsolatedAgentJob: async () => throttle(),
      });
      try {
        await cron.start();
        const job = await cron.add({
          ...learning,
          failureAlert: { mode: "webhook", to: "https://example.com/test", after: 1 },
        });
        vi.setSystemTime(FIRST_RUN_AT);
        await cron.run(job.id, "due");
        vi.setSystemTime(FIRST_RUN_AT + 30000);
        await cron.run(job.id, "due");
        expect((await cron.readJob(job.id))?.state.consecutiveErrors).toBe(2);
        expect(sendCronFailureAlert).not.toHaveBeenCalled();
        await cron.update(job.id, {
          schedule: { kind: "cron", expr: "1 12 * * *", tz: "UTC", staggerMs: 0 },
          payload: { kind: "agentTurn", ...route },
        });
        expect((await cron.readJob(job.id))?.state).toMatchObject({
          nextRunAtMs: FIRST_RUN_AT + MINUTE,
          consecutiveErrors: 0,
        });
      } finally {
        cron.stop();
      }
    },
  );
  it.each(["model", "model and schedule", "description and schedule"])(
    "settles the original provider against an edited %s",
    async (edit) => {
      const { storePath } = await makeStorePath();
      const deadline = FIRST_RUN_AT + 65 * MINUTE;
      const same = edit === "description and schedule";
      const cron = restartService(storePath, {
        runIsolatedAgentJob: async ({ job }) => {
          await cron.update(job.id, {
            ...(edit !== "model"
              ? { schedule: { kind: "cron" as const, expr: "0 13 * * *", tz: "UTC", staggerMs: 0 } }
              : {}),
            ...(same
              ? { description: "Revised summary" }
              : { payload: { kind: "agentTurn" as const, model: "test/replacement" } }),
          });
          if (same) {
            return { ...throttle(), rateLimitResetAt: deadline };
          }
          return edit === "model"
            ? throttle("Billing disabled", "billing")
            : { ...throttle(), hadPotentialSideEffects: true };
        },
      });
      try {
        await cron.start();
        const job = await cron.add(learning);
        vi.setSystemTime(FIRST_RUN_AT);
        await cron.run(job.id, "due");
        expect(await cron.readJob(job.id)).toMatchObject({
          enabled: true,
          state: {
            nextRunAtMs: same ? deadline : FIRST_RUN_AT + (edit === "model" ? 24 : 1) * 60 * MINUTE,
            consecutiveErrors: same ? 1 : 0,
          },
        });
      } finally {
        cron.stop();
      }
    },
  );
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
