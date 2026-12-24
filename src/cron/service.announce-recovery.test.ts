import { expect, it, vi } from "vitest";
import { PlatformMessageNotDispatchedError } from "../infra/outbound/deliver-types.js";
import { deliverOutboundPayloads } from "../infra/outbound/deliver.js";
import { drainMatrixReconnect } from "../infra/outbound/deliver.queue-integration.test-support.js";
import { registerMatrix } from "../infra/outbound/delivery-completion.shard-test-support.js";
import { loadPendingDeliveries } from "../infra/outbound/delivery-queue.test-helpers.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
} from "../plugins/runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { sendCronAnnouncePayloadStrict } from "./delivery.js";
import { cronJobReadView } from "./job-read-view.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";

it("reports delivery of the latest announcement recovered after the run finished", async () => {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    const registry = captureActivePluginRegistrySnapshot();
    const runStartedAt = Date.now();
    const target = { channel: "matrix", to: "!room:example" };
    const received: string[] = [];
    let offline = true;
    registerMatrix({
      deliveryMode: "direct",
      sendText: async ({ text, onPlatformSendDispatch }) => {
        await onPlatformSendDispatch?.();
        if (offline) {
          throw new PlatformMessageNotDispatchedError("connection refused", { cause: undefined });
        }
        received.push(text);
        return { channel: target.channel, messageId: "recovered" };
      },
    });
    const deps = cronTestDeps({
      storePath: state.path("cron", "jobs.json"),
      nowMs: () => runStartedAt,
      runIsolatedAgentJob: async ({ job, abortSignal, deliveryAttemptFence }) => {
        await expect(
          sendCronAnnouncePayloadStrict({
            deps: {},
            cfg: {},
            agentId: "main",
            jobId: job.id,
            target,
            payload: { text: "scheduled result" },
            abortSignal: abortSignal ?? new AbortController().signal,
            completion: { job, runStartedAt, deliveryAttemptFence },
          }),
        ).rejects.toThrow("connection refused");
        return {
          status: "ok",
          delivered: false,
          deliveryAttempted: true,
          deliveryError: "connection refused",
        };
      },
    });
    const cron = new CronService(deps);
    try {
      vi.stubEnv("OPENCLAW_TEST_FAST", "1");
      await cron.start();
      const job = await cron.add(
        cronTestInput({ delivery: { mode: "announce", ...target }, failureAlert: false }),
      );
      await cron.run(job.id, "force");
      const read = async () => {
        const current = await cron.readJob(job.id);
        if (!current) {
          throw new Error("Missing scheduled job");
        }
        return cronJobReadView(current);
      };
      expect(await read()).toMatchObject({
        lastRunAtMs: runStartedAt,
        lastRunStatus: "ok",
        lastDeliveryStatus: "not-delivered",
        lastDeliveryError: "connection refused",
      });
      expect(received).toEqual([]);
      expect(await loadPendingDeliveries(state.stateDir)).toMatchObject([{ retryCount: 4 }]);

      offline = false;
      await drainMatrixReconnect({ stateDir: state.stateDir, deliver: deliverOutboundPayloads });
      expect(received).toEqual(["scheduled result"]);
      expect(await loadPendingDeliveries(state.stateDir)).toEqual([]);
      expect(await read()).toMatchObject({
        lastRunAtMs: runStartedAt,
        lastRunStatus: "ok",
        lastDelivered: true,
        lastDeliveryStatus: "delivered",
        lastDeliveryError: undefined,
      });
    } finally {
      cron.stop();
      await cron.waitForIdle();
      vi.unstubAllEnvs();
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
});

it.each([
  [30, 30_000],
  [0, undefined],
])("tells delivery how much of a %s-second limit is left", async (timeoutSeconds, limitMs) => {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    let left: number | undefined;
    const cron = new CronService(
      cronTestDeps({
        storePath: state.path("cron", "jobs.json"),
        runIsolatedAgentJob: async ({ deliveryAttemptFence }) => {
          left = deliveryAttemptFence?.remainingTimeoutMs?.();
          return { status: "ok" };
        },
      }),
    );
    try {
      await cron.start();
      const payload = { kind: "agentTurn" as const, message: "Count orders", timeoutSeconds };
      const job = await cron.add(cronTestInput({ payload }));
      await cron.run(job.id, "force");
      if (limitMs === undefined) {
        expect(left).toBeUndefined();
      } else {
        expect(left).toBeGreaterThan(0);
        expect(left).toBeLessThanOrEqual(limitMs);
      }
    } finally {
      cron.stop();
      await cron.waitForIdle();
    }
  });
});
