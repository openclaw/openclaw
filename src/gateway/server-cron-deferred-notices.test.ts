import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { acceptCompactionSuccessor } from "../agents/embedded-agent-runner/compaction-successor.js";
import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-handoff.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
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
import { peekSystemEvents, resetSystemEventsForTest } from "../infra/system-events.js";
import { createGatewayCronTargetResolver } from "./server-cron-targets.js";
import {
  installRequesterCronAuthorityTestHooks,
  SESSION,
} from "./server-methods/requester-cron-authority.test-support.js";

installRequesterCronAuthorityTestHooks();

const NOTICE = "Bring the umbrella to the all-day offsite.";
const DAY_MS = 86_400_000;

// Each Gateway process builds its own adapter; a restart drops every in-memory queue.
const gateway = () => createGatewayCronTargetResolver(process.env, { warn: vi.fn() });
const restart = () => resetSystemEventsForTest();

async function deferNotice() {
  const job = cronTestJob({
    id: "all-day-reminder",
    agentId: "main",
    sessionTarget: `session:${SESSION}`,
  });
  const slot = Date.now() + DAY_MS;
  await gateway().deferSessionEvent(NOTICE, job, undefined, () => {}, slot);
  return { job, slot };
}

// Runs one occurrence, then records it as the scheduler does: its lastRunAtMs is its slot.
async function occurrenceNotices(
  job: ReturnType<typeof cronTestJob>,
  runAtMs: number,
  { starts = true } = {},
) {
  const texts: string[] = [];
  const adapter = gateway();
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
  expect(outcome.status).toBe(job.activeHours ? "skipped" : "ok");
  job.state.lastRunAtMs = runAtMs;
  return texts;
}

it("keeps an accepted scheduled notice across restart until its occurrence starts", async () => {
  const { job, slot } = await deferNotice();
  restart();

  expect(await occurrenceNotices(job, slot - 1)).toEqual([]);
  expect(await occurrenceNotices(job, slot)).toEqual([NOTICE]);

  // The started occurrence consumed it: a later restart and occurrence never replay it.
  restart();
  expect(await occurrenceNotices(job, slot + DAY_MS)).toEqual([]);
});

it("keeps a saved notice through an occurrence that ends without starting", async () => {
  const { job, slot } = await deferNotice();
  restart();

  // A quiet trigger, a busy session or a failed preflight prepares the notice but never starts.
  expect(await occurrenceNotices(job, slot, { starts: false })).toEqual([NOTICE]);
  restart();
  expect(await occurrenceNotices(job, slot + DAY_MS)).toEqual([NOTICE]);
});

it("withdraws only the disabled reminder's queued notices", async () => {
  const adapter = gateway();
  const discard = vi.fn(adapter.discardDeferredSessionEvents);
  const deps = cronTestDeps({
    storePath: resolveDefaultCronStorePath(process.env),
    cronEnabled: false,
    defaultAgentId: "main",
    ...adapter,
    discardDeferredSessionEvents: discard,
  });
  const cron = new CronService(deps);
  const job = await cron.add(
    cronTestInput({ agentId: "main", sessionTarget: `session:${SESSION}` }),
  );
  const { slot } = await deferNotice();
  await adapter.deferSessionEvent("Cancelled", job, undefined, () => {}, slot);

  await cron.update(job.id, { enabled: false });
  expect(peekSystemEvents(SESSION)).toEqual([NOTICE]);

  await cron.update(job.id, { enabled: true });
  discard.mockRejectedValueOnce(new Error("disk full"));
  await expect(cron.update(job.id, { enabled: false })).resolves.toMatchObject({ enabled: false });
  expect(deps.log.warn).toHaveBeenCalledWith(
    { jobId: job.id, error: "Error: disk full" },
    "cron: saved deferred notices were not removed",
  );
});

it("does not restore a notice an older Gateway left on a disabled reminder", async () => {
  const { job, slot } = await deferNotice();
  restart();
  expect(await occurrenceNotices({ ...job, enabled: false }, slot)).toEqual([]);
});

it("keeps a saved notice through a slot skipped outside active hours", async () => {
  const { job, slot } = await deferNotice();
  restart();
  const hour = (offset: number) =>
    `${String((new Date().getUTCHours() + offset) % 24).padStart(2, "0")}:00`;

  const closed = { ...job, activeHours: { start: hour(2), end: hour(3), timezone: "UTC" } };
  expect(await occurrenceNotices(closed, slot)).toEqual([]);
  restart();
  expect(await occurrenceNotices(job, slot + DAY_MS)).toEqual([NOTICE]);
});

it("does not replay an interrupted occurrence with an unsettled notice", async () => {
  const { job, slot } = await deferNotice();
  await occurrenceNotices(job, slot, { starts: false });
  restart();
  job.state.lastError = STARTUP_INTERRUPTED_ERROR;
  expect(await occurrenceNotices(job, slot + DAY_MS)).toEqual([]);
});

it("does not replay a saved notice after an older Gateway ran its slot", async () => {
  const { job, slot } = await deferNotice();
  restart();
  // An older Gateway never reads the saved notice; it only records the run.
  job.state.lastRunAtMs = slot;

  expect(await occurrenceNotices(job, slot + DAY_MS)).toEqual([]);
});

it("preserves the reminder result when post-adoption cleanup fails", async () => {
  const warn = vi.fn();
  const adapter = gateway();
  const deps = cronTestDeps({
    storePath: "unused",
    resolveSessionEventTarget: adapter.resolveCronTarget,
    restoreDeferredSessionEvents: async () => async () => {
      throw new Error("disk full");
    },
  });
  const job = cronTestJob({
    id: "cleanup-failure",
    agentId: "main",
    sessionTarget: `session:${SESSION}`,
  });
  const result = await executeJobCore(
    createCronServiceState({ ...deps, log: { ...deps.log, warn } }),
    job,
    undefined,
    { migrationPending: false },
  );
  expect(result.status).toBe("ok");
  expect(warn).toHaveBeenCalledWith(
    { jobId: job.id, error: "Error: disk full" },
    "cron: adopted notices await cleanup",
  );
});

it("keeps the notice when compaction rotates the transcript before restart", async () => {
  const { job, slot } = await deferNotice();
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
  restart();
  expect(await occurrenceNotices(job, slot)).toEqual([NOTICE]);
});

it("does not hand a saved notice to a replacement conversation", async () => {
  const { job, slot } = await deferNotice();
  restart();
  replaceSessionEntrySync(
    { sessionKey: SESSION },
    { sessionId: "requester-session", updatedAt: 2, lifecycleRevision: "replacement" },
  );

  expect(await occurrenceNotices(job, slot)).toEqual([]);
});
