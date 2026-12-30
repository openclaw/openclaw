import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import {
  createTelegramDelivery,
  setupFailureAlertSuite,
} from "../cron/service.failure-alert.test-helpers.js";

const mocks = vi.hoisted(() => ({
  enqueueSessionEventForHost: vi.fn(),
  captureCronJobTurnTarget: vi.fn(async () => ({ target: {}, release: () => {} })),
  withTimeout: vi.fn(async (promise: Promise<unknown>, _timeoutMs: number) => await promise),
}));

vi.mock("../auto-reply/reply/session-event-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/session-event-handoff.js")>()),
  enqueueSessionEventForHost: mocks.enqueueSessionEventForHost,
}));

vi.mock("./cron-job-turn-target.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cron-job-turn-target.js")>()),
  captureCronJobTurnTarget: mocks.captureCronJobTurnTarget,
}));

vi.mock("../infra/fs-safe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/fs-safe.js")>()),
  withTimeout: mocks.withTimeout,
}));

import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { createGatewayCronFailureRepair } from "./server-cron-notifications.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";

async function runRepairAndCaptureBudget(opts: { elapsed: number; wall: number }) {
  let monotonicNow = 1_700_000_000_000;
  vi.spyOn(performance, "now").mockImplementation(() => monotonicNow);
  vi.setSystemTime(monotonicNow);

  const accepted = createDeferred<{ ok: true }>();
  mocks.enqueueSessionEventForHost.mockReturnValue({
    accepted: accepted.promise,
    settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: false }),
    cancel: () => true,
  });
  const context = {
    cron: { getJob: () => makeCronJob({}) },
  } as unknown as GatewayRequestContext;

  const repair = createGatewayCronFailureRepair({}, () => context);
  const runPromise = repair.runCronFailureRepair({
    jobId: "job-1",
    repairId: "repair-1",
    timeoutMs: 30_000,
    agentId: "main",
    sessionKey: "agent:main:owner",
    message: "repair the failing cron",
  });

  await vi.waitFor(() => expect(mocks.enqueueSessionEventForHost).toHaveBeenCalledTimes(1));
  monotonicNow += opts.elapsed;
  vi.setSystemTime(opts.wall);

  accepted.resolve({ ok: true });
  await runPromise;

  expect(mocks.withTimeout).toHaveBeenCalledTimes(1);
  return mocks.withTimeout.mock.calls[0]?.[1];
}

beforeEach(() => {
  resetGatewayWorkAdmission();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetGatewayWorkAdmission();
});

it.each([
  {
    name: "does not inflate the remaining budget when the wall clock rolls back",
    elapsed: 10,
    wall: 1_699_995_000_000,
  },
  {
    name: "does not collapse a healthy repair when the wall clock jumps forward",
    elapsed: 5,
    wall: 1_700_060_000_000,
  },
])("$name", async ({ elapsed, wall }) => {
  const budget = await runRepairAndCaptureBudget({ elapsed, wall });
  expect(budget).toBe(30_000 - elapsed);
});

it.each([
  { delivered: true, changed: false, told: 1 },
  { delivered: true, changed: true, told: 0 },
  { delivered: false, changed: false, told: 0 },
  { delivered: false, answerConfirmed: true as const, changed: false, told: 1 },
  { delivered: false, answerConfirmed: true as const, changed: true, told: 0 },
])("reports whether the repair left it to the owner", async ({ changed, told, ...reply }) => {
  const job = (message: string) => makeCronJob({ payload: { kind: "agentTurn", message } });
  let current = job("Old format");
  mocks.enqueueSessionEventForHost.mockReturnValue({
    accepted: Promise.resolve({ ok: true }),
    settled: Promise.resolve().then(async () => {
      await Promise.resolve();
      if (changed) {
        current = job("New format");
      }
      return { status: "completed", executionStarted: true, ...reply };
    }),
    cancel: () => true,
  });
  const context = { cron: { getJob: () => current } } as unknown as GatewayRequestContext;
  const onOwnerTold = vi.fn();
  await createGatewayCronFailureRepair({}, () => context).runCronFailureRepair({
    jobId: "job-1",
    repairId: "repair-1",
    onOwnerTold,
    timeoutMs: 30_000,
    agentId: "main",
    sessionKey: "agent:main:owner",
    message: "repair the failing cron",
  });
  expect(onOwnerTold).toHaveBeenCalledTimes(told);
});

it("hands the notice back when the owner turn failed before replying", async () => {
  mocks.enqueueSessionEventForHost.mockReturnValue({
    accepted: Promise.resolve({ ok: true }),
    settled: Promise.resolve({ status: "failed", executionStarted: true, delivered: false }),
    cancel: () => true,
  });
  const context = { cron: { getJob: () => makeCronJob({}) } } as unknown as GatewayRequestContext;
  const repair = createGatewayCronFailureRepair({}, () => context);
  const onAccepted = vi.fn();
  await expect(
    repair.runCronFailureRepair({
      jobId: "job-1",
      repairId: "repair-1",
      onAccepted,
      timeoutMs: 30_000,
      agentId: "main",
      sessionKey: "agent:main:owner",
      message: "repair the failing cron",
    }),
  ).rejects.toThrow("Cron failure repair did not run: failed");
  expect(onAccepted).toHaveBeenCalledOnce();
});

describe("alert after a failed repair turn", () => {
  const { withFailureAlertCron } = setupFailureAlertSuite();

  it.each([
    { answerConfirmed: undefined, alerts: 1 },
    { answerConfirmed: true as const, alerts: 0 },
  ])(
    "sends $alerts alerts when the answer was confirmed: $answerConfirmed",
    ({ alerts, ...reply }) =>
      withFailureAlertCron({}, async (f) => {
        const context = { cron: f.cron } as unknown as GatewayRequestContext;
        const { runCronFailureRepair } = createGatewayCronFailureRepair({}, () => context);
        f.runCronFailureRepair.mockImplementation(runCronFailureRepair);
        mocks.enqueueSessionEventForHost.mockReturnValue({
          accepted: Promise.resolve({ ok: true }),
          settled: Promise.resolve({
            status: "failed",
            executionStarted: true,
            delivered: false,
            ...reply,
          }),
          cancel: () => true,
        });
        const job = await f.addJob("daily report", {
          delivery: createTelegramDelivery(),
          owner: { agentId: "main", sessionKey: "agent:main:main" },
          failureAlert: { cooldownMs: 0 },
        });
        await f.cron.run(job.id, "force");
        await vi.waitFor(() => expect(f.runCronFailureRepair).toHaveBeenCalledOnce());
        await Promise.allSettled(f.runCronFailureRepair.mock.results.map(({ value }) => value));
        await vi.waitFor(() =>
          expect(f.cron.getJob(job.id)?.state.lastFailureNotificationId).toBeDefined(),
        );
        await vi.advanceTimersByTimeAsync(100);
        expect(f.sendCronFailureAlert).toHaveBeenCalledTimes(alerts);
      }),
  );
});
