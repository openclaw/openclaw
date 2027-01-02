import { resolveTimeoutMs } from "../config/timeout-defaults.js";

export function resolveWebhookPreAuthTimeoutMs(): number {
  return Math.min(5_000, resolveTimeoutMs("webhook.body.pre-auth", 5_000));
}
