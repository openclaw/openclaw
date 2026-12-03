import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sleepWithAbort } from "@openclaw/retry";
import { isGatewayProtocolResponseError } from "../../packages/gateway-client/src/protocol-request.js";
import { monotonicNow } from "./monotonic-time.js";

/** Release the refused RPC so reload can drain it; never replay an uncertain write. */
export async function waitForPluginMutationAdmission<T>(
  timeoutMs: number,
  request: (remainingMs: number) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = monotonicNow() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await request(Math.max(1, deadline - monotonicNow()));
    } catch (error) {
      if (
        !isGatewayProtocolResponseError(error) ||
        error.gatewayCode !== "UNAVAILABLE" ||
        !error.retryable ||
        !isRecord(error.details) ||
        error.details.mutationAccepted !== false ||
        error.retryAfterMs === undefined ||
        !(error.retryAfterMs > 0 && error.retryAfterMs < deadline - monotonicNow())
      ) {
        throw error;
      }
      await sleepWithAbort(error.retryAfterMs, signal);
      if (monotonicNow() >= deadline) {
        throw error;
      }
    }
  }
}
