import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { acceptCompactionSuccessor } from "../agents/embedded-agent-runner/compaction-successor.js";
import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-handoff.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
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
import { createGatewayCronTargetResolver } from "./server-cron-targets.js";
import {
  installRequesterCronAuthorityTestHooks,
  SESSION,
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
  // Each restart loses the live queue and creates a new Gateway adapter.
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

it.each(["at", "cron"])("keeps %s notices for the edited slot, not an early run", async (kind) => {
  const adapter = gateway();
  const earlier = Date.parse("2030-01-02T11:00:00Z");
  const later = earlier + 3_600_000;
  const cron = new CronService(
    cronTestDeps({
      storePath: resolveDefaultCronStorePath(process.env),
      cronEnabled: false,
      defaultAgentId: "main",
      ...adapter,
      nowMs: () => earlier - 60_000,
    }),
  );
  const schedule = (ms: number) =>
    kind === "at"
      ? { kind: "at" as const, at: new Date(ms).toISOString() }
      : {
          kind: "cron" as const,
          expr: `0 ${new Date(ms).getUTCHours()} * * *`,
          tz: "UTC",
          staggerMs: 0,
        };
  const job = await cron.add(cronTestInput({ ...receiver, schedule: schedule(later) }));
  await adapter.deferSessionEvent("Bring the umbrella", job, undefined, () => {}, later);
  const edited = await cron.update(job.id, { schedule: schedule(earlier) });
  expect(await occurrenceNotices(edited, earlier - 1, false, adapter)).toEqual([]);
  expect(await occurrenceNotices(edited, earlier, false, adapter)).toEqual(["Bring the umbrella"]);
  resetSystemEventsForTest();
  expect(await occurrenceNotices(edited, earlier)).toEqual(["Bring the umbrella"]);
});

it("keeps interval notices for the shortened slot, not the old cutoff", async () => {
  const adapter = gateway();
  const editedAt = Date.parse("2030-01-02T11:00:00Z");
  const cron = new CronService(
    cronTestDeps({
      storePath: resolveDefaultCronStorePath(process.env),
      cronEnabled: false,
      defaultAgentId: "main",
      ...adapter,
      nowMs: () => editedAt,
    }),
  );
  // A 30-minute reminder anchored half an hour back, so its next slot is editedAt + 30m.
  const job = await cron.add(
    cronTestInput({
      ...receiver,
      schedule: { kind: "every", everyMs: 30 * 60_000, anchorMs: editedAt - 30 * 60_000 },
    }),
  );
  const oldSlot = job.state.nextRunAtMs!;
  expect(oldSlot).toBe(editedAt + 30 * 60_000);
  await adapter.deferSessionEvent("Bring the umbrella", job, undefined, () => {}, oldSlot);
  // Shortening to 1 minute re-anchors to the edit time, moving the next run earlier.
  const edited = await cron.update(job.id, { schedule: { kind: "every", everyMs: 60_000 } });
  const shortenedSlot = Date.parse("2030-01-02T11:01:00Z");
  expect(edited.state.nextRunAtMs).toBe(shortenedSlot);
  expect(shortenedSlot).toBeLessThan(oldSlot);
  expect(await occurrenceNotices(edited, shortenedSlot - 1, false, adapter)).toEqual([]);
  expect(await occurrenceNotices(edited, shortenedSlot, false, adapter)).toEqual([
    "Bring the umbrella",
  ]);
  resetSystemEventsForTest();
  expect(await occurrenceNotices(edited, shortenedSlot)).toEqual(["Bring the umbrella"]);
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
