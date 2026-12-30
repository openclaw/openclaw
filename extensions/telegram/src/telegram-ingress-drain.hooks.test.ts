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
  channels: { telegram: { allowFrom: ["111"], dmPolicy: "allowlist", beforeChannelIngress: true } },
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

function makeMonitor(
  queue: Queue,
  dispatch: MonitorOptions["dispatch"],
  getConfig: MonitorOptions["getConfig"] = () => cfg,
) {
  return createTelegramIngressMonitor({
    queue,
    dispatch,
    accountId: "default",
    getConfig,
  });
}

async function withStartedMonitor(
  monitor: ReturnType<typeof makeMonitor>,
  run: () => Promise<void>,
) {
  monitor.start();
  try {
    await monitor.waitForIdle();
    await run();
  } finally {
    await monitor.stop();
  }
}

function recordDispatch() {
  return vi.fn<MonitorOptions["dispatch"]>(async (_update, lifecycle) => {
    await lifecycle.onAdopted();
    return { kind: "completed" };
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

  it("refuses a failing ingress policy for that update and stores nothing from it", async () => {
    await withQueue(async ({ queue }) => {
      installIngressPolicy(() => {
        throw new Error("PRIVATE_POLICY_SCOPE_SENTINEL");
      });
      const dispatch = vi.fn();
      const monitor = makeMonitor(queue, dispatch);
      monitor.start();
      await monitor.waitForIdle();
      try {
        await expect(monitor.admit(updatePayload(32).update)).resolves.toMatchObject({
          kind: "refused",
        });
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
        expect(await queue.listClaims()).toEqual([]);
        expect(dispatch).not.toHaveBeenCalled();
      } finally {
        await monitor.stop();
      }
    });
  });

  it("refuses an ingress transform that changes update_id before durable allocation", async () => {
    await withQueue(async ({ queue }) => {
      installIngressPolicy((input) => {
        const event = (input as { event: Record<string, unknown> }).event;
        return { event: { ...event, update_id: 99 } };
      });
      const monitor = makeMonitor(queue, vi.fn());
      await withStartedMonitor(monitor, async () => {
        await expect(monitor.admit(updatePayload(33).update)).resolves.toMatchObject({
          kind: "refused",
        });
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
      });
    });
  });

  it("keeps admitting the rest of a polling batch when the policy refuses one update", async () => {
    await withQueue(async ({ queue }) => {
      const policy = vi.fn((input: unknown) => {
        const event = (input as { event: { update_id: number } }).event;
        if (event.update_id === 52) {
          throw new Error("PRIVATE_POLICY_SCOPE_SENTINEL");
        }
        if (event.update_id === 53) {
          return { event: { message: { text: "PRIVATE_REPLACEMENT_SENTINEL" } } };
        }
        return undefined;
      });
      installIngressPolicy(policy);
      const dispatch = recordDispatch();
      const log: string[] = [];
      const monitor = createTelegramIngressMonitor({
        queue,
        dispatch,
        accountId: "default",
        getConfig: () => cfg,
        onLog: (line) => log.push(line),
      });
      monitor.start();
      await monitor.waitForIdle();
      try {
        const results = await monitor.admitBatch([
          updatePayload(51).update,
          updatePayload(52).update,
          updatePayload(53).update,
          updatePayload(54).update,
        ]);
        expect(results.map((result) => result.kind)).toEqual([
          "durable",
          "refused",
          "refused",
          "durable",
        ]);
        expect(policy).toHaveBeenCalledTimes(4);
        const notices = log.filter((line) => line.includes("before_channel_ingress"));
        expect(notices).toEqual([
          expect.stringContaining("(policy)"),
          expect.stringContaining("(invalid-replacement)"),
        ]);
        for (const line of notices) {
          expect(line).toContain("Check the receiving account");
          expect(line).not.toMatch(/PRIVATE|SENTINEL|hello|111|52|53/);
        }
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
        await monitor.waitForIdle();
      } finally {
        await monitor.stop();
      }
    });
  });

  it("does not run the policy again when Telegram redelivers a stored update", async () => {
    await withQueue(async ({ queue }) => {
      const policy = vi.fn(() => undefined);
      installIngressPolicy(policy);
      const dispatchGate = deferred();
      const dispatch = vi.fn(async (_update: unknown, lifecycle) => {
        await dispatchGate.promise;
        await lifecycle.onAdopted();
        return { kind: "completed" as const };
      });
      const monitor = makeMonitor(queue, dispatch);
      monitor.start();
      await monitor.waitForIdle();
      try {
        await monitor.admit(updatePayload(71).update, { receivedAt: 71 });
        const redelivered = await monitor.admit(updatePayload(71).update, { receivedAt: 72 });
        expect(policy).toHaveBeenCalledTimes(1);
        expect(redelivered).toMatchObject({ kind: "durable", queueResult: { duplicate: true } });
        dispatchGate.resolve();
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
        await monitor.waitForIdle();
      } finally {
        dispatchGate.resolve();
        await monitor.stop();
      }
    });
  });

  it("does not invoke a registered policy by default and stores the update unchanged", async () => {
    await withQueue(async ({ queue }) => {
      const policy = vi.fn();
      installIngressPolicy(policy);
      const dispatch = recordDispatch();
      const monitor = makeMonitor(queue, dispatch, () => ({}));
      const { update } = updatePayload(34);
      await withStartedMonitor(monitor, async () => {
        expect(await monitor.admit(update)).toMatchObject({ kind: "durable" });
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
        expect(dispatch.mock.calls[0]?.[0]).toEqual(update);
        expect(policy).not.toHaveBeenCalled();
      });
    });
  });

  it("restores provider identities while preserving other policy changes", async () => {
    await withQueue(async ({ queue }) => {
      const { message } = updatePayload(34).update;
      const { from, ...channelPost } = message;
      const updates = [
        updatePayload(34).update,
        { update_id: 35, callback_query: { id: "callback-35", from, message, data: "choice" } },
        { update_id: 36, channel_post: channelPost },
      ];
      const otherSender = { id: 222 };
      installIngressPolicy((input) => {
        const event = (input as { event: (typeof updates)[number] }).event;
        if ("message" in event) {
          return {
            event: {
              ...event,
              message: {
                ...event.message,
                from: otherSender,
                chat: { ...message.chat, id: 222 },
                text: "[redacted]",
              },
            },
          };
        }
        if ("callback_query" in event) {
          return {
            event: { ...event, callback_query: { ...event.callback_query, from: otherSender } },
          };
        }
        return { event: { ...event, channel_post: { ...event.channel_post, from: otherSender } } };
      });
      const durableAppend = vi.spyOn(queue, "enqueueBatchAuthorized");
      const monitor = makeMonitor(queue, recordDispatch());
      await withStartedMonitor(monitor, async () => {
        await monitor.admitBatch(updates);
        expect(durableAppend.mock.calls[0]?.[0].map(({ payload }) => payload.update)).toEqual([
          { update_id: 34, message: { ...message, text: "[redacted]" } },
          updates[1],
          updates[2],
        ]);
      });
    });
  });

  it("reads the named account opt-in again on each admission without inheriting it", async () => {
    await withQueue(async ({ queue }) => {
      const policy = vi.fn();
      installIngressPolicy(policy);
      let account: NonNullable<NonNullable<OpenClawConfig["channels"]>["telegram"]>["accounts"] = {
        named: { beforeChannelIngress: true },
      };
      const monitor = createTelegramIngressMonitor({
        queue,
        dispatch: recordDispatch(),
        accountId: "named",
        getConfig: () => ({
          channels: { telegram: { beforeChannelIngress: true, accounts: account } },
        }),
      });
      await withStartedMonitor(monitor, async () => {
        await monitor.admit(updatePayload(34).update);
        expect(policy).toHaveBeenCalledTimes(1);
        account = { named: {} };
        await monitor.admit(updatePayload(35).update);
        expect(policy).toHaveBeenCalledTimes(1);
      });
    });
  });

  it("does not give a binding-named account the root opt-in when the accounts map is empty", async () => {
    await withQueue(async ({ queue }) => {
      const policy = vi.fn();
      installIngressPolicy(policy);
      const monitor = createTelegramIngressMonitor({
        queue,
        dispatch: recordDispatch(),
        accountId: "ops",
        getConfig: () => ({
          bindings: [{ match: { channel: "telegram", accountId: "ops" }, agentId: "ops" }],
          channels: { telegram: { botToken: "1:test", beforeChannelIngress: true } },
        }),
      });
      await withStartedMonitor(monitor, async () => {
        expect(await monitor.admit(updatePayload(63).update)).toMatchObject({ kind: "durable" });
        expect(policy).not.toHaveBeenCalled();
      });
    });
  });

  it("keeps the root opt-in for the implicit default account when another named account exists", async () => {
    await withQueue(async ({ queue }) => {
      const policy = vi.fn();
      installIngressPolicy(policy);
      const monitor = createTelegramIngressMonitor({
        queue,
        dispatch: recordDispatch(),
        accountId: "default",
        getConfig: () => ({
          channels: { telegram: { beforeChannelIngress: true, accounts: { named: {} } } },
        }),
      });
      await withStartedMonitor(monitor, async () => {
        await monitor.admit(updatePayload(64).update);
        expect(policy).toHaveBeenCalledTimes(1);
      });
    });
  });

  it("restores omitted and malformed provider identity, including channel_post sender_chat", async () => {
    await withQueue(async ({ queue }) => {
      const channel = { id: -10055, type: "channel", title: "Ops" };
      const channelPost = {
        message_id: 55,
        chat: channel,
        sender_chat: channel,
        text: "secret-post",
      };
      installIngressPolicy((input) => {
        const event = (input as { event: Record<string, unknown> }).event;
        if ("channel_post" in event) {
          return {
            event: {
              ...event,
              channel_post: { message_id: 55, chat: channel, from: 55, text: "[redacted]" },
            },
          };
        }
        const message = event.message as Record<string, unknown>;
        return {
          event: { ...event, message: { ...message, from: 111, chat: null, text: "[redacted]" } },
        };
      });
      const durableAppend = vi.spyOn(queue, "enqueueBatchAuthorized");
      const monitor = makeMonitor(queue, recordDispatch());
      await withStartedMonitor(monitor, async () => {
        await monitor.admitBatch([
          updatePayload(61).update,
          { update_id: 62, channel_post: channelPost },
        ]);
        expect(durableAppend.mock.calls[0]?.[0].map(({ payload }) => payload.update)).toEqual([
          { update_id: 61, message: { ...updatePayload(61).update.message, text: "[redacted]" } },
          { update_id: 62, channel_post: { ...channelPost, text: "[redacted]" } },
        ]);
      });
    });
  });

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
