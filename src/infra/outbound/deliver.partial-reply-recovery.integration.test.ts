import { expect, it, vi } from "vitest";
import { chunkText } from "../../auto-reply/chunk.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { PlatformMessageNotDispatchedError } from "./deliver-types.js";
import {
  boundedCronCompletionRetention,
  matrixOutboundForQueueTest,
} from "./deliver.queue-integration.test-support.js";
import { installRecoveryHooks, registerMatrix } from "./delivery-completion.shard-test-support.js";
import type { DeliverFn } from "./delivery-queue-recovery.js";
import { loadPendingDeliveries } from "./delivery-queue.test-helpers.js";

const fixtures = installRecoveryHooks();

it("preserves the accepted part of a queued reply without resending after reopen", async () => {
  registerMatrix({
    ...matrixOutboundForQueueTest,
    chunker: chunkText,
    chunkerMode: "text",
    textChunkLimit: 2,
  });
  const sendMatrix = vi
    .fn()
    .mockResolvedValueOnce({ messageId: "accepted-prefix" })
    .mockRejectedValueOnce(
      new PlatformMessageNotDispatchedError("connection refused before dispatch", {
        cause: undefined,
      }),
    );
  await expect(
    fixtures.deliver({
      cfg: {},
      channel: "matrix",
      to: "!room:example",
      payloads: [{ text: "abcd" }],
      deps: { matrix: sendMatrix },
      queuePolicy: "required",
      deliveryIntentId: "cron-direct-delivery:v1:partial-reply",
      completionRetention: boundedCronCompletionRetention,
      reusePendingDeliveryIntent: true,
      retryAmbiguousFinalText: true,
    }),
  ).rejects.toMatchObject({
    results: [{ messageId: "accepted-prefix" }],
    sentBeforeError: true,
  });
  expect(sendMatrix.mock.calls.map(([, text]) => text)).toEqual(["ab", "cd"]);
  expect(await loadPendingDeliveries(fixtures.tmpDir())).toMatchObject([
    { recoveryState: "unknown_after_send" },
  ]);

  await closeStateDatabaseForTest();
  const replay = vi.fn<DeliverFn>();
  await fixtures.recover(replay);
  expect(replay).not.toHaveBeenCalled();
  expect(sendMatrix).toHaveBeenCalledTimes(2);
});
