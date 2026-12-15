import { randomUUID } from "node:crypto";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import { acceptCompactionSuccessor } from "../agents/embedded-agent-runner/compaction-successor.js";
import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-handoff.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import {
  advanceCronActiveJobGeneration,
  clearCronJobActive,
  markCronJobActive,
} from "../cron/active-jobs.js";
import { resolveCronJobConfigRevision } from "../cron/config-revision.js";
import { STARTUP_INTERRUPTED_ERROR } from "../cron/execution-error-constants.js";
import {
  cronTestDeps,
  cronTestInput,
  cronTestJob,
} from "../cron/service.fixture-builders.test-support.js";
import { CronService } from "../cron/service.js";
import { createCronServiceWithStateForTest } from "../cron/service.test-harness.js";
import { createCronServiceState } from "../cron/service/state.js";
import { executeJobCore } from "../cron/service/timer-execution.js";
import { onTimer } from "../cron/service/timer.test-support.js";
import { resolveDefaultCronStorePath } from "../cron/store/paths.js";
import { resetSystemEventsForTest } from "../infra/system-events.js";
import { readVisibleSessionTranscriptMessageEntries } from "../plugin-sdk/session-transcript-runtime.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import { createGatewayCronTargetResolver } from "./server-cron-targets.js";
import {
  installRequesterCronAuthorityTestHooks,
  SESSION,
  SESSION_ID,
} from "./server-methods/requester-cron-authority.test-support.js";

installRequesterCronAuthorityTestHooks();

const receiver = { agentId: "main", sessionTarget: `session:${SESSION}` } as const;
const gateway = () => createGatewayCronTargetResolver(process.env, { warn: vi.fn() });

function noticeStore(jobId: string) {
  return createCorePluginStateKeyedStore<{ custody?: unknown; [key: string]: unknown }>({
    ownerId: "core:cron-deferred-notices",
    namespace: sha256Hex(JSON.stringify([resolveDefaultCronStorePath(process.env), jobId])),
    retention: "retained",
    env: process.env,
  });
}

async function occurrenceNotices(
  job: ReturnType<typeof cronTestJob>,
  runAtMs: number,
  starts = true,
  adapter = gateway(),
) {
  const texts: string[] = [];
  const state = createCronServiceState(
    cronTestDeps({
      storePath: "unused",
      ...adapter,
      evaluateCronTrigger: async () => ({ kind: "evaluated", fire: true }),
      resolveSessionEventTarget: adapter.resolveCronTarget,
      runSessionEvent: async ({ sessionPreparation }) => {
        const notices = sessionPreparation!.notices;
        texts.push(...notices.events.map((event) => event.text));
        if (starts) {
          notices.start();
        }
        return { status: "ok" };
      },
    }),
  );
  const outcome = await executeJobCore(
    state,
    { ...job, state: { ...job.state, runningAtMs: runAtMs } },
    undefined,
    {
      migrationPending: false,
    },
  );
  expect(outcome.status).toBe("ok");
  job.state.lastRunAtMs = runAtMs;
  return texts;
}

it("delivers a deferred webhook to the unconditional turn after a condition check", async () => {
  const adapter = gateway();
  const now = Date.now();
  const cron = new CronService(
    cronTestDeps({
      storePath: resolveDefaultCronStorePath(process.env),
      ...adapter,
      resolveSessionEventTarget: adapter.resolveCronTarget,
      nowMs: () => now,
    }),
  );
  try {
    await cron.add(cronTestInput({ ...receiver, trigger: { script: "return { fire: false };" } }));
    const target = {
      agentId: "main",
      expectedTarget: await captureSessionEventTargetForHost("main", SESSION),
      commitGuard: () => {},
    };
    expect(
      await cron.deferHookWake({ ...target, hookAction: "agent", text: "Job finished" }),
    ).toMatchObject({ ok: true });
    const later = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }),
    );
    await cron.deferHookWake({ ...target, hookAction: "wake", text: "Bring the umbrella" });
    expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual([
      "Bring the umbrella",
    ]);
  } finally {
    cron.stop();
  }
});

it.each(["keep", "clear"])("delivers on schedule after %s pacing", async (edit) => {
  const adapter = gateway();
  const expectedTarget = await captureSessionEventTargetForHost("main", SESSION);
  const start = Date.parse("2030-01-02T09:00:00Z");
  const tomorrow = start + 86_400_000;
  const ready = "R".repeat(1200);
  const captured = Promise.withResolvers<typeof expectedTarget>();
  let pendingWake: ReturnType<CronService["wake"]> | undefined;
  const turns: string[][] = [];
  let now = start - 1;
  const cron = new CronService(
    cronTestDeps({
      storePath: resolveDefaultCronStorePath(process.env),
      ...adapter,
      resolveSessionEventTarget: adapter.resolveCronTarget,
      nowMs: () => now,
      runSessionEvent: async ({ sessionPreparation }) => {
        const notices = sessionPreparation!.notices;
        turns.push(notices.events.map((event) => event.text));
        notices.start();
        if (now === start) {
          if (edit === "keep") {
            captured.resolve(expectedTarget);
            expect(await pendingWake).toEqual({ ok: true });
            await send(ready);
            await send(ready);
            await expect(send("S".repeat(1200))).rejects.toThrow("prompt limit");
          }
          return { status: "ok", nextCheck: { delayMs: 300_000 } };
        }
        if (now === start + 120_000) {
          await send("Forced");
        }
        return { status: "ok" };
      },
    }),
  );
  const send = (text: string) =>
    cron.deferHookWake({
      agentId: "main",
      expectedTarget,
      commitGuard: () => {},
      hookAction: "wake",
      text,
    });
  try {
    const job = await cron.add(
      cronTestInput({
        ...receiver,
        pacing: { min: "1m", max: "1h" },
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC", staggerMs: 0 },
      }),
    );
    if (edit === "keep") {
      await adapter.deferSessionEvent(ready, job, expectedTarget, () => {}, tomorrow, {
        revision: resolveCronJobConfigRevision(job),
        assertCurrent() {},
        onOutcome() {},
      });
      resetSystemEventsForTest();
      pendingWake = cron.wake({
        mode: "next-heartbeat",
        text: "During capture",
        expectedTarget,
        captureWakeTarget: () => captured.promise,
      });
    }
    now = start;
    await cron.run(job.id, "due");
    if (edit === "clear") {
      now += 60_000;
      await send("Ready");
      now += 60_000;
      await cron.update(job.id, { pacing: null });
      now = start + 360_000;
      await cron.run(job.id, "force");
    } else {
      now += 120_000;
      await cron.run(job.id, "force");
      now += 180_000;
      await cron.run(job.id, "due");
    }
    now = tomorrow;
    await cron.run(job.id, "due");
    expect(turns).toEqual(
      edit === "clear"
        ? [[], [], ["Ready"]]
        : [[], [], ["During capture", ready, "Forced"], [ready]],
    );
  } finally {
    cron.stop();
  }
});

it("drains accepted notices in order when their combined text no longer fits one check", async () => {
  const adapter = gateway();
  const job = cronTestJob({ ...receiver, id: "converged" });
  const older = "a".repeat(1200);
  const newer = "b".repeat(1200);
  await adapter.deferSessionEvent(older, job, undefined, () => {}, 200);
  await adapter.deferSessionEvent(newer, job, undefined, () => {}, 100);
  await adapter.rescheduleDeferredSessionEvents(job.id, 100, 200);
  resetSystemEventsForTest();
  const trigger = { script: "return { fire: true };", once: true };
  for (const receiverJob of [
    { ...job, schedule: { kind: "at", at: new Date(200).toISOString() } },
    { ...job, trigger },
    { ...job, schedule: { kind: "cron", expr: "0 9 * * *" }, trigger },
  ] as const) {
    await expect(occurrenceNotices(receiverJob, 200)).rejects.toThrow("prompt limit");
    resetSystemEventsForTest();
  }
  expect(await occurrenceNotices(job, 200)).toEqual([older]);
  expect(await occurrenceNotices(job, 300)).toEqual([newer]);
  expect(await occurrenceNotices(job, 400)).toEqual([]);
});

it.each(["keep", "delete", "disable"])(
  "handles overdue overflow after a one-shot is corrected (%s)",
  async (mode) => {
    const adapter = gateway();
    const start = Date.parse("2030-01-02T09:00:00Z");
    const day = 86_400_000;
    const schedule = { kind: "cron" as const, expr: "0 9 * * *", tz: "UTC", staggerMs: 0 };
    let now = start - 1;
    const turns: string[][] = [];
    const cron = new CronService(
      cronTestDeps({
        storePath: resolveDefaultCronStorePath(process.env),
        ...adapter,
        nowMs: () => now,
        resolveSessionEventTarget: adapter.resolveCronTarget,
        runSessionEvent: async ({ sessionPreparation }) => {
          const { notices } = sessionPreparation!;
          turns.push(notices.events.map(({ text }) => text));
          notices.start();
          return { status: "ok" };
        },
      }),
    );
    try {
      const job = await cron.add(
        cronTestInput({ ...receiver, schedule, delivery: { mode: "none" } }),
      );
      const a = "a".repeat(1200);
      const b = "b".repeat(1200);
      await adapter.deferSessionEvent(a, job, undefined, () => {}, start + day);
      await adapter.deferSessionEvent(b, job, undefined, () => {}, start);
      await adapter.deferSessionEvent("future", job, undefined, () => {}, start + 2 * day);
      await cron.update(job.id, {
        schedule: { kind: "at", at: new Date(start + 900_000).toISOString() },
        deleteAfterRun: mode === "delete",
      });
      now = start + day + 60_000;
      await cron.run(job.id, "due");
      expect(turns).toEqual([[a]]);
      expect(cron.getJob(job.id)).toMatchObject({ enabled: false, state: { lastRunStatus: "ok" } });
      resetSystemEventsForTest();
      if (mode === "disable") {
        await cron.update(job.id, { enabled: false });
      } else if (mode === "delete") {
        await cron.update(job.id, { name: "Updated reminder" });
        await cron.update(job.id, { schedule });
      } else {
        now += 60_000;
        await cron.run(job.id, "force");
        expect(turns.pop()).toEqual([]);
      }
      await cron.update(job.id, { schedule, enabled: true });
      await cron.run(job.id, "force");
      now = start + 2 * day;
      await cron.run(job.id, "due");
      now += day;
      await cron.run(job.id, "due");
      expect(turns).toEqual([[a], [], mode === "disable" ? [] : [b], []]);
    } finally {
      cron.stop();
    }
  },
);

it("keeps overflow ahead of later notices still in the live queue", async () => {
  const adapter = gateway();
  const job = cronTestJob({ ...receiver, id: "overflow-order" });
  const a = "a".repeat(1200);
  const b = "b".repeat(1200);
  const c = "c".repeat(1200);
  await adapter.deferSessionEvent(a, job, undefined, () => {}, 100);
  await adapter.deferSessionEvent(b, job, undefined, () => {}, 200);
  await adapter.deferSessionEvent(c, job, undefined, () => {}, 300);
  expect(await occurrenceNotices(job, 250, true, adapter)).toEqual([a]);
  expect(await occurrenceNotices(job, 300, true, adapter)).toEqual([b]);
  expect(await occurrenceNotices(job, 400, true, adapter)).toEqual([c]);
});

it("recovers only the overflow when adoption cleanup was interrupted", async () => {
  const adapter = gateway();
  const job = cronTestJob({ ...receiver, id: "interrupted" });
  const older = "a".repeat(1200);
  const newer = "b".repeat(1200);
  await adapter.deferSessionEvent(older, job, undefined, () => {}, 100);
  await adapter.deferSessionEvent(newer, job, undefined, () => {}, 200);
  const operations = await import("../plugin-state/plugin-state-operation.js");
  const store = noticeStore(job.id);
  {
    using _ = vi.spyOn(operations, "deletePluginStateKeys").mockRejectedValue(new Error("busy"));
    expect(await occurrenceNotices(job, 250)).toEqual([older]);
    expect(await store.count()).toBe(2);
  }
  resetSystemEventsForTest();
  job.state.lastError = STARTUP_INTERRUPTED_ERROR;
  expect(await occurrenceNotices(job, 300)).toEqual([newer]);
  expect(await store.count()).toBe(0);
});

it("retains the notice until adoption, not preparation, and never replays it after restart", async () => {
  const job = cronTestJob({ ...receiver, id: "all-day-reminder" });
  const slot = Date.now() + 60_000;
  await gateway().deferSessionEvent("Bring the umbrella", job, undefined, () => {}, slot);
  const target = await captureSessionEventTargetForHost("main", SESSION, { env: process.env });
  const successorId = randomUUID();
  const successor = await acceptCompactionSuccessor({
    currentTarget: {
      agentId: "main",
      sessionKey: SESSION,
      sessionId: target.sessionId,
      storePath: target.storePath!,
    },
    expectedEntry: {
      sessionId: target.sessionId,
      lifecycleRevision: target.lifecycleRevision,
      activeWriterRunId: undefined,
    },
    assertActive: () => {},
    result: {
      ok: true,
      compacted: true,
      result: { tokensBefore: 1, sessionTarget: { sessionId: successorId } },
    },
  });
  expect(successor.entry.sessionId).toBe(successorId);
  for (const [offset, start, expected] of [
    [-1, false, []],
    [0, false, ["Bring the umbrella"]],
    [1, true, ["Bring the umbrella"]],
    [2, false, []],
  ] as const) {
    resetSystemEventsForTest();
    const runningAtMs = slot + offset;
    expect(await occurrenceNotices(job, runningAtMs, start)).toEqual(expected);
  }
});

it.each(["every", "cron", "at"] as const)(
  "warns only on the switch to a single %s run with a waiting webhook",
  async (kind) => {
    const adapter = gateway();
    const cron = new CronService(
      cronTestDeps({
        storePath: resolveDefaultCronStorePath(process.env),
        ...adapter,
        resolveSessionEventTarget: adapter.resolveCronTarget,
      }),
    );
    try {
      const schedule =
        kind === "cron"
          ? { kind: "cron" as const, expr: "0 9 * * *", tz: "UTC" }
          : { kind: "every" as const, everyMs: 120_000 };
      const job = await cron.add(cronTestInput({ ...receiver, schedule }));
      const once =
        kind === "at"
          ? { schedule: { kind: "at" as const, at: new Date(Date.now() + 60_000).toISOString() } }
          : { trigger: { script: "return { fire: true };", once: true } };
      expect(
        await cron.deferHookWake({
          agentId: "main",
          hookAction: "wake",
          text: "Bring the umbrella",
          expectedTarget: await captureSessionEventTargetForHost("main", SESSION),
          commitGuard() {},
        }),
      ).toMatchObject({ eventOutcome: "queued" });
      expect(await cron.update(job.id, { name: "Weather" })).not.toHaveProperty("warning");
      resetSystemEventsForTest();
      const edited = await cron.update(job.id, once);
      expect(edited).toHaveProperty("warning", expect.stringContaining("waiting webhook notices"));
      if (kind === "every") {
        expect(edited.state.nextRunAtMs).toBeLessThan(job.state.nextRunAtMs!);
        expect(await occurrenceNotices(edited, edited.state.nextRunAtMs!, false, adapter)).toEqual(
          [],
        );
      }
      expect(cron.getJob(job.id)).not.toHaveProperty("warning");
      expect(await cron.update(job.id, { name: "Forecast" })).not.toHaveProperty("warning");
      const empty = await cron.add(cronTestInput({ ...receiver, schedule }));
      expect(await cron.update(empty.id, once)).not.toHaveProperty("warning");
    } finally {
      cron.stop();
    }
  },
);

const scheduleEdits = [
  ["at", "at"],
  ["cron", "cron"],
  ["every", "every"],
  ["every", "at"],
] as const;
it.each(scheduleEdits)("keeps notices when editing %s to %s", async (from, to) => {
  const adapter = gateway();
  const earlier = Date.parse("2030-01-02T11:00:00Z");
  const later = earlier + 3_600_000;
  const now = earlier - 60_000;
  const cron = new CronService(
    cronTestDeps({
      storePath: resolveDefaultCronStorePath(process.env),
      cronEnabled: false,
      defaultAgentId: "main",
      ...adapter,
      nowMs: () => now,
    }),
  );
  const schedule = (kind: typeof from, ms: number) => {
    if (kind === "every") {
      return { kind: "every" as const, everyMs: ms - now };
    }
    return kind === "at"
      ? { kind: "at" as const, at: new Date(ms).toISOString() }
      : {
          kind: "cron" as const,
          expr: `0 ${new Date(ms).getUTCHours()} * * *`,
          tz: "UTC",
          staggerMs: 0,
        };
  };
  const job = await cron.add(cronTestInput({ ...receiver, schedule: schedule(from, later) }));
  await adapter.deferSessionEvent("Bring the umbrella", job, undefined, () => {}, later);
  const edited = await cron.update(job.id, { schedule: schedule(to, earlier) });
  expect(await occurrenceNotices(edited, earlier - 1, false, adapter)).toEqual([]);
  expect(await occurrenceNotices(edited, earlier, false, adapter)).toEqual(["Bring the umbrella"]);
  resetSystemEventsForTest();
  expect(await occurrenceNotices(edited, earlier)).toEqual(["Bring the umbrella"]);
});

function openNoticeService(
  nowMs: () => number,
  onTurn: (notices: string[]) => Promise<void> | void,
) {
  const adapter = gateway();
  return createCronServiceWithStateForTest(
    cronTestDeps({
      storePath: resolveDefaultCronStorePath(process.env),
      ...adapter,
      resolveSessionEventTarget: adapter.resolveCronTarget,
      nowMs,
      runSessionEvent: async ({ sessionPreparation }) => {
        const { notices } = sessionPreparation!;
        notices.start();
        await onTurn(notices.events.map((event) => event.text));
        return { status: "ok", executionStarted: true };
      },
    }),
  );
}

async function sendWebhook(cron: CronService, text = "Parcel arrived") {
  return cron.deferHookWake({
    agentId: "main",
    hookAction: "wake",
    expectedTarget: await captureSessionEventTargetForHost("main", SESSION),
    commitGuard: () => {},
    text,
  });
}

it("keeps skipped and upcoming webhook batches separate when editing to a one-shot", async () => {
  const morning = Date.parse("2030-01-02T08:00:00Z");
  const evening = morning + 12 * 3_600_000;
  const schedule = { kind: "cron", expr: "0 8,20 * * *", tz: "UTC", staggerMs: 0 } as const;
  const first = "a".repeat(1200);
  const second = "b".repeat(1200);
  const turns: string[][] = [];
  let now = morning - 60_000;
  const { cron, state } = openNoticeService(
    () => now,
    (notices) => {
      turns.push(notices);
    },
  );
  try {
    await cron.start();
    const { id } = await cron.add(
      cronTestInput({
        ...receiver,
        schedule,
        activeHours: { start: "19:00", end: "21:00", timezone: "UTC" },
      }),
    );
    expect(await sendWebhook(cron, first)).toMatchObject({ eventOutcome: "queued" });
    now = morning;
    await onTimer(state);
    now += 60_000;
    expect(await sendWebhook(cron, second)).toMatchObject({ eventOutcome: "queued" });
    await cron.update(id, {
      schedule: { kind: "at", at: new Date(evening).toISOString() },
      deleteAfterRun: true,
    });
    now = evening;
    await onTimer(state);
    expect(turns).toEqual([[first]]);
    expect((await cron.readJob(id))?.enabled).toBe(false);
    now += 60_000;
    await cron.update(id, { schedule, enabled: true });
    now = morning + 86_400_000;
    await onTimer(state);
    now = evening + 86_400_000;
    await onTimer(state);
    expect(turns).toEqual([[first], [second]]);
  } finally {
    cron.stop();
    await cron.waitForIdle();
  }
});

it("delivers the waiting webhook when a weekly slot becomes a one-shot at the same time", async () => {
  const start = Date.parse("2030-01-07T09:00:00Z");
  const due = start + 3_600_000;
  const activeHours = { start: "14:15", end: "14:45", timezone: "Asia/Kolkata" };
  const turns: string[][] = [];
  let now = start - 1;
  const { cron, state } = openNoticeService(
    () => now,
    (notices) => {
      turns.push(notices);
    },
  );
  try {
    await cron.start();
    const { id } = await cron.add(
      cronTestInput({
        ...receiver,
        schedule: { kind: "cron", expr: "0 8,9,10 * * 1", tz: "UTC", staggerMs: 0 },
        activeHours,
      }),
    );
    now = start;
    await onTimer(state);
    now += 60_000;
    expect(await sendWebhook(cron)).toMatchObject({ eventOutcome: "queued" });
    expect((await cron.readJob(id))?.state.nextRunAtMs).toBe(due);
    await cron.update(id, {
      schedule: { kind: "at", at: new Date(due).toISOString() },
      activeHours: { ...activeHours, end: "16:00" },
    });
    now = due;
    await onTimer(state);
    expect(turns).toEqual([[], ["Parcel arrived"]]);
    expect(await noticeStore(id).count()).toBe(0);
  } finally {
    cron.stop();
    await cron.waitForIdle();
  }
});

it.each([
  ["restart", "09:00", "10:00"],
  ["delayed start", "09:05", "10:05"],
  ["duplicate", "09:00", "11:00"],
] as const)(
  "delivers a deferred webhook once after a %s (start %s, pickup %s)",
  async (scenario, start, pickup) => {
    const at = (time: string) => Date.parse(`2030-01-02T${time}Z`);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pickups: string[] = [];
    let now = at("08:00:01");
    const openService = () =>
      openNoticeService(
        () => now,
        async (notices) => {
          for (const text of notices) {
            pickups.push(`${new Date(now).toISOString()} ${text}`);
          }
          if (now === at(start)) {
            entered.resolve();
            await release.promise;
          }
        },
      );
    const first = openService();
    let owner = first;
    let running: Promise<void> | undefined;
    try {
      await first.cron.start();
      const { id } = await first.cron.add(
        cronTestInput({
          ...receiver,
          schedule: { kind: "every", everyMs: 3_600_000, anchorMs: at("08:00") },
        }),
      );
      if (scenario === "restart") {
        now = at("08:01");
        await first.cron.run(id, "force");
      }
      now = at(start);
      running = onTimer(first.state);
      await awaitGateBeforeSettlement(entered.promise, running, "Reminder did not start");
      now += 10_000;
      expect(await sendWebhook(first.cron)).toEqual({ ok: true, eventOutcome: "queued" });
      if (scenario === "restart") {
        first.cron.stop();
        advanceCronActiveJobGeneration();
        resetSystemEventsForTest();
        now = at("09:01");
        owner = openService();
        await owner.cron.start();
        const recovered = await owner.cron.readJob(id);
        now = at("09:01:30");
        expect(recovered?.state).toMatchObject({
          lastError: STARTUP_INTERRUPTED_ERROR,
          nextRunAtMs: now,
        });
        await onTimer(owner.state);
      } else {
        if (scenario === "duplicate") {
          now = at("10:01");
          expect(await sendWebhook(first.cron)).toEqual({ ok: true, eventOutcome: "coalesced" });
        } else {
          expect(await noticeStore(id).entries()).toMatchObject([
            { value: { notBeforeRunAtMs: at("10:00") } },
          ]);
        }
        release.resolve();
        await running;
        if (scenario === "delayed start") {
          now = at("10:02");
          await owner.cron.run(id, "force");
        }
      }
      now = at(pickup);
      await onTimer(owner.state);
      expect(pickups).toEqual([`2030-01-02T${pickup}:00.000Z Parcel arrived`]);
    } finally {
      release.resolve();
      owner.cron.stop();
      await Promise.all([running, first.cron.waitForIdle(), owner.cron.waitForIdle()]);
    }
  },
);

it("delivers a notice queued during an hourly run to its rescheduled one-shot", async () => {
  const adapter = gateway();
  const slot = Date.parse("2030-01-02T12:00:00Z");
  const oneShot = slot + 5 * 60_000;
  let now = slot - 1;
  const cron = new CronService(
    cronTestDeps({
      storePath: resolveDefaultCronStorePath(process.env),
      defaultAgentId: "main",
      ...adapter,
      resolveSessionEventTarget: adapter.resolveCronTarget,
      nowMs: () => now,
    }),
  );
  const job = await cron.add(
    cronTestInput({
      ...receiver,
      schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC", staggerMs: 0 },
    }),
  );
  const marker = markCronJobActive(job.id);
  try {
    now = slot;
    const expectedTarget = await captureSessionEventTargetForHost("main", SESSION, {
      env: process.env,
    });
    expect(
      await cron.wake({ mode: "next-heartbeat", text: "Bring the umbrella", expectedTarget }),
    ).toEqual({ ok: true });
    const edited = await cron.update(job.id, {
      schedule: { kind: "at", at: new Date(oneShot).toISOString() },
    });
    expect(await occurrenceNotices(edited, oneShot - 1, false, adapter)).toEqual([]);
    expect(await occurrenceNotices(edited, oneShot, true, adapter)).toEqual(["Bring the umbrella"]);
  } finally {
    clearCronJobActive(job.id, marker);
    cron.stop();
  }
});

it("keeps an accepted notice with a once watcher's running occurrence after a schedule edit", async () => {
  const adapter = gateway();
  const slot = Date.parse("2030-01-02T12:00:00Z");
  let now = slot - 1;
  const cron = new CronService(
    cronTestDeps({
      storePath: resolveDefaultCronStorePath(process.env),
      ...adapter,
      resolveSessionEventTarget: adapter.resolveCronTarget,
      nowMs: () => now,
    }),
  );
  const job = await cron.add(
    cronTestInput({
      ...receiver,
      schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC", staggerMs: 0 },
      trigger: { script: "return { fire: true };", once: true },
    }),
  );
  await cron.deferHookWake({
    hookAction: "agent",
    agentId: "main",
    text: "Bring the umbrella",
    expectedTarget: await captureSessionEventTargetForHost("main", SESSION),
    commitGuard: () => {},
  });
  const marker = markCronJobActive(job.id);
  try {
    now = slot;
    const edited = await cron.update(job.id, {
      schedule: { kind: "cron", expr: "5 * * * *", tz: "UTC", staggerMs: 0 },
    });
    expect(await occurrenceNotices({ ...edited, trigger: undefined }, slot, true, adapter)).toEqual(
      ["Bring the umbrella"],
    );
  } finally {
    clearCronJobActive(job.id, marker);
    cron.stop();
  }
});

it.each(["disable", "remove", "replace conversation"] as const)(
  "does not deliver a retired notice: %s",
  async (action) => {
    const adapter = gateway();
    const cron = new CronService(
      cronTestDeps({
        storePath: resolveDefaultCronStorePath(process.env),
        cronEnabled: false,
        defaultAgentId: "main",
        ...adapter,
      }),
    );
    const job = await cron.add(cronTestInput(receiver));
    const slot = Date.now() + 60_000;
    await adapter.deferSessionEvent("Cancelled", job, undefined, () => {}, slot);
    if (action === "disable") {
      await cron.update(job.id, { enabled: false });
      await cron.update(job.id, { enabled: true });
    } else if (action === "remove") {
      await cron.remove(job.id);
    } else {
      replaceSessionEntrySync(
        { sessionKey: SESSION },
        { sessionId: "replacement", updatedAt: 2, lifecycleRevision: "new-chat" },
      );
    }
    expect(await occurrenceNotices(job, slot, true, adapter)).toEqual([]);
    resetSystemEventsForTest();
    expect(await occurrenceNotices(job, slot + 1)).toEqual([]);
  },
);

it.each([false, true])("refuses a historical notice across compaction: %s", async (compact) => {
  const job = cronTestJob({ ...receiver, id: "historical-reminder" });
  const slot = Date.now() + 60_000;
  await gateway().deferSessionEvent("Old saved request", job, undefined, () => {}, slot);
  const store = noticeStore(job.id);
  const rows = await store.entries();
  expect(rows).toHaveLength(1);
  const { key, value } = rows[0]!;
  const { custody: _custody, ...historical } = value;
  await store.register(key, historical);
  const notices = await import("../sessions/session-notice.js");
  const post = notices.postSessionNotice;
  let transcriptSessionId = SESSION_ID;
  using posting = vi.spyOn(notices, "postSessionNotice").mockImplementation(async (params) => {
    if (compact && transcriptSessionId === SESSION_ID) {
      const successorId = randomUUID();
      const successor = await acceptCompactionSuccessor({
        currentTarget: params.generation,
        expectedEntry: {
          sessionId: params.generation.sessionId,
          lifecycleRevision: params.generation.lifecycleRevision ?? undefined,
          activeWriterRunId: undefined,
        },
        assertActive: () => {},
        result: {
          ok: true,
          compacted: true,
          result: { tokensBefore: 1, sessionTarget: { sessionId: successorId } },
        },
      });
      transcriptSessionId = successor.entry.sessionId;
    }
    return await post(params);
  });
  resetSystemEventsForTest();
  expect(await occurrenceNotices(job, slot)).toEqual([]);
  expect(await store.entries()).toEqual([]);
  expect(await occurrenceNotices(job, slot + 1)).toEqual([]);
  const { projectChatDisplayMessages } = await import("./chat-display-projection.core.js");
  const entries = await readVisibleSessionTranscriptMessageEntries({
    agentId: "main",
    sessionKey: SESSION,
    sessionId: transcriptSessionId,
  });
  const shown = projectChatDisplayMessages(entries.map(({ message }) => message));
  const refusals = shown.filter((message) =>
    JSON.stringify(message).includes("original sign-in could not be authorized"),
  );
  expect(refusals).toHaveLength(1);
  expect(refusals[0]?.role).toBe("assistant");
  expect(JSON.stringify(shown)).not.toContain("Old saved request");
  expect(posting).toHaveBeenCalledTimes(compact ? 2 : 1);
});
