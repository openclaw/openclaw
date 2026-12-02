import { isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sleepWithAbort } from "@openclaw/retry";

/** Wait outside the RPC, and only when the Gateway confirms the write never started. */
export async function waitForPluginMutationAdmission<T>(
  request: (remainingMs: number) => Promise<T>,
  canRetry: () => boolean = () => true,
): Promise<T> {
  const deadline = performance.now() + 60_000;
  for (;;) {
    try {
      return await request(deadline - performance.now());
    } catch (error) {
      if (
        !isGatewayProtocolResponseError(error) ||
        error.gatewayCode !== "UNAVAILABLE" ||
        !error.retryable ||
        !isRecord(error.details) ||
        error.details.mutationAccepted !== false ||
        Object.keys(error.details).length !== 1 ||
        error.retryAfterMs === undefined ||
        !(error.retryAfterMs > 0 && error.retryAfterMs < deadline - performance.now())
      ) {
        throw error;
      }
      await sleepWithAbort(error.retryAfterMs);
      if (performance.now() >= deadline || !canRetry()) {
        throw error;
      }
    }
  }
}
