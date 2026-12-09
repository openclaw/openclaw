import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChannelMessageAdapterFromOutbound } from "../channels/message/outbound-bridge.js";
import type { ChannelOutboundAdapter } from "../channels/plugins/types.public.js";
import { PlatformMessageNotDispatchedError } from "../infra/outbound/deliver-types.js";
import { deliverOutboundPayloadsInternal } from "../infra/outbound/deliver.js";
import { recoverPendingDeliveries } from "../infra/outbound/delivery-queue-recovery.js";
import {
  installDeliveryQueueTmpDirHooks,
  loadPendingDeliveries,
} from "../infra/outbound/delivery-queue.test-helpers.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import type { CronCompletionDeliveryFence } from "./delivery-attempt-fence.js";
import { sendCronAnnouncePayloadStrict } from "./delivery.js";
import { makeJob } from "./isolated-agent.test-harness.js";
import { cronTestDeps } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { loadCronStore, saveCronStore } from "./store.js";
import { readCronRunRecordsInDatabase } from "./store/run-history.kernel.js";
import {
  claimCronRunReceiptForTest,
  finishCronRunReceiptAsync,
} from "./store/run-receipt-store.test-support.js";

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

  function register(
    cutOffSends = 1,
    sendError: () => Error = connectionResetAfterWrite,
    incomplete = false,
  ) {
    const visible: string[] = [];
    let attempts = 0;
    const outbound: ChannelOutboundAdapter = {
      deliveryMode: "direct",
      sendText: async ({ text, onPlatformSendDispatch, onDeliveryResult }) => {
        await onPlatformSendDispatch?.();
        if (attempts++ < cutOffSends) {
          throw sendError();
        }
        visible.push(text);
        const result = { channel: "matrix", messageId: `sent-${attempts}` };
        if (incomplete) {
          await onDeliveryResult?.(result);
          return { channel: "matrix", messageId: "" };
        }
        return result;
      },
    };
    const message = createChannelMessageAdapterFromOutbound({ id: "matrix", outbound });
    const plugin = { ...createOutboundTestPlugin({ id: "matrix", outbound }), message };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
    return { visible, attempts: () => attempts };
  }

  const job = makeJob({ kind: "agentTurn", message: "Summarize the overnight backups" });
  const onDeliveryReceipt = vi.fn();
  const send = (
    completion: boolean,
    deliveryAttemptFence: CronCompletionDeliveryFence | null = null,
    abortSignal = new AbortController().signal,
  ) =>
    sendCronAnnouncePayloadStrict({
      deps: {},
      cfg: {},
      agentId: "main",
      jobId: job.id,
      target: { channel: "matrix", to: "!room:example" },
      payload: { text: "Backups finished: 3 of 3 hosts, 41 GB." },
      abortSignal,
      onDeliveryReceipt,
      ...(completion
        ? {
            completion: {
              job,
              runStartedAt:
                deliveryAttemptFence?.standingGrantAuthority?.handle.startedAtMs ??
                job.state.lastRunAtMs ??
                1000,
              deliveryAttemptFence,
            },
          }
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
    expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
    expect(onDeliveryReceipt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ messageId: "sent-4" }),
    );
    expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
  });

  it.each([
    "matching",
    "newer",
    "removed",
    "incomplete",
    "cancelled",
    "ack-before-startup",
    "startup-before-ack",
    "incomplete-before-startup",
  ] as const)("settles recovered delivery only for its own live run: %s", async (current) => {
    const storePath = path.join(fixtures.tmpDir(), "cron", "jobs.json");
    const startedAt = Date.now();
    const startup = current.includes("startup");
    const ackFirst = current.endsWith("before-startup");
    const incomplete = current.startsWith("incomplete");
    job.agentId = "main";
    job.enabled = false;
    job.delivery = { mode: "announce", channel: "matrix", to: "!room:example" };
    job.state = {
      lastRunAtMs: startedAt,
      lastRunStatus: "error",
      lastStatus: "error",
      lastError: "cron: job interrupted by gateway restart",
      lastDelivered: false,
      lastDeliveryStatus: "unknown",
      lastDeliveryError: "cron: job interrupted by gateway restart",
    };
    if (startup) {
      job.state = { runningAtMs: startedAt };
    }
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    const handle = claimCronRunReceiptForTest(storePath, job, startedAt);
    if (startup) {
      job.state.runningReceiptId = handle.receiptId;
      await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
    }
    const fence: CronCompletionDeliveryFence = {
      assertCurrent() {},
      async beforeAttempt() {},
      standingGrantAuthority: {
        context: captureOpenClawStateWorkerContext(),
        handle,
        assertCurrent() {},
      },
    };
    const controller = new AbortController();
    const channel = register(
      4,
      () => {
        const error = new PlatformMessageNotDispatchedError("connect ECONNREFUSED", {
          cause: undefined,
        });
        if (current === "cancelled") {
          controller.abort(error);
        }
        return error;
      },
      incomplete,
    );
    await expect(withoutWaiting(send(true, fence, controller.signal))).rejects.toThrow(
      "connect ECONNREFUSED",
    );
    if (!startup) {
      await finishCronRunReceiptAsync({
        handle,
        status: "interrupted",
        finishedAtMs: startedAt + 1,
        error: "cron: job interrupted by gateway restart",
      });
    }
    if (current === "newer") {
      job.state.lastRunAtMs = startedAt + 1000;
      job.state.lastDeliveryError = "newer run failed";
      await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
    } else if (current === "removed") {
      await saveCronStore(storePath, { version: 1, jobs: [] });
    }
    const cron = new CronService(cronTestDeps({ storePath }));
    if (!ackFirst) {
      await cron.start();
    }
    try {
      const before = ackFirst ? undefined : await cron.readJob(job.id);
      vi.setSystemTime(Date.now() + 600_001);
      const recovered = await recoverPendingDeliveries({
        cfg: {},
        stateDir: fixtures.tmpDir(),
        deliver: deliverOutboundPayloadsInternal,
        log: { info() {}, warn() {}, error() {} },
      });
      expect(recovered.recovered).toBe(current === "cancelled" ? 0 : 1);
      expect(channel.visible).toEqual(
        current === "cancelled" ? [] : ["Backups finished: 3 of 3 hosts, 41 GB."],
      );
      expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
      if (ackFirst) {
        await cron.start();
      }
      const after = await cron.readJob(job.id);
      if (current === "matching" || (startup && !incomplete)) {
        expect(after?.state).toMatchObject({
          lastRunAtMs: startedAt,
          lastRunStatus: "error",
          lastError: "cron: job interrupted by gateway restart",
          lastDelivered: true,
          lastDeliveryStatus: "delivered",
        });
        expect(after?.enabled).toBe(false);
        expect(after?.state.lastDeliveryError).toBeUndefined();
        expect((await loadCronStore(storePath)).jobs[0]?.state).toEqual(after?.state);
      } else if (startup) {
        expect(after?.state).toMatchObject({ lastDelivered: false, lastDeliveryStatus: "unknown" });
      } else {
        expect(after).toEqual(before);
      }
      if (startup) {
        const history = readCronRunRecordsInDatabase(openOpenClawStateDatabase().db, job.id);
        expect(history).toHaveLength(1);
        expect(history[0]).toMatchObject({
          status: "failed",
          error: "cron: job interrupted by gateway restart",
        });
        expect(history[0]?.detail).toMatchObject({ delivered: false, deliveryStatus: "unknown" });
      }
    } finally {
      cron.stop();
      await cron.waitForIdle();
    }
  });
});
