import { resolveRuntimeServiceBuiltAt } from "openclaw/plugin-sdk/runtime-env";

const V2_GRACE_MS = 14 * 24 * 60 * 60 * 1000;

export function browserRelayV2DeadlineDelay(now = Date.now()): number | null {
  const builtAt = Date.parse(resolveRuntimeServiceBuiltAt() ?? "");
  const remaining = builtAt + V2_GRACE_MS - now;
  return now >= builtAt && remaining > 0 ? remaining : null;
}

export function effectiveBrowserRelayAuthRelease() {
  const now = Date.now();
  const remaining = browserRelayV2DeadlineDelay(now);
  return {
    minimumAuthVersion: remaining === null ? (3 as const) : (2 as const),
    v2ExpiresAt: remaining === null ? null : new Date(now + remaining).toISOString(),
  };
}
