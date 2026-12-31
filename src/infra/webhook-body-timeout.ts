import { resolveTimeoutMs } from "../config/timeout-defaults.js";

export const MAX_PRE_AUTH_BODY_TIMEOUT_MS = 5_000;

export function resolveWebhookPreAuthTimeoutMs(): number {
  return Math.min(
    MAX_PRE_AUTH_BODY_TIMEOUT_MS,
    resolveTimeoutMs("webhook.body.pre-auth", MAX_PRE_AUTH_BODY_TIMEOUT_MS),
  );
}
