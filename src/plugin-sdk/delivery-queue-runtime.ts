import { captureDeliveryQueueStateContext } from "../infra/delivery-queue-sqlite.js";
import {
  drainPendingDeliveriesCore,
  type DeliverFn,
} from "../infra/outbound/delivery-queue-recovery.js";
// Delivery queue runtime helpers persist and replay outbound plugin delivery work.
import { preparedCommandText } from "../infra/outbound/prepared-batch.js";
import {
  GatewayDrainingError,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";

type DrainPendingDeliveriesOptions = Omit<
  Parameters<typeof drainPendingDeliveriesCore>[0],
  "deliver"
> & {
  /** Optional delivery implementation for tests or plugin-owned send paths. */
  deliver?: DeliverFn;
};

const loadOutboundDeliverRuntime = createLazyRuntimeModule(
  () => import("../infra/outbound/deliver-runtime.js"),
);

/**
 * Drain queued outbound payloads after a channel reconnect or transport recovery.
 * When no deliver function is provided, the heavy outbound delivery runtime is
 * loaded lazily so importing this SDK subpath does not eagerly bind send internals.
 */
export async function drainPendingDeliveries(opts: DrainPendingDeliveriesOptions): Promise<void> {
  const capturedState = captureDeliveryQueueStateContext(opts.stateDir);
  let admitted = false;
  await runWithGatewayIndependentRootWorkAdmission(async () => {
    admitted = true;
    // Keep lazy resolution and draining in one lease so suspension cannot split the handoff.
    const deliver =
      opts.deliver ?? (await loadOutboundDeliverRuntime()).deliverOutboundPayloadsInternal;
    await drainPendingDeliveriesCore(
      {
        ...opts,
        deliver,
        // Conversation authority and native command page custody belong to the
        // Gateway. Neither record is a candidate for a plugin-owned reconnect drain.
        selectEntry: (entry, now) =>
          preparedCommandText(entry.preparedBatch) ||
          entry.deliveryCompletion?.kind === "conversation"
            ? { match: false, bypassBackoff: false }
            : opts.selectEntry(entry, now),
      },
      opts.deliver ? undefined : deliver,
      capturedState,
    );
  }, "delivery-queue:drain").catch((error: unknown) => {
    // A committed stop or restart leaves unclaimed entries for startup recovery.
    if (admitted || !(error instanceof GatewayDrainingError)) {
      throw error;
    }
  });
}
