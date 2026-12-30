import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { PluginHookHandlerMap } from "../../plugins/hook-types.js";
import { getPluginInstance } from "../../plugins/plugin-instance-scope.js";
import { createTestPluginRegistry } from "../../plugins/registry-runtime.test-helpers.js";
import { createPluginRecord } from "../../plugins/status.test-helpers.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import {
  createChannelIngressDrain,
  type CreateChannelIngressDrainOptions,
} from "./ingress-drain.js";
import {
  createTestIngressQueue,
  withTempState,
  type IngressDrainTestPayload,
} from "./ingress-drain.test-helpers.js";
import { createIngressFailureReporter } from "./ingress-failure-report.js";
import type { ChannelIngressQueueClaim } from "./ingress-queue.types.js";

afterEach(() => {
  vi.useRealTimers();
  resetGlobalHookRunner();
  closeOpenClawStateDatabaseForTest();
});

function registerObserver(handler: PluginHookHandlerMap["channel_ingress_failed"]) {
  const builder = createTestPluginRegistry();
  const record = createPluginRecord({ id: "ingress-observer", origin: "global" });
  builder.registry.plugins.push(record);
  const api = builder.createApi(record, { config: {} });
  api.on("channel_ingress_failed", handler);
  initializeGlobalHookRunner(builder.registry);
  const instance = expectDefined(getPluginInstance(record), "registered observer");
  onTestFinished(async () => {
    await instance.dispose();
  });
  return instance;
}

function createFailureDrain(
  queue: ReturnType<typeof createTestIngressQueue>,
  dispatchClaimedEvent: CreateChannelIngressDrainOptions<IngressDrainTestPayload>["dispatchClaimedEvent"],
) {
  const notices: string[] = [];
  const drain = createChannelIngressDrain({
    queue,
    retryPolicy: { maxAttempts: 1, deadLetterMinAgeMs: 0 },
    dispatchClaimedEvent,
    onDeadLetter: ({ id }) => {
      notices.push(id);
    },
  });
  const start = async (id: string) => {
    await queue.enqueue(id, { text: "test" });
    expect(await drain.drainOnce()).toEqual({ started: 1 });
  };
  return { drain, notices, start };
}

function claim(): ChannelIngressQueueClaim<unknown> {
  return {
    channelId: "telegram",
    accountId: "account-one",
    queueName: "ingress:telegram:account-one",
    id: "event-one",
    receivedAt: 10,
    updatedAt: 20,
    attempts: 7,
    claim: { token: "private-token", ownerId: "private-owner", claimedAt: 20 },
    get payload() {
      throw new Error("PRIVATE_PAYLOAD_READ");
    },
    get metadata() {
      throw new Error("PRIVATE_METADATA_READ");
    },
  };
}

it("delivers original ingress identity to an actual plugin hook without a fabricated run", async () => {
  const observed: unknown[] = [];
  registerObserver((event, context) => {
    observed.push({ event, context });
  });
  const notify = vi.fn();
  await createIngressFailureReporter(
    notify,
    vi.fn(),
    String,
  )(claim(), { reason: "handler-error", message: "PRIVATE_ERROR", attempt: 8 });
  expect(observed).toEqual([
    {
      event: {
        eventId: "event-one",
        queueName: "ingress:telegram:account-one",
        receivedAt: 10,
        attempts: 8,
      },
      context: { channelId: "telegram", accountId: "account-one" },
    },
  ]);
  expect(JSON.stringify(observed)).not.toContain("PRIVATE_");
  expect(JSON.stringify(observed)).not.toContain("runId");
  expect(notify).toHaveBeenCalledOnce();
});

it("reports only committed failures and preserves the notice when the observer rejects", async () => {
  await withTempState(async (stateDir) => {
    const queue = createTestIngressQueue(stateDir);
    const observed: string[] = [];
    registerObserver(async ({ eventId }) => {
      observed.push(eventId);
      throw new Error("observer unavailable");
    });
    const { drain, notices, start } = createFailureDrain(queue, async (event, lifecycle) => {
      if (event.id === "dropped") {
        await lifecycle.onDropped?.("queue-cap-new");
        return;
      }
      if (event.id === "lost") {
        await queue.release(event);
      }
      throw new Error("delivery failed");
    });
    try {
      for (const id of ["committed", "dropped", "lost"]) {
        await start(id);
        await drain.waitForIdle();
      }
      expect(await queue.listFailed?.()).toContainEqual(
        expect.objectContaining({ id: "dropped", reason: "queue-cap-new" }),
      );
      expect(await queue.listPending()).toMatchObject([{ id: "lost" }]);
      expect(observed).toEqual(["committed"]);
      expect(notices).toEqual(["committed"]);
    } finally {
      drain.dispose();
    }
  });
});

it("notifies the transport immediately even if an observer times out or has closed", async () => {
  vi.useFakeTimers();
  await withTempState(async (stateDir) => {
    const queue = createTestIngressQueue(stateDir);
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const observed: string[] = [];
    const observer = registerObserver(async ({ eventId }) => {
      observed.push(eventId);
      entered.resolve();
      await release.promise;
    });
    const { drain, notices, start } = createFailureDrain(queue, async () => {
      throw new Error("delivery failed");
    });
    try {
      await start("slow");
      await entered.promise;
      expect(await queue.listFailed?.()).toMatchObject([{ id: "slow" }]);
      expect(notices).toEqual(["slow"]);
      const settled = vi.fn();
      const idle = drain.waitForIdle().then(settled);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await idle;
      release.resolve();
      await observer.dispose();

      await start("closed");
      await drain.waitForIdle();
      expect(observed).toEqual(["slow"]);
      expect(notices).toEqual(["slow", "closed"]);
    } finally {
      release.resolve();
      await drain.waitForIdle();
      drain.dispose();
    }
  });
});
