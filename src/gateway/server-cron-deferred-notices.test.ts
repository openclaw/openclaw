import { randomUUID } from "node:crypto";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it, vi } from "vitest";
import { acceptCompactionSuccessor } from "../agents/embedded-agent-runner/compaction-successor.js";
import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-handoff.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { clearCronJobActive, markCronJobActive } from "../cron/active-jobs.js";
import { STARTUP_INTERRUPTED_ERROR } from "../cron/execution-error-constants.js";
import {
  cronTestDeps,
  cronTestInput,
  cronTestJob,
} from "../cron/service.fixture-builders.test-support.js";
import { CronService } from "../cron/service.js";
import { createCronServiceState } from "../cron/service/state.js";
import { executeJobCore } from "../cron/service/timer-execution.js";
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

it.each(["force", "duplicate", "no follow-up", "paced follow-up"] as const)(
  "keeps a deferred webhook with its next scheduled occurrence: %s",
  async (scenario) => {
    const adapter = gateway();
    const paced = scenario === "no follow-up" || scenario === "paced follow-up";
    const first = Date.parse("2030-01-02T08:00:00Z");
    const slot = first + (paced ? 25 : 1) * 3_600_000;
    let now = first - 1;
    const target = await captureSessionEventTargetForHost("main", SESSION);
    const send = () =>
      cron.deferHookWake({
        agentId: "main",
        hookAction: "wake",
        expectedTarget: target,
        commitGuard: () => {},
        text: "Bring the umbrella",
      });
    const deliveries: string[][] = [];
    let admission: Awaited<ReturnType<typeof send>> | undefined;
    const cron: CronService = new CronService(
      cronTestDeps({
        storePath: resolveDefaultCronStorePath(process.env),
        ...adapter,
        resolveSessionEventTarget: adapter.resolveCronTarget,
        nowMs: () => now,
        runSessionEvent: async ({ sessionPreparation }) => {
          const notices = sessionPreparation!.notices;
          deliveries.push(notices.events.map((event) => event.text));
          notices.start();
          if (now === slot) {
            now += 60_000;
            admission = await send();
          }
          return {
            status: "ok",
            executionStarted: true,
            ...(paced && now === first && { nextCheck: { delayMs: slot - first } }),
            ...(scenario === "paced follow-up" &&
              now === slot + 60_000 && {
                nextCheck: { delayMs: 240_000 },
              }),
          };
        },
      }),
    );
    try {
      const job = await cron.add(
        cronTestInput({
          ...receiver,
          schedule: {
            kind: "cron",
            expr: paced ? "0 8 * * *" : "0 * * * *",
            tz: "UTC",
            staggerMs: 0,
          },
          ...(paced && { pacing: { min: "1m", max: "26h" } }),
        }),
      );
      if (paced) {
        now = first;
        await cron.run(job.id, "due");
        expect(cron.getJob(job.id)?.state.pacedNextRunAtMs).toBe(slot);
        await cron.update(job.id, {
          activeHours: { start: "09:00", end: "10:00", timezone: "UTC" },
        });
      }
      now = slot;
      expect(await cron.run(job.id, "due")).toMatchObject({ ran: true });
      if (paced) {
        expect(admission).toMatchObject({ ok: false, reason: expect.stringMatching(/try again/i) });
        if (scenario === "no follow-up") {
          expect(cron.getJob(job.id)?.state.nextRunAtMs).toBe(slot + 23 * 3_600_000);
          expect(await send()).toMatchObject({ ok: false });
          return;
        }
        expect(await send()).toEqual({ ok: true, eventOutcome: "queued" });
      } else {
        expect(admission).toEqual({ ok: true, eventOutcome: "queued" });
      }
      now += 60_000;
      if (scenario === "force") {
        await cron.run(job.id, "force");
        expect(deliveries.at(-1)).toEqual([]);
      } else {
        expect(await send()).toEqual({ ok: true, eventOutcome: "coalesced" });
      }
      now = slot + (paced ? 300_000 : 3_600_000);
      expect(cron.getJob(job.id)?.state.nextRunAtMs).toBe(now);
      await cron.run(job.id, "due");
      expect(deliveries.at(-1)).toEqual(["Bring the umbrella"]);
    } finally {
      cron.stop();
      await cron.waitForIdle();
    }
  },
);

it.each([false, true])(
  "restores accepted notices in order across turns when their pickup times converge (interrupted: %s)",
  async (interrupted) => {
    const job = cronTestJob({ ...receiver, id: "paced-reminder" });
    const tomorrow = Date.parse("2030-01-03T09:00:00Z");
    const provisional = Date.parse("2030-01-02T09:05:30.001Z");
    const first = "a".repeat(1200);
    const second = "b".repeat(1200);
    await gateway().deferSessionEvent(first, job, undefined, () => {}, tomorrow);
    resetSystemEventsForTest();
    const adapter = gateway();
    await adapter.deferSessionEvent(second, job, undefined, () => {}, provisional);
    await adapter.rescheduleDeferredSessionEvents(job.id, provisional, tomorrow);
    resetSystemEventsForTest();
    await expect(
      gateway().deferSessionEvent("more", job, undefined, () => {}, tomorrow),
    ).rejects.toThrow("prompt limit");
    resetSystemEventsForTest();
    expect(await occurrenceNotices(job, tomorrow)).toEqual([first]);
    resetSystemEventsForTest();
    if (interrupted) {
      job.state.lastError = STARTUP_INTERRUPTED_ERROR;
    }
    expect(await occurrenceNotices(job, tomorrow + 86_400_000)).toEqual([second]);
    expect(await occurrenceNotices(job, tomorrow + 2 * 86_400_000)).toEqual([]);
  },
);

it.each([false, true])(
  "keeps an older overflow before a later notice (restart: %s)",
  async (restart) => {
    const job = cronTestJob({ ...receiver, id: "ordered-reminder" });
    const firstAt = Date.parse("2030-01-03T09:00:00Z");
    const secondAt = firstAt + 86_400_000;
    const provisional = firstAt - 3_600_000;
    const texts = ["a", "b", "c"].map((text) => text.repeat(1200));
    const adapter = gateway();
    for (const [index, at] of [firstAt, provisional, secondAt].entries()) {
      await adapter.deferSessionEvent(texts[index]!, job, undefined, () => {}, at);
    }
    await adapter.rescheduleDeferredSessionEvents(job.id, provisional, firstAt);
    if (restart) {
      resetSystemEventsForTest();
    }
    expect(await occurrenceNotices(job, firstAt, true, adapter)).toEqual([texts[0]]);
    if (restart) {
      resetSystemEventsForTest();
    }
    expect(await occurrenceNotices(job, secondAt, true, adapter)).toEqual([texts[1]]);
    expect(await occurrenceNotices(job, secondAt + 86_400_000, true, adapter)).toEqual([texts[2]]);
    expect(await occurrenceNotices(job, secondAt + 2 * 86_400_000, true, adapter)).toEqual([]);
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
