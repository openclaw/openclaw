import { countChannelIngressQueueHealth } from "../../channels/message/ingress-queue-health.js";
import {
  captureDeliveryQueueStateContext,
  countFailedDeliveryQueueEntries,
  type DeliveryQueueStateContext,
} from "../../infra/delivery-queue-sqlite.js";
import { isDiagnosticFlagEnabled } from "../../infra/diagnostic-flags.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const healthLog = createSubsystemLogger("health");

function logQueueHealthReadFailure(message: string, error: unknown): void {
  if (isDiagnosticFlagEnabled("health")) {
    healthLog.info(message, { error: formatErrorMessage(error) });
  }
}

type DeliveryQueueHealthContext = { stateContext: DeliveryQueueStateContext } | { error: unknown };

export function captureDeliveryQueueHealthContext(): DeliveryQueueHealthContext {
  try {
    return { stateContext: captureDeliveryQueueStateContext() };
  } catch (error) {
    return { error };
  }
}

export async function buildDeliveryQueueHealthSummary(
  context: DeliveryQueueHealthContext = captureDeliveryQueueHealthContext(),
) {
  const unavailable: Array<"ingressFailed" | "ingressPressure" | "outbound"> = [];
  if ("error" in context) {
    logQueueHealthReadFailure("delivery queue health context capture failed", context.error);
    unavailable.push("ingressFailed", "ingressPressure", "outbound");
    return { failed: [], unavailable };
  }
  const { stateContext } = context;
  const [outbound, ingress] = await Promise.allSettled([
    countFailedDeliveryQueueEntries(undefined, stateContext),
    countChannelIngressQueueHealth(stateContext.stateDir, stateContext.workerContext),
  ]);
  if (ingress.status === "rejected") {
    logQueueHealthReadFailure("channel ingress queue health read failed", ingress.reason);
    unavailable.push("ingressFailed", "ingressPressure");
  } else {
    const { errors } = ingress.value;
    if (errors?.failed !== undefined) {
      logQueueHealthReadFailure("channel ingress failed queue health read failed", errors.failed);
      unavailable.push("ingressFailed");
    }
    if (errors?.pressure !== undefined) {
      logQueueHealthReadFailure("channel ingress pressure health read failed", errors.pressure);
      unavailable.push("ingressPressure");
    }
  }
  if (outbound.status === "rejected") {
    logQueueHealthReadFailure("outbound delivery queue health read failed", outbound.reason);
    unavailable.push("outbound");
  }
  const failed = outbound.status === "fulfilled" ? outbound.value : [];
  const ingressFailed = ingress.status === "fulfilled" ? ingress.value.failed : [];
  const ingressPressure = ingress.status === "fulfilled" ? ingress.value.pressure : [];
  if (
    failed.length === 0 &&
    ingressFailed.length === 0 &&
    ingressPressure.length === 0 &&
    unavailable.length === 0
  ) {
    return undefined;
  }
  return {
    failed,
    ...(unavailable.length > 0 ? { unavailable } : {}),
    ...(ingressFailed.length > 0 ? { ingressFailed } : {}),
    ...(ingressPressure.length > 0 ? { ingressPressure } : {}),
  };
}
