import { expect } from "vitest";

export async function seedOutboundFailureAndRetainedHistory() {
  const queue = await import("../../infra/delivery-queue-sqlite.kernel.js");
  const { openOpenClawStateDatabase } = await import("../../state/openclaw-state-db.js");
  const entry = {
    id: "dead-1",
    enqueuedAt: 1_000,
    retryCount: 5,
    retainOnFailure: true as const,
  };
  const database = openOpenClawStateDatabase();
  queue.upsertDeliveryQueueEntryInDatabase({ queueName: "outbound", entry }, database);
  expect(
    queue.terminalizePendingDeliveryQueueEntryInDatabase(
      database,
      queue.prepareDeliveryQueueTerminalEntry({ queueName: "outbound", id: entry.id, entry }),
    ),
  ).toMatchObject({ status: "terminalized" });
  // The terminal receipt above is history; only the unresolved outbound failure is live.
  expect(
    queue.upsertDeliveryQueueEntryInDatabase(
      {
        queueName: "outbound",
        status: "failed",
        entry: { id: "unresolved-outbound", enqueuedAt: 2_000, retryCount: 5 },
      },
      database,
    ),
  ).toBe(true);
}
