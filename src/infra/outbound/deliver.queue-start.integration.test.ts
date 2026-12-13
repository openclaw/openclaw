import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sendDurableMessageBatchCore } from "../../channels/message/send.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { getDeliveryQueueEntryStatus } from "../delivery-queue-sqlite.test-support.js";
import { reserveSqliteWorkerInputPreparation } from "../sqlite-worker-store.js";
import {
  boundedCronCompletionRetention,
  drainMatrixReconnect,
} from "./deliver.queue-integration.test-support.js";
import { registerMatrix } from "./delivery-completion.shard-test-support.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "./delivery-queue-media-staging.js";
import * as queueStorage from "./delivery-queue-storage.js";
import { installDeliveryQueueTmpDirHooks } from "./delivery-queue.test-helpers.js";

let deliverOutboundPayloads: typeof import("./deliver.js").deliverOutboundPayloads;

describe("durable outbound queue start", () => {
  const fixtures = installDeliveryQueueTmpDirHooks();
  let tmpDir: string;

  beforeAll(async () => {
    ({ deliverOutboundPayloads } = await import("./deliver.js"));
  });

  beforeEach(() => {
    tmpDir = fixtures.tmpDir();
    process.env.OPENCLAW_STATE_DIR = tmpDir;
    registerMatrix();
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("keeps a retained delivery pending when its best-effort pre-send marker fails", async () => {
    const deliveryIntentId = "cron-direct-delivery:v1:before-send";
    const sendMatrix = vi.fn(async (_to: string, text: string) => ({ messageId: text }));
    const status = () =>
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir);
    const recover = () =>
      drainMatrixReconnect({
        stateDir: tmpDir,
        deliver: (params) => deliverOutboundPayloads({ ...params, deps: { matrix: sendMatrix } }),
      });
    const markStarted = queueStorage.markDeliveryPlatformSendAttemptStarted;
    const markerErrors: unknown[] = [];
    const underPressure: typeof markStarted = async (...args) => {
      // Reserve accounting capacity without allocating a buffer; release it before cleanup.
      const reservation = reserveSqliteWorkerInputPreparation(256 * 1024 * 1024, "snapshot");
      try {
        return await markStarted(...args);
      } catch (error) {
        markerErrors.push(error);
        throw error;
      } finally {
        reservation.release();
      }
    };
    const marker = vi.spyOn(queueStorage, "markDeliveryPlatformSendAttemptStarted");
    try {
      marker.mockImplementationOnce(underPressure);
      const result = await sendDurableMessageBatchCore({
        cfg: {},
        channel: "matrix",
        to: "!room:example",
        payloads: [{ text: "first" }, { text: "second" }],
        deps: { matrix: sendMatrix },
        deliveryIntentId,
        bestEffort: true,
        reusePendingDeliveryIntent: true,
        durability: "best_effort",
        completionRetention: boundedCronCompletionRetention,
      });
      expect(markerErrors).toEqual([expect.objectContaining({ code: "overloaded" })]);
      expect(status()).toBe("pending");
      expect(sendMatrix).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        status: "failed",
        stage: "queue",
        payloadOutcomes: [{ index: 0, status: "failed", stage: "queue", sentBeforeError: false }],
      });
      marker.mockImplementationOnce(underPressure);
      await recover();
      expect(marker).toHaveBeenCalledTimes(2);
      expect(markerErrors).toEqual([
        expect.objectContaining({ code: "overloaded" }),
        expect.objectContaining({ code: "overloaded" }),
      ]);
      expect(status()).toBe("pending");
      expect(sendMatrix).not.toHaveBeenCalled();
    } finally {
      marker.mockRestore();
    }

    await recover();
    expect(sendMatrix.mock.calls.map(([, text]) => text)).toEqual(["first", "second"]);
    expect(status()).toBe("completed");
    await recover();
    expect(sendMatrix).toHaveBeenCalledTimes(2);
  });
});
