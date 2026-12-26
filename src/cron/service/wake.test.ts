import { describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { clearCronJobActive, markCronJobActive } from "../active-jobs.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { pluginCommandSchedule } from "../plugin-command-schedule.test-support.js";
import { PLUGIN_COMMAND_SCHEDULE_MESSAGE } from "../plugin-command-schedule.types.js";
import type { CronJob, CronStoredJob } from "../types.js";
import { createCronServiceState, type CronServiceDeps } from "./state.js";
import { wake } from "./wake.js";

function createState(jobs: CronStoredJob[] = []) {
  const enqueueSessionEvent = vi.fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>();
  const deferSessionEvent = vi.fn<NonNullable<CronServiceDeps["deferSessionEvent"]>>();
  const state = createCronServiceState({
    scheduler: createTestGatewayScheduler(),
    storePath: "unused-wake-receiver-store",
    nowMs: () => 10_000,
    cronEnabled: true,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(),
    enqueueSessionEvent,
    deferSessionEvent,
    resolveSessionEventTarget: (opts) => ({
      agentId: opts?.agentId ?? "main",
      sessionKey: opts?.sessionKey ?? `agent:${opts?.agentId ?? "main"}:main`,
    }),
  });
  state.store = { version: 1, jobs };
  return { state, enqueueSessionEvent, deferSessionEvent };
}
const oneShot: CronJob["schedule"] = { kind: "at", at: new Date(60_000).toISOString() };
const restrictedHours = { start: "09:00", end: "17:00", timezone: "UTC" };
const receiverJob = (overrides: Partial<CronStoredJob>): CronStoredJob =>
  makeCronJob({
    sessionTarget: "main",
    state: { nextRunAtMs: 60_000 },
    ...overrides,
  });
const webhook = { mode: "next-heartbeat", hookAction: "wake", text: "Import finished" } as const;
const noReceiver = {
  ok: false,
  reason: expect.stringContaining("No enabled ordinary scheduled session job"),
};

describe("wake (cron timer)", () => {
  it.each([
    [{ mode: "now", text: "   " }, { ok: false }],
    [{ mode: "next-heartbeat", text: "ping" }, noReceiver],
    [
      { mode: "now", text: "ping", sessionKey: "agent:main:subagent:worker" },
      { ok: false, reason: "unwakeable-session-key" },
    ],
  ] as const)("rejects %j without admission", async (opts, expected) => {
    const { state, enqueueSessionEvent, deferSessionEvent } = createState();
    expect(await wake(state, opts)).toEqual(expected);
    expect(enqueueSessionEvent).not.toHaveBeenCalled();
    expect(deferSessionEvent).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "targets ordinary admission and returns its acceptance (%s)",
    async (accepted) => {
      const { state, enqueueSessionEvent, deferSessionEvent } = createState();
      enqueueSessionEvent.mockResolvedValueOnce(
        accepted ? { ok: true } : { ok: false, error: "session was replaced" },
      );
      const sessionKey = "agent:main:telegram:dm:42";
      expect(await wake(state, { mode: "now", text: "ping", sessionKey })).toEqual(
        accepted ? { ok: true } : { ok: false, reason: "session was replaced" },
      );
      expect(enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith("ping", { sessionKey });
      expect(deferSessionEvent).not.toHaveBeenCalled();
    },
  );

  it.each<Partial<CronJob>>([
    { trigger: { script: "return false" }, activeHours: restrictedHours },
    { schedule: { kind: "cron", expr: "* * * * *", tz: "UTC" }, activeHours: restrictedHours },
    {
      schedule: { kind: "cron", expr: "*/5 * * * *", tz: "UTC" },
      state: { nextRunAtMs: 60_000, startupCatchupAtMs: 60_000 },
      activeHours: { start: "00:01", end: "00:04", timezone: "UTC" },
    },
    { schedule: oneShot },
    { schedule: oneShot, activeHours: restrictedHours },
    { schedule: oneShot, activeHours: { start: "00:00", end: "24:00", timezone: "UTC" } },
  ])("defers to the matching scheduled receiver (%j)", async (overrides) => {
    const job = receiverJob(overrides);
    const fixture = createState([{ ...job, id: "other-owner", agentId: "other" }, job]);
    expect(await wake(fixture.state, { mode: "next-heartbeat", text: "ping" })).toEqual({
      ok: true,
    });
    expect(fixture.deferSessionEvent).toHaveBeenCalledExactlyOnceWith(
      "ping",
      job,
      undefined,
      expect.any(Function),
      60_000,
      undefined,
      undefined,
    );
    expect(fixture.enqueueSessionEvent).not.toHaveBeenCalled();
  });

  it("skips a scheduled plugin command when choosing the next reminder for a webhook", async () => {
    const pluginCommand = pluginCommandSchedule(10_000, {
      parent: { agentId: "main", sessionKey: "agent:main:main", sessionId: "main-session" },
      maxRuns: 1,
    });
    const command = receiverJob({
      id: "plugin",
      sessionTarget: `session:${pluginCommand.parent.sessionKey}`,
      pluginCommand,
      payload: {
        kind: "agentTurn",
        message: PLUGIN_COMMAND_SCHEDULE_MESSAGE,
        toolsAllow: pluginCommand.toolsAllow,
      },
    });
    const reminder = receiverJob({ id: "reminder", state: { nextRunAtMs: 120_000 } });
    const { state, deferSessionEvent } = createState([command, reminder]);
    await wake(state, { mode: "next-heartbeat", hookAction: "wake", text: "Import finished" });
    expect(deferSessionEvent.mock.calls[0]?.[1].id).toBe("reminder");
  });

  it.each(["running", "active"] as const)(
    "does not bind a new notice to a once watcher that is already %s",
    async (phase) => {
      const watcher = receiverJob({
        id: "once-watcher",
        schedule: { kind: "every", everyMs: 45_000, anchorMs: 0 },
        trigger: { script: "return { fire: true };", once: true },
        state: { nextRunAtMs: 5_000, ...(phase === "running" && { runningAtMs: 5_000 }) },
      });
      const { state, enqueueSessionEvent, deferSessionEvent } = createState([watcher]);
      const marker = phase === "active" ? markCronJobActive(watcher.id) : undefined;
      const opts = { mode: "next-heartbeat", text: "Import finished" } as const;
      try {
        expect(await wake(state, opts)).toEqual(noReceiver);
        expect(deferSessionEvent).not.toHaveBeenCalled();
        const later = receiverJob({ id: "later", state: { nextRunAtMs: 120_000 } });
        state.store!.jobs.push(later);
        expect(await wake(state, opts)).toEqual({ ok: true });
        expect(deferSessionEvent.mock.calls.map((call) => [call[1].id, call[4]])).toEqual([
          [later.id, 120_000],
        ]);
        expect(enqueueSessionEvent).not.toHaveBeenCalled();
      } finally {
        if (marker) {
          clearCronJobActive(watcher.id, marker);
        }
      }
    },
  );

  it.each<[CronJob["schedule"], string, string, string?]>([
    [oneShot, "09:00", "09:00"],
    [{ kind: "every", everyMs: 120_000 }, "09:00", "09:00"],
    [{ kind: "every", everyMs: 86_400_000, anchorMs: 60_000 }, "09:00", "17:00"],
    [{ kind: "cron", expr: "*/5 * * * *", tz: "Etc/UTC" }, "09:01", "09:04"],
    [{ kind: "cron", expr: "5 0 * * *", tz: "UTC" }, "09:00", "17:00", "Asia/Kolkata"],
    [{ kind: "every", everyMs: 86_400_000, anchorMs: 60_000 }, "09:00", "17:00", "Asia/Kolkata"],
  ])(
    "skips a receiver with no in-window occurrence and accepts a later receiver (%j)",
    async (schedule, start, end, timezone = "UTC") => {
      const job = receiverJob({
        schedule,
        activeHours: { start, end, timezone },
        state: { nextRunAtMs: schedule.kind === "cron" ? 300_000 : 60_000 },
      });
      const { state, enqueueSessionEvent, deferSessionEvent } = createState([job]);
      const opts = { mode: "next-heartbeat", text: "ping" } as const;
      expect(await wake(state, opts)).toEqual(noReceiver);
      expect(deferSessionEvent).not.toHaveBeenCalled();
      expect(enqueueSessionEvent).not.toHaveBeenCalled();
      const later = receiverJob({
        id: "later",
        schedule: { kind: "at", at: new Date(420_000).toISOString() },
        state: { nextRunAtMs: 420_000 },
      });
      state.store!.jobs.push(later);
      expect(await wake(state, opts)).toEqual({ ok: true });
      expect(deferSessionEvent).toHaveBeenCalledExactlyOnceWith(
        "ping",
        later,
        undefined,
        expect.any(Function),
        420_000,
        undefined,
        undefined,
      );
      expect(enqueueSessionEvent).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: "cron", expr: "15 13 11 * *", tz: "Europe/London" },
    { kind: "every", everyMs: 86_400_000 },
  ] as const)("keeps a pickup after the DST change (%j)", async (schedule) => {
    const nextRunAtMs = Date.parse("2028-01-11T13:15:00Z");
    const job = receiverJob({
      schedule,
      createdAtMs: nextRunAtMs - 86_400_000,
      activeHours: { start: "09:00", end: "10:00", timezone: "America/New_York" },
      state: { nextRunAtMs },
    });
    const { state, deferSessionEvent } = createState([job]);
    state.deps.nowMs = () => nextRunAtMs - 60_000;
    expect(await wake(state, { mode: "next-heartbeat", text: "ping" })).toEqual({ ok: true });
    expect(deferSessionEvent.mock.calls[0]?.[4]).toBe(nextRunAtMs);
  });

  it("keeps the interval phase without checking each minute before opening", async () => {
    const nextRunAtMs = Date.parse("2026-12-14T23:02:17Z");
    const job = receiverJob({
      schedule: { kind: "every", everyMs: 60_000, anchorMs: nextRunAtMs },
      activeHours: { ...restrictedHours, timezone: "America/New_York" },
      state: { nextRunAtMs },
    });
    const { state, deferSessionEvent } = createState([job]);
    state.deps.nowMs = () => nextRunAtMs - 60_000;
    const formatter: { readonly format: unknown } = Intl.DateTimeFormat.prototype;
    const getFormat = Object.getOwnPropertyDescriptor(formatter, "format")?.get;
    if (!getFormat) {
      throw new Error("Expected the Intl.DateTimeFormat format getter");
    }
    let calls = 0;
    using getter = vi.spyOn(formatter, "format", "get");
    getter.mockImplementation(function (this: Intl.DateTimeFormat) {
      const format: Intl.DateTimeFormat["format"] = getFormat.call(this);
      return (value?: Date | number) => {
        calls++;
        return format(value);
      };
    });
    expect(await wake(state, webhook)).toEqual({ ok: true });
    expect(deferSessionEvent.mock.calls[0]?.[4]).toBe(Date.parse("2026-12-15T14:00:17Z"));
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(20);
  });

  it("rejects a settled interval phase outside active hours despite its old anchor", async () => {
    const hour = 3_600_000;
    const lastRunAtMs = 10 * hour + 60_000;
    const { state, deferSessionEvent } = createState([
      receiverJob({
        schedule: { kind: "every", everyMs: 12 * hour, anchorMs: 9 * hour },
        activeHours: { ...restrictedHours, end: "10:00" },
        state: { lastRunAtMs, lastRunStatus: "skipped", nextRunAtMs: lastRunAtMs + 12 * hour },
      }),
    ]);
    state.deps.nowMs = () => lastRunAtMs + 60_000;
    expect(await wake(state, webhook)).toEqual(noReceiver);
    expect(deferSessionEvent).not.toHaveBeenCalled();
  });

  it("ranks later weekly slots across zones by the first eligible pickup", async () => {
    const monday = Date.parse("2026-07-06T10:00:00Z");
    const weekly = receiverJob({
      id: "09:00",
      schedule: { kind: "cron", expr: "0 8,9,10 * * 1", tz: "UTC", staggerMs: 0 },
      activeHours: { start: "14:15", end: "14:45", timezone: "Asia/Kolkata" },
      pacing: { max: "24h" },
      state: { lastRunAtMs: monday - 3_600_000, nextRunAtMs: monday },
    });
    const other = receiverJob({
      id: "09:30",
      schedule: { kind: "cron", expr: "30,45 9 * * 1", tz: "UTC", staggerMs: 0 },
      activeHours: { start: "15:00", end: "15:10", timezone: "Asia/Kolkata" },
      state: { nextRunAtMs: monday - 15 * 60_000 },
    });
    const { state, deferSessionEvent } = createState([other, weekly]);
    state.deps.nowMs = () => monday - 20 * 60_000;
    expect(await wake(state, webhook)).toEqual({ ok: true });
    const [call] = deferSessionEvent.mock.calls;
    expect(call?.[1].id).toBe(weekly.id);
    expect(call?.[4]).toBe(Date.parse("2026-07-13T09:00:00Z"));
  });

  it.each([false, true])(
    "only promotes an in-window reminder (one-shot waiting: %s)",
    async (waiting) => {
      const daily = (expr: string, time: string) =>
        receiverJob({
          id: time,
          schedule: { kind: "cron", expr, tz: "UTC" },
          activeHours: { ...restrictedHours, timezone: "Asia/Kolkata" },
          state: { nextRunAtMs: Date.parse(`2026-12-06T${time}:00Z`) },
        });
      const early = daily(waiting ? "10 2,4 * * *" : "10 2 * * *", "02:10");
      const later = daily("0 4 * * *", waiting ? "03:00" : "04:00");
      if (waiting) {
        later.schedule = { kind: "at", at: "2026-12-06T03:00:00Z" };
        later.activeHours = restrictedHours;
      }
      const { state, deferSessionEvent } = createState([early, later]);
      await wake(state, { mode: "next-heartbeat", text: "ping" });
      const expected = waiting ? early : later;
      expect(deferSessionEvent.mock.calls.map((call) => [call[1].id, call[4]])).toEqual([
        [expected.id, expected.state.nextRunAtMs],
      ]);
    },
  );

  it.each([
    [10, "other"],
    [13, "restricted"],
  ] as const)(
    "compares runnable cron slots after consecutive skips (other due at %i:00)",
    async (hour, expected) => {
      const daily = (id: string, hours: string, nextHour: number) =>
        receiverJob({
          id,
          schedule: { kind: "cron", expr: `0 ${hours} * * *`, tz: "UTC", staggerMs: 0 },
          state: { nextRunAtMs: nextHour * 3_600_000 },
        });
      const restricted = daily("restricted", "8,9,12", 8);
      restricted.activeHours = { start: "12:00", end: "13:00", timezone: "UTC" };
      const { state, deferSessionEvent } = createState([
        restricted,
        receiverJob({
          id: "interval",
          schedule: { kind: "every", everyMs: 6 * 3_600_000 },
          activeHours: restrictedHours,
          state: { nextRunAtMs: 8.5 * 3_600_000 },
        }),
        daily("other", String(hour), hour),
      ]);
      await wake(state, { mode: "next-heartbeat", text: "Deploy finished" });
      expect(deferSessionEvent.mock.calls.map(([, job]) => job.id)).toEqual([expected]);
    },
  );

  it.each([
    [8, "open"],
    [9, "interval"],
  ] as const)(
    "lets a reminder at %i:00 precede a closed interval only before its window opens",
    async (hour, expected) => {
      const interval = receiverJob({
        id: "interval",
        schedule: { kind: "every", everyMs: 3_600_000 },
        activeHours: restrictedHours,
        state: { nextRunAtMs: 3_600_000 },
      });
      const at = hour * 3_600_000;
      const open = receiverJob({
        id: "open",
        schedule: { kind: "at", at: new Date(at).toISOString() },
        state: { nextRunAtMs: at },
      });
      const { state, deferSessionEvent } = createState([interval, open]);
      await wake(state, { mode: "next-heartbeat", text: "Deploy finished" });
      expect(deferSessionEvent.mock.calls.map((call) => [call[1].id, call[4]])).toEqual([
        [expected, expected === "open" ? at : interval.state.nextRunAtMs],
      ]);
    },
  );

  it.each([
    ["00:03", undefined, "waiting"],
    ["00:08", undefined, "open"],
    ["00:08", "at", "open"],
    ["00:08", "cron", "repeat"],
    ["00:04", "every", "waiting"],
  ] as const)(
    "selects the notice receiver when the one-shot opens at %s (competing schedule: %s)",
    async (start, competing, expected) => {
      const waiting = receiverJob({
        id: "waiting",
        schedule: oneShot,
        activeHours: { ...restrictedHours, start },
      });
      const at = 300_000;
      const open = receiverJob({
        id: "open",
        schedule: { kind: "at", at: new Date(at).toISOString() },
        state: { nextRunAtMs: at },
      });
      const jobs = [waiting, open];
      if (competing === "at") {
        open.activeHours = { ...restrictedHours, start: "00:06" };
      } else if (competing) {
        jobs.push(
          receiverJob({
            id: "repeat",
            schedule:
              competing === "cron"
                ? { kind: "cron", expr: "2,4 * * * *", tz: "UTC" }
                : { kind: "every", everyMs: 3_600_000, anchorMs: 120_000 },
            activeHours:
              competing === "cron"
                ? { ...restrictedHours, start: "00:04", end: "00:06" }
                : { ...restrictedHours, start: "01:00", end: "02:00" },
            state: { nextRunAtMs: 120_000 },
          }),
        );
      }
      const { state, deferSessionEvent } = createState(jobs);
      await wake(state, { mode: "next-heartbeat", text: "ping" });
      expect(deferSessionEvent.mock.calls.map(([, job]) => job.id)).toEqual([expected]);
    },
  );

  it("rechecks requester authority after resolving the origin route", async () => {
    const { state, enqueueSessionEvent } = createState();
    const entered = createDeferred();
    const release = createDeferred();
    let current = true;
    state.deps.resolveOriginDeliveryContext = async () => {
      entered.resolve();
      await release.promise;
      return undefined;
    };
    const pending = wake(state, {
      mode: "now",
      text: "pending reminder",
      sessionKey: "agent:main:project:notes",
      commitGuard: () => {
        if (!current) {
          throw new Error("requester authority revoked");
        }
      },
    });
    try {
      await awaitGateBeforeSettlement(entered.promise, pending, "Wake skipped route resolution");
      current = false;
      release.resolve();
      await expect(pending).rejects.toThrow("requester authority revoked");
      expect(enqueueSessionEvent).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await pending.catch(() => undefined);
    }
  });
});
