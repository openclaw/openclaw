import { expect, it, vi } from "vitest";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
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

async function occurrenceNotices(job: ReturnType<typeof cronTestJob>, runAtMs: number) {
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
        notices.start();
        return { status: "ok" };
      },
    }),
  );
  const result = await executeJobCore(
    state,
    { ...job, state: { ...job.state, runningAtMs: runAtMs } },
    undefined,
    { migrationPending: false },
  );
  expect(result.status).toBe("ok");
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

it("does not hand a saved notice to a replacement conversation", async () => {
  const { job, slot } = await deferNotice();
  restart();
  replaceSessionEntrySync(
    { sessionKey: SESSION },
    { sessionId: "requester-session", updatedAt: 2, lifecycleRevision: "replacement" },
  );

  expect(await occurrenceNotices(job, slot)).toEqual([]);
});
