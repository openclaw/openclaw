import { shouldDefaultCronDeliveryToAnnounce } from "../delivery-defaults.js";
import type { CronDelivery, CronJobCreate } from "../types.js";

export function resolveInitialCronDelivery(input: CronJobCreate): CronDelivery | undefined {
  if (input.delivery !== undefined) {
    return input.delivery;
  }
  if (
    shouldDefaultCronDeliveryToAnnounce({
      payloadKind: input.payload.kind,
      sessionTarget: input.sessionTarget,
    })
  ) {
    return { mode: "announce" };
  }
  return undefined;
}
