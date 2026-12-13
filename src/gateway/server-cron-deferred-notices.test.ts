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
import {
  cronTestDeps,
  cronTestInput,
  cronTestJob,
} from "../cron/service.fixture-builders.test-support.js";
import { CronService } from "../cron/service.js";
import { markInterruptedStartupRun } from "../cron/service/startup-run-repair.js";
import { createCronServiceState } from "../cron/service/state.js";
import { executeJobCore } from "../cron/service/timer-execution.js";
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

it.each(["pending", "first main", "overlap", "handed off", "batch refused"] as const)(
  "retries a queued one-shot webhook after interruption only before handoff (%s)",
  async (handoff) => {
    const due = Date.now();
    const freshMain = handoff === "first main" || handoff === "overlap";
    const job = cronTestJob({
      ...receiver,
      sessionTarget: freshMain ? "main" : receiver.sessionTarget,
      id: "one-shot",
      schedule: { kind: "at", at: new Date(due).toISOString() },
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
    } else if (handoff !== "pending") {
      const notices = await prepareAutomationSystemEvents(SESSION, job.id, job.state.runningAtMs);
      if (handoff === "batch refused") {
        const db = openOpenClawStateDatabase().db;
        db.exec(`CREATE TRIGGER refuse_second_notice BEFORE UPDATE ON plugin_state_entries
          WHEN OLD.plugin_id = 'core:cron-deferred-notices' AND json_extract(OLD.value_json, '$.text') = 'Report ready'
          BEGIN SELECT RAISE(ABORT, 'second notice refused'); END`);
        try {
          await expect(notices.markExposure!(notices.assertCurrent)).rejects.toThrow();
        } finally {
          db.exec("DROP TRIGGER refuse_second_notice");
        }
      } else {
        await notices.markExposure!(notices.assertCurrent);
      }
      notices.release();
    }
    resetSystemEventsForTest();
    markInterruptedStartupRun({
      state: createCronServiceState(cronTestDeps({ storePath: "unused" })),
      job,
      runningAtMs: job.state.runningAtMs,
      nowMs: due + 2,
      restartRetryAtMs: due + 3,
    });
    expect(await occurrenceNotices(job, job.state.nextRunAtMs!)).toEqual(
      handoff === "handed off" ? [] : texts,
    );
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
  const store = createCorePluginStateKeyedStore<{ custody?: unknown; [key: string]: unknown }>({
    ownerId: "core:cron-deferred-notices",
    namespace: sha256Hex(JSON.stringify([resolveDefaultCronStorePath(process.env), job.id])),
    retention: "retained",
    env: process.env,
  });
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
