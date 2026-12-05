import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChannelMessageAdapterFromOutbound } from "../channels/message/outbound-bridge.js";
import type { ChannelOutboundAdapter } from "../channels/plugins/types.public.js";
import { PlatformMessageNotDispatchedError } from "../infra/outbound/deliver-types.js";
import {
  installDeliveryQueueTmpDirHooks,
  loadPendingDeliveries,
} from "../infra/outbound/delivery-queue.test-helpers.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import { sendCronAnnouncePayloadStrict } from "./delivery.js";
import { makeJob } from "./isolated-agent.test-harness.js";

// Telegram received the request, then the socket closed before its response arrived.
function connectionResetAfterWrite() {
  return Object.assign(new Error("Network request for 'sendMessage' failed!"), {
    cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
  });
}

describe("automation results after an ambiguous transport failure", () => {
  const fixtures = installDeliveryQueueTmpDirHooks();
  beforeEach(() => {
    onDeliveryReceipt.mockClear();
    vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
  });
  afterEach(() => {
    closeOpenClawAgentDatabasesForTest();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  function register(cutOffSends = 1, sendError: () => Error = connectionResetAfterWrite) {
    const visible: string[] = [];
    let attempts = 0;
    const outbound: ChannelOutboundAdapter = {
      deliveryMode: "direct",
      sendText: async ({ text, onPlatformSendDispatch }) => {
        await onPlatformSendDispatch?.();
        if (attempts++ < cutOffSends) {
          throw sendError();
        }
        visible.push(text);
        return { channel: "matrix", messageId: `sent-${attempts}` };
      },
    };
    const message = createChannelMessageAdapterFromOutbound({ id: "matrix", outbound });
    const plugin = { ...createOutboundTestPlugin({ id: "matrix", outbound }), message };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
    return { visible, attempts: () => attempts };
  }

  const job = makeJob({ kind: "agentTurn", message: "Summarize the overnight backups" });
  const onDeliveryReceipt = vi.fn();
  const send = (completion: boolean) =>
    sendCronAnnouncePayloadStrict({
      deps: {},
      cfg: {},
      agentId: "main",
      jobId: job.id,
      target: { channel: "matrix", to: "!room:example" },
      payload: { text: "Backups finished: 3 of 3 hosts, 41 GB." },
      abortSignal: new AbortController().signal,
      onDeliveryReceipt,
      ...(completion
        ? { completion: { job, runStartedAt: 1000, deliveryAttemptFence: null } }
        : {}),
    });

  // Runs the work while skipping its retry backoff and receipt polling.
  async function withoutWaiting<T>(work: Promise<T>): Promise<T> {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const pending = Symbol("pending");
    for (let step = 0; step < 60; step++) {
      if ((await Promise.race([work, Promise.resolve(pending)])) !== pending) {
        break;
      }
      await vi.advanceTimersByTimeAsync(1_000);
    }
    return await work;
  }

  // An uncertain send may already have reached the chat: the result goes out once and the
  // caller reports it as unknown, for run results and failure alerts alike.
  it.each([
    ["an automation result", true],
    ["a failure alert", false],
  ] as const)("does not resend %s whose send may have arrived", async (_name, completion) => {
    const channel = register();
    await expect(withoutWaiting(send(completion))).rejects.toThrow(
      "Network request for 'sendMessage' failed!",
    );
    expect(channel.attempts()).toBe(1);
    expect(onDeliveryReceipt).not.toHaveBeenCalled();
  });

  it("keeps every retry of a send that provably never left", async () => {
    const channel = register(
      3,
      () => new PlatformMessageNotDispatchedError("connect ECONNREFUSED", { cause: undefined }),
    );
    const result = await withoutWaiting(send(true));
    expect(result.status).toBe("sent");
    expect(channel.attempts()).toBe(4);
    expect(channel.visible).toEqual(["[job-1]\nBackups finished: 3 of 3 hosts, 41 GB."]);
    expect(onDeliveryReceipt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ messageId: "sent-4" }),
    );
    expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
  });
});
