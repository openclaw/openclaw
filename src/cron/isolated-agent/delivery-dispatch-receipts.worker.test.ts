import { afterEach, expect, it, vi } from "vitest";
import {
  emptySqliteCounts,
  observeParentSqlite,
} from "../../../test/helpers/sqlite-parent-observer.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { seedDeliveryQueueEntry } from "../../infra/delivery-queue-sqlite.test-support.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "../../infra/outbound/delivery-queue-namespaces.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import {
  readDirectCronDeliveryReceipt,
  waitForCompletedDirectCronDelivery,
} from "./delivery-dispatch-policy.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  vi.unstubAllEnvs();
});

it.each([OUTBOUND_DELIVERY_QUEUE_NAME, "outbound-session-generation-v1"])(
  "selects cron receipts in %s without caller SQL",
  async (queueName) => {
    const stateDir = tempDirs.make("cron-receipt-worker-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const now = Date.now();
    const retention = { idPrefix: "cron-receipt:", maxAgeMs: 60_000, maxEntries: 10 };
    for (const [name, status, enqueuedAt, recoveryState] of [
      ["completed", "completed", now, "completed_bounded"],
      ["confirmed", "completed", now, "completed_bounded"],
      ["expired", "completed", now - 120_000, "completed_bounded"],
      ["abandoned", "pending", now, "send_attempt_started"],
    ] as const) {
      seedDeliveryQueueEntry({
        queueName,
        stateDir,
        status,
        entry: {
          id: `${retention.idPrefix}${name}`,
          ...(name === "confirmed" ? { cronRunReceiptId: "native-receipt" } : {}),
          enqueuedAt,
          retryCount: 0,
          recoveryState,
          completionRetention: retention,
          platformSendStartedAt: now - 60_000,
        },
      });
    }
    const observer = observeParentSqlite();
    try {
      const completed = await readDirectCronDeliveryReceipt("cron-receipt:completed", queueName);
      expect(completed.status).toBe("completed");
      expect(completed.cronRunReceiptId).toBeUndefined();
      expect(
        await readDirectCronDeliveryReceipt("cron-receipt:confirmed", queueName),
      ).toMatchObject({
        status: "completed",
        cronRunReceiptId: "native-receipt",
      });
      expect(
        (await readDirectCronDeliveryReceipt("cron-receipt:expired", queueName)).status,
      ).toBeUndefined();
      expect(
        await waitForCompletedDirectCronDelivery({ id: "cron-receipt:completed", queueName }),
      ).toMatchObject({ status: "completed" });
      expect(
        await waitForCompletedDirectCronDelivery({ id: "cron-receipt:abandoned", queueName }),
      ).toBeUndefined();
      expect(
        await waitForCompletedDirectCronDelivery({ id: "cron-receipt:missing", queueName }),
      ).toBeUndefined();
      expect(observer.counts).toEqual(emptySqliteCounts());
    } finally {
      observer.restore();
    }
  },
);
