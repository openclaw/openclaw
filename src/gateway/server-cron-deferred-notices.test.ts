import { expect, it, vi } from "vitest";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { STARTUP_INTERRUPTED_ERROR } from "../cron/execution-error-constants.js";
import { cronTestDeps, cronTestJob } from "../cron/service.fixture-builders.test-support.js";
import { createCronServiceState } from "../cron/service/state.js";
import { executeJobCore } from "../cron/service/timer-execution.js";
import { resetSystemEventsForTest } from "../infra/system-events.js";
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
  await executeJobCore(
    state,
    { ...job, state: { ...job.state, runningAtMs: runAtMs } },
    undefined,
    {
      migrationPending: false,
    },
  );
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

it("does not hand a saved notice to a replacement conversation", async () => {
  const { job, slot } = await deferNotice();
  restart();
  replaceSessionEntrySync(
    { sessionKey: SESSION },
    { sessionId: "requester-session", updatedAt: 2, lifecycleRevision: "replacement" },
  );

  expect(await occurrenceNotices(job, slot)).toEqual([]);
});
