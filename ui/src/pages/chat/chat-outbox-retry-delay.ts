import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";

export const CHAT_OUTBOX_RETRY_DEFAULT_MS = 500;
export const CHAT_OUTBOX_RETRY_MAX_MS = 30_000;

export function retryableGatewayDelayMs(err: unknown): number | null {
  if (!(err instanceof GatewayRequestError) || !err.retryable) {
    return null;
  }
  return Math.min(
    Math.max(err.retryAfterMs ?? CHAT_OUTBOX_RETRY_DEFAULT_MS, 100),
    CHAT_OUTBOX_RETRY_MAX_MS,
  );
}
