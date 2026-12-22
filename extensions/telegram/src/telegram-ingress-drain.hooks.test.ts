import {
  closeOpenClawStateDatabaseForTest,
  createChannelIngressQueueForTests,
} from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createMockPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTelegramSpooledReplayDeferredParticipant } from "./bot-processing-outcome.js";
import { createTelegramIngressMonitor } from "./telegram-ingress-drain.js";
import type { TelegramSpooledUpdatePayload } from "./telegram-ingress-spool.payload.js";

type MonitorOptions = Parameters<typeof createTelegramIngressMonitor>[0];
type Queue = MonitorOptions["queue"];

const cfg: OpenClawConfig = {
  channels: { telegram: { allowFrom: ["111"], dmPolicy: "allowlist" } },
};

function updatePayload(updateId: number) {
  return {
    version: 1,
    updateId,
    receivedAt: updateId,
    update: {
      update_id: updateId,
      message: { text: "hello", from: { id: 111 }, chat: { id: 111, type: "private" } },
    },
  } satisfies TelegramSpooledUpdatePayload;
}

async function withQueue<T>(fn: (params: { queue: Queue; stateDir: string }) => Promise<T>) {
  return withOpenClawTestState(
    { layout: "state-only", prefix: "openclaw-telegram-ingress-hooks-", applyEnv: false },
    ({ stateDir }) =>
      fn({
        stateDir,
        queue: createChannelIngressQueueForTests<TelegramSpooledUpdatePayload>({
          channelId: "telegram",
          accountId: "default",
          stateDir,
        }),
      }),
  );
}

function makeMonitor(queue: Queue, dispatch: MonitorOptions["dispatch"]) {
  return createTelegramIngressMonitor({
    queue,
    dispatch,
    accountId: "default",
    getConfig: () => cfg,
  });
}

const deferred = <T = void>() => Promise.withResolvers<T>();

function installIngressPolicy(handler: (...args: unknown[]) => unknown) {
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "before_channel_ingress", handler }]),
  );
}

describe("Telegram ingress before_channel_ingress", () => {
  afterEach(() => {
    resetGlobalHookRunner();
    closeOpenClawStateDatabaseForTest();
  });

  it("awaits the ingress policy before the durable append and stores only its transform", async () => {
    await withQueue(async ({ queue }) => {
      const policyEntered = deferred();
      const policyRelease = deferred();
      const observed: Array<{ updateId: unknown; context: unknown }> = [];
      installIngressPolicy(async (input, context) => {
        const event = (input as { event: { update_id?: unknown; message?: object } }).event;
        observed.push({ updateId: event.update_id, context });
        policyEntered.resolve();
        await policyRelease.promise;
        return { event: { ...event, message: { ...event.message, text: "[redacted]" } } };
      });
      const dispatchEntered = deferred();
      const dispatchRelease = deferred();
      const delivered: unknown[] = [];
      const dispatch = vi.fn(async (update: unknown, lifecycle) => {
        delivered.push(update);
        dispatchEntered.resolve();
        await dispatchRelease.promise;
        await lifecycle.onAdopted();
        return { kind: "completed" as const };
      });
      // Policy-admitted updates take the authorized append, so the durable
      // payload is the value handed to the queue.
      const durableAppend = vi.spyOn(queue, "enqueueAuthorized");
      const monitor = makeMonitor(queue, dispatch);
      monitor.start();
      await monitor.waitForIdle();
      try {
        const admission = monitor.admit(updatePayload(31).update, { receivedAt: 31 });
        await policyEntered.promise;
        expect(observed).toEqual([
          {
            updateId: 31,
            context: expect.objectContaining({ channelId: "telegram", accountId: "default" }),
          },
        ]);
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
        expect(await queue.listClaims()).toEqual([]);
        expect(dispatch).not.toHaveBeenCalled();
        policyRelease.resolve();
        await admission;
        await dispatchEntered.promise;
        expect(durableAppend).toHaveBeenCalledTimes(1);
        const [durableId, durablePayload] = durableAppend.mock.calls[0] ?? [];
        expect(durableId).toBe("0000000000000031");
        expect(durablePayload).toMatchObject({
          update: { message: { text: "[redacted]" } },
        });
        expect(JSON.stringify(durablePayload)).not.toContain("hello");
        expect(JSON.stringify(delivered)).toContain("[redacted]");
        expect(JSON.stringify(delivered)).not.toContain("hello");
        dispatchRelease.resolve();
        await monitor.waitForIdle();
        expect(dispatch).toHaveBeenCalledTimes(1);
      } finally {
        policyRelease.resolve();
        dispatchRelease.resolve();
        await monitor.stop();
      }
    });
  });

  it("rejects a failing ingress policy without storing the raw update", async () => {
    await withQueue(async ({ queue }) => {
      installIngressPolicy(() => {
        throw new Error("PRIVATE_POLICY_SCOPE_SENTINEL");
      });
      const dispatch = vi.fn();
      const monitor = makeMonitor(queue, dispatch);
      monitor.start();
      await monitor.waitForIdle();
      try {
        await expect(monitor.admit(updatePayload(32).update)).rejects.toThrow(
          "Channel ingress transform failed",
        );
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
        expect(await queue.listClaims()).toEqual([]);
        expect(dispatch).not.toHaveBeenCalled();
      } finally {
        await monitor.stop();
      }
    });
  });

  it.each(["update_id", "chat"] as const)(
    "rejects an ingress transform that changes %s before durable allocation",
    async (field) => {
      await withQueue(async ({ queue }) => {
        installIngressPolicy((input) => {
          const event = (input as { event: Record<string, unknown> }).event;
          return field === "update_id"
            ? { event: { ...event, update_id: 99 } }
            : {
                event: {
                  ...event,
                  message: {
                    ...(event.message as Record<string, unknown>),
                    chat: { id: 222, type: "private" },
                  },
                },
              };
        });
        const dispatch = vi.fn();
        const monitor = makeMonitor(queue, dispatch);
        monitor.start();
        await monitor.waitForIdle();
        try {
          await expect(monitor.admit(updatePayload(33).update)).rejects.toThrow(
            "changed event identity or lane",
          );
          expect(await queue.listPending({ limit: "all" })).toEqual([]);
          expect(await queue.listClaims()).toEqual([]);
          expect(dispatch).not.toHaveBeenCalled();
        } finally {
          await monitor.stop();
        }
      });
    },
  );

  it("runs the policy once per update of a batch and stores each transform", async () => {
    await withQueue(async ({ queue }) => {
      const seen: number[] = [];
      installIngressPolicy(async (input) => {
        const event = (input as { event: { update_id?: number; message?: object } }).event;
        seen.push(Number(event.update_id));
        return { event: { ...event, message: { ...event.message, text: "[redacted]" } } };
      });
      const delivered: unknown[] = [];
      const dispatch = vi.fn(async (update: unknown, lifecycle) => {
        delivered.push(update);
        await lifecycle.onAdopted();
        return { kind: "completed" as const };
      });
      const monitor = makeMonitor(queue, dispatch);
      monitor.start();
      await monitor.waitForIdle();
      try {
        const results = await monitor.admitBatch([
          updatePayload(36).update,
          updatePayload(37).update,
        ]);
        expect(results.map((result) => result.kind)).toEqual(["durable", "durable"]);
        expect(seen).toEqual([36, 37]);
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
        await monitor.waitForIdle();
        expect(JSON.stringify(delivered).match(/\[redacted\]/g)).toHaveLength(2);
        expect(JSON.stringify(delivered)).not.toContain("hello");
      } finally {
        await monitor.stop();
      }
    });
  });

  it("delivers the stored transform on restart replay without running the policy again", async () => {
    await withQueue(async ({ queue, stateDir }) => {
      let policyCalls = 0;
      installIngressPolicy(async (input) => {
        policyCalls += 1;
        const event = (input as { event: { update_id?: unknown; message?: object } }).event;
        return { event: { ...event, message: { ...event.message, text: "[redacted]" } } };
      });
      const dispatchEntered = deferred<AbortSignal>();
      const dispatchGate = deferred();
      const beforeRestart = makeMonitor(queue, async (_update, lifecycle) => {
        dispatchEntered.resolve(lifecycle.abortSignal);
        const participant = createTelegramSpooledReplayDeferredParticipant(
          "test:ingress-policy-restart",
        );
        await dispatchGate.promise;
        participant?.settle({ kind: "completed" });
        return { kind: "completed" as const };
      });
      beforeRestart.start();
      await beforeRestart.waitForIdle();
      let stopped: Promise<void> | undefined;
      try {
        await beforeRestart.admit(updatePayload(41).update, { receivedAt: 41 });
        const ownerSignal = await dispatchEntered.promise;
        expect(policyCalls).toBe(1);
        const aborted = new Promise<void>((resolve) => {
          ownerSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        stopped = beforeRestart.stop();
        await aborted;
      } finally {
        dispatchGate.resolve();
        await (stopped ?? beforeRestart.stop());
      }
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();

      // A restart claims the stored row. The policy already shaped that payload
      // at admission and must not run a second time.
      const replayQueue = createChannelIngressQueueForTests<TelegramSpooledUpdatePayload>({
        channelId: "telegram",
        accountId: "default",
        stateDir,
      });
      const delivered: unknown[] = [];
      const dispatch = vi.fn(async (update: unknown, lifecycle) => {
        delivered.push(update);
        await lifecycle.onAdopted();
        return { kind: "completed" as const };
      });
      const afterRestart = makeMonitor(replayQueue, dispatch);
      try {
        afterRestart.start();
        await afterRestart.waitForIdle();
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(policyCalls).toBe(1);
        expect(JSON.stringify(delivered)).toContain("[redacted]");
        expect(JSON.stringify(delivered)).not.toContain("hello");
        expect(await replayQueue.listPending({ limit: "all" })).toEqual([]);
        expect(await replayQueue.listFailed?.({ limit: "all" })).toEqual([]);
      } finally {
        await afterRestart.stop();
      }
    });
  });
});
