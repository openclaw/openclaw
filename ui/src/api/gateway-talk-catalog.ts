import {
  isGatewayProtocolResponseError,
  resolveSafeTimeoutDelayMs,
  type GatewayProtocolRequestOptions,
} from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sleepWithAbort } from "@openclaw/retry";

export async function requestTalkCatalog<T>(
  request: (options: GatewayProtocolRequestOptions) => Promise<T>,
  connectionSignal: AbortSignal,
  options: GatewayProtocolRequestOptions & { timeoutMs: number | null },
): Promise<T> {
  const requested = options.timeoutMs;
  const timeoutMs = requested === null ? null : resolveSafeTimeoutDelayMs(requested, { minMs: 0 });
  const deadline = timeoutMs === null ? Infinity : performance.now() + timeoutMs;
  const signal = options?.signal
    ? AbortSignal.any([options.signal, connectionSignal])
    : connectionSignal;
  let requestOpts = { ...options, signal, timeoutMs };
  for (;;) {
    try {
      return await request(requestOpts);
    } catch (error) {
      if (
        !isGatewayProtocolResponseError(error) ||
        error.gatewayCode !== "UNAVAILABLE" ||
        !error.retryable ||
        !isRecord(error.details) ||
        error.details.reason !== "talk-catalog-warming"
      ) {
        throw error;
      }
      const delay = resolveSafeTimeoutDelayMs(error.retryAfterMs ?? 250, { minMs: 250 });
      if (deadline - performance.now() <= delay) {
        throw error;
      }
      await sleepWithAbort(delay, signal);
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw error;
      }
      requestOpts = { ...options, signal, timeoutMs: timeoutMs === null ? null : remaining };
    }
  }
}
