import { expect, it, vi } from "vitest";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import * as clocks from "../test-utils/gateway-scheduler-clock.js";
import { CronHostRefusalError } from "./host-refusal.js";
import { unadmittedScheduledOccurrence } from "./scheduled-occurrence.js";
import { cronTestDeps, cronTestJob } from "./service.fixture-builders.test-support.js";
import {
  createCronServiceWithStateForTest,
  setupCronServiceSuite,
} from "./service.test-harness.js";
import { waitForCronRunQueue } from "./service/run-queue.js";
import { onTimer } from "./service/timer.test-support.js";
import { loadCronStore, saveCronStore } from "./store.js";
import type { CronStoredJob } from "./types.js";

const { makeStorePath } = setupCronServiceSuite({ fakeTimers: false });

it.each(["guest", "command"] as const)(
  "retries a %s automation without a message while the Gateway is not ready",
  async (kind) => {
    const { storePath } = await makeStorePath();
    const clock = clocks.createGatewaySchedulerClock(Date.now());
    const dueAt = clock.clock.now() + 1_000;
    const job: CronStoredJob = {
      ...cronTestJob({
        id: kind,
        agentId: "main",
        schedule: { kind: "every", everyMs: 3_600_000, anchorMs: dueAt },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload:
          kind === "guest"
            ? { kind: "agentTurn", message: "Review" }
            : { kind: "command", argv: ["echo", "tick"] },
        delivery: { mode: "announce", channel: "telegram", to: "123" },
        state: { nextRunAtMs: dueAt },
      }),
      ...(kind === "guest"
        ? {
            guestLimit: {
              kind: "send" as const,
              profileId: "guest",
              sessionKey: "agent:main:invited",
              tools: ["read"],
              permission: "read-only" as const,
              source: {
                agentId: "main",
                sessionId: "session",
                lifecycleRevision: null,
                creatorProfileId: "owner",
                root: "/workspace",
              },
            },
          }
        : {}),
    };
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    let ready = false;
    let attempts = 0;
    const admit = () => {
      attempts++;
      if (!ready) {
        throw new GatewayOperatorAccessUnavailableError();
      }
    };
    const run = vi.fn(async () => ({ status: "ok" as const, delivered: true }));
    const sendCronFailureAlert = vi.fn(async () => {});
    const { cron, state } = createCronServiceWithStateForTest({
      ...cronTestDeps({ storePath }),
      scheduler: clocks.createTestGatewayScheduler(clock.clock),
      nowMs: () => clock.clock.now(),
      defaultAgentId: "main",
      cronConfig: { failureAlert: { enabled: true, after: 1 } },
      sendCronFailureAlert,
      admitScheduledOccurrence: async () => ({
        ...unadmittedScheduledOccurrence("fixture"),
        admitGuest: async () => {
          admit();
          return undefined;
        },
      }),
      runIsolatedAgentJob: run,
      runCommandJob: async () => {
        try {
          admit();
        } catch (error) {
          throw new CronHostRefusalError(error);
        }
        return await run();
      },
    });
    const saved = async () => (await loadCronStore(storePath)).jobs[0];
    try {
      await cron.start();
      await clock.advanceBy(1_000);
      await onTimer(state);
      await waitForCronRunQueue(state);
      expect(attempts).toBe(1);
      expect(run).not.toHaveBeenCalled();
      expect(await saved()).toMatchObject({ enabled: true, state: { lastRunStatus: "error" } });
      expect(sendCronFailureAlert).not.toHaveBeenCalled();

      ready = true;
      await clock.advanceBy(60_000);
      await onTimer(state);
      await waitForCronRunQueue(state);
      expect(attempts).toBe(2);
      expect(run).toHaveBeenCalledTimes(1);
      expect(await saved()).toMatchObject({ enabled: true, state: { lastRunStatus: "ok" } });
      expect(sendCronFailureAlert).not.toHaveBeenCalled();
    } finally {
      cron.stop();
    }
  },
);
