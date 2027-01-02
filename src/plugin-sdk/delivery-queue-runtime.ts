import { captureDeliveryQueueStateContext } from "../infra/delivery-queue-sqlite.js";
import {
  drainPendingDeliveriesCore,
  type DeliverFn,
} from "../infra/outbound/delivery-queue-recovery.js";
import {
  GatewayDrainingError,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";

type DrainPendingDeliveriesOptions = Omit<
  Parameters<typeof drainPendingDeliveriesCore>[0],
  "deliver"
> & {
  deliver?: DeliverFn;
};

const loadOutboundDeliverRuntime = createLazyRuntimeModule(
  () => import("../infra/outbound/deliver-runtime.js"),
);

export async function drainPendingDeliveries(opts: DrainPendingDeliveriesOptions): Promise<void> {
  const capturedState = captureDeliveryQueueStateContext(opts.stateDir);
  let admitted = false;
  await runWithGatewayIndependentRootWorkAdmission(async () => {
    admitted = true;
    const deliver =
      opts.deliver ?? (await loadOutboundDeliverRuntime()).deliverOutboundPayloadsInternal;
    await drainPendingDeliveriesCore(
      {
        ...opts,
        deliver,
        selectEntry: (entry, now) =>
          entry.deliveryCompletion?.kind === "conversation"
            ? { match: false, bypassBackoff: false }
            : opts.selectEntry(entry, now),
      },
      opts.deliver ? undefined : deliver,
      capturedState,
    );
  }, "delivery-queue:drain").catch((error: unknown) => {
    if (admitted || !(error instanceof GatewayDrainingError)) {
      throw error;
    }
  });
}
