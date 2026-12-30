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
    const nativeReceipt = {
      receiptId: "native-receipt",
      storeKey: "native-store",
      jobId: "native-job",
      startedAtMs: now,
    };
    const retention = { idPrefix: "cron-receipt:", maxAgeMs: 60_000, maxEntries: 10 };
    const otherStateDir = tempDirs.make("other-cron-receipt-worker-");
    for (const [name, status, enqueuedAt, recoveryState, dir = stateDir] of [
      ["completed", "completed", now, "completed_bounded"],
      ["confirmed", "completed", now, "completed_bounded"],
      ["confirmed", "completed", now, "completed_bounded", otherStateDir],
      ["expired", "completed", now - 120_000, "completed_bounded"],
      ["abandoned", "pending", now, "send_attempt_started"],
    ] as const) {
      seedDeliveryQueueEntry({
        queueName,
        stateDir: dir,
        status,
        entry: {
          id: `${retention.idPrefix}${name}`,
          ...(name === "confirmed" && dir === stateDir ? { cronRunReceipt: nativeReceipt } : {}),
          enqueuedAt,
          retryCount: 0,
          recoveryState,
          completionRetention: retention,
          platformSendStartedAt: now - 60_000,
        },
      });
    }
    const read = (name: string) => readDirectCronDeliveryReceipt(`cron-receipt:${name}`, queueName);
    const wait = (name: string) =>
      waitForCompletedDirectCronDelivery({ id: `cron-receipt:${name}`, queueName });
    const observer = observeParentSqlite();
    try {
      const completed = await read("completed");
      expect(completed.status).toBe("completed");
      expect(completed.cronRunReceipt).toBeUndefined();
      expect(await read("confirmed")).toMatchObject({
        status: "completed",
        cronRunReceipt: nativeReceipt,
      });
      expect((await read("expired")).status).toBeUndefined();
      expect(await wait("completed")).toMatchObject({ status: "completed" });
      expect(await wait("abandoned")).toBeUndefined();
      expect(await wait("missing")).toBeUndefined();
      vi.stubEnv("OPENCLAW_STATE_DIR", otherStateDir);
      const foreign = await read("confirmed");
      expect(foreign.status).toBe("completed");
      expect(foreign.cronRunReceipt).toBeUndefined();
      expect(observer.counts).toEqual(emptySqliteCounts());
    } finally {
      observer.restore();
    }
  },
);
