import { randomUUID } from "node:crypto";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it, vi } from "vitest";
import { acceptCompactionSuccessor } from "../agents/embedded-agent-runner/compaction-successor.js";
import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-handoff.js";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { clearCronJobActive, markCronJobActive } from "../cron/active-jobs.js";
import { resolveCronJobConfigRevision } from "../cron/config-revision.js";
import { STARTUP_INTERRUPTED_ERROR } from "../cron/execution-error-constants.js";
import {
  cronTestDeps,
  cronTestInput,
  cronTestJob,
} from "../cron/service.fixture-builders.test-support.js";
import { CronService } from "../cron/service.js";
import { markInterruptedStartupRun } from "../cron/service/startup-run-repair.js";
import { createCronServiceState } from "../cron/service/state.js";
import { executeJobCore } from "../cron/service/timer-execution.js";
import { applyJobResult } from "../cron/service/timer-outcomes.js";
import { resolveDefaultCronStorePath } from "../cron/store/paths.js";
import { prepareAutomationSystemEvents, resetSystemEventsForTest } from "../infra/system-events.js";
import { readVisibleSessionTranscriptMessageEntries } from "../plugin-sdk/session-transcript-runtime.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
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

it.each([
  "pending",
  "trigger once",
  "first main",
  "overlap",
  "handed off",
  "transport pending",
  "transport followed by a skipped check",
  "batch refused",
] as const)(
  "retries a queued one-shot webhook after interruption only before handoff (%s)",
  async (handoff) => {
    const due = Date.now();
    const freshMain = handoff === "first main" || handoff === "overlap";
    const skippedCheck = handoff === "transport followed by a skipped check";
    const watcher = handoff === "trigger once" || skippedCheck;
    const transport = handoff === "transport pending" || skippedCheck;
    const job = cronTestJob({
      ...receiver,
      sessionTarget: freshMain ? "main" : receiver.sessionTarget,
      id: "one-shot",
      schedule: watcher
        ? { kind: "every", everyMs: 60_000 }
        : { kind: "at", at: new Date(due).toISOString() },
      ...(watcher && {
        trigger: { script: "return { fire: true };", once: true },
      }),
      state: { nextRunAtMs: due },
    });
    const texts = ["Import finished", "Report ready"];
    const adapter = gateway();
    const captureMain = () => captureSessionEventTargetForHost("main", "agent:main:main");
    const waiting = handoff === "overlap" ? await captureMain() : undefined;
    for (const [index, text] of texts.entries()) {
      if (freshMain) {
        const target = index === 1 && waiting ? waiting : await captureMain();
        const hook = waiting && {
          revision: resolveCronJobConfigRevision(job),
          assertCurrent: () => {},
          onOutcome: () => {},
        };
        await adapter.deferSessionEvent(text, job, target, () => {}, due, hook, true);
      } else {
        await adapter.deferSessionEvent(text, job, undefined, () => {}, due);
      }
    }
    job.state.runningAtMs = due + 1;
    if (freshMain) {
      expect(loadSessionEntryReadOnly({ sessionKey: "agent:main:main" })?.sessionId).toBeTruthy();
    } else if (handoff !== "pending" && handoff !== "trigger once") {
      const notices = await prepareAutomationSystemEvents(SESSION, job, job.state.runningAtMs);
      if (handoff === "batch refused") {
        const db = openOpenClawStateDatabase().db;
        db.exec(`CREATE TRIGGER refuse_second_notice BEFORE DELETE ON plugin_state_entries
          WHEN OLD.plugin_id = 'core:cron-deferred-notices' AND json_extract(OLD.value_json, '$.text') = 'Report ready'
          BEGIN SELECT RAISE(ABORT, 'second notice refused'); END`);
        try {
          await expect(notices.markExposure!(notices.assertCurrent)).rejects.toThrow();
        } finally {
          db.exec("DROP TRIGGER refuse_second_notice");
        }
      } else {
        await notices.markExposure!(notices.assertCurrent, transport ? "transport" : undefined);
      }
      notices.release();
    }
    resetSystemEventsForTest();
    const state = createCronServiceState(
      cronTestDeps({ storePath: "unused", nowMs: () => due + 3 }),
    );
    markInterruptedStartupRun({
      state,
      job,
      runningAtMs: job.state.runningAtMs,
      nowMs: due + 2,
      restartRetryAtMs: due + 3,
    });
    if (skippedCheck) {
      job.state.runningAtMs = due + 3;
      job.activeHours = { start: "00:00", end: "00:00" };
      const result = await executeJobCore(state, job, undefined, { migrationPending: false });
      expect(result.admissionDeferredReason).toBe("active-hours");
      delete job.activeHours;
      applyJobResult(
        state,
        job,
        { ...result, startedAt: due + 3, endedAt: due + 4, errorReason: undefined },
        { deferredNotifications: [] },
      );
      expect(job.state.nextRunAtMs).toBeGreaterThan(due + 4);
    }
    expect(await occurrenceNotices(job, job.state.nextRunAtMs!)).toEqual(
      handoff === "handed off" || transport ? [] : texts,
    );
  },
);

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
