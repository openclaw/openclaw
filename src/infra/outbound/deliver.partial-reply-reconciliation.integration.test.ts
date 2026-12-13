import { expect, it, vi } from "vitest";
import { chunkText } from "../../auto-reply/chunk.js";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { getDeliveryQueueEntryStatus } from "../delivery-queue-sqlite.test-support.js";
import {
  boundedCronCompletionRetention,
  drainMatrixReconnect,
  matrixOutboundForQueueTest,
} from "./deliver.queue-integration.test-support.js";
import { installRecoveryHooks } from "./delivery-completion.shard-test-support.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "./delivery-queue-media-staging.js";
import type { DeliverFn } from "./delivery-queue-recovery.js";
import { loadPendingDeliveries } from "./delivery-queue.test-helpers.js";

const fixtures = installRecoveryHooks();

it("reconciles an identityless chunk of a queued reply after reopen without resending", async () => {
  const deliveryIntentId = "cron-direct-delivery:v1:partial-reply-recovery";
  const receipt = createMessageReceiptFromOutboundResults({
    results: [
      { channel: "matrix", messageId: "accepted-prefix" },
      { channel: "matrix", messageId: "reconciled-suffix" },
    ],
    kind: "text",
    sentAt: 1,
  });
  const reconcileUnknownSend = vi.fn().mockResolvedValue({
    status: "sent",
    messageId: "accepted-prefix",
    receipt,
  });
  const sendText = vi
    .fn()
    .mockResolvedValueOnce({
      messageId: "accepted-prefix",
      receipt: createMessageReceiptFromOutboundResults({
        results: [{ channel: "matrix", messageId: "accepted-prefix" }],
        kind: "text",
        sentAt: 1,
      }),
    })
    .mockResolvedValueOnce({
      receipt: createMessageReceiptFromOutboundResults({ results: [], kind: "text", sentAt: 1 }),
    });
  const outbound = {
    ...matrixOutboundForQueueTest,
    chunker: chunkText,
    chunkerMode: "text" as const,
    textChunkLimit: 2,
  };
  const plugin = {
    ...createOutboundTestPlugin({ id: "matrix", outbound }),
    message: {
      send: { text: sendText },
      durableFinal: {
        capabilities: { reconcileUnknownSend: true },
        reconcileUnknownSend,
      },
    },
  };
  setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));

  const onPayloadDeliveryOutcome = vi.fn();
  const attempt = await fixtures
    .deliver({
      cfg: {},
      channel: "matrix",
      to: "!room:example",
      payloads: [{ text: "abcd" }],
      queuePolicy: "required",
      deliveryIntentId,
      completionRetention: boundedCronCompletionRetention,
      reusePendingDeliveryIntent: true,
      onPayloadDeliveryOutcome,
    })
    .then(
      (results) => ({ results }),
      (error: unknown) => ({ error }),
    );

  const attemptResults =
    "error" in attempt ? (attempt.error as { results?: unknown }).results : attempt.results;
  expect(attemptResults).toMatchObject([
    {
      messageId: "accepted-prefix",
      receipt: { platformMessageIds: ["accepted-prefix"] },
    },
  ]);
  expect(onPayloadDeliveryOutcome).toHaveBeenCalledWith(
    expect.objectContaining({
      index: 0,
      status: "sent",
      incompleteReason: "adapter_returned_no_identity",
      results: [expect.objectContaining({ messageId: "accepted-prefix" })],
    }),
  );
  const pending = await loadPendingDeliveries(fixtures.tmpDir());
  expect(pending).toMatchObject([{ id: deliveryIntentId, recoveryState: "unknown_after_send" }]);
  expect("error" in attempt ? attempt.error : undefined).toMatchObject({
    payloadOutcomes: [
      {
        status: "sent",
        incompleteReason: "adapter_returned_no_identity",
        results: [{ messageId: "accepted-prefix" }],
      },
    ],
  });
  expect(
    getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, fixtures.tmpDir()),
  ).toBe("pending");

  await closeStateDatabaseForTest();
  const replay = vi.fn<DeliverFn>();
  await drainMatrixReconnect({ deliver: replay, stateDir: fixtures.tmpDir() });

  expect(reconcileUnknownSend).toHaveBeenCalledOnce();
  expect(reconcileUnknownSend).toHaveBeenCalledWith(
    expect.objectContaining({ queueId: deliveryIntentId, payloads: [{ text: "abcd" }] }),
  );
  expect(replay).not.toHaveBeenCalled();
  expect(sendText).toHaveBeenCalledTimes(2);
  expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
  expect(
    getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, fixtures.tmpDir()),
  ).toBe("completed");
});
