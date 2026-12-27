import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";

export function resolveTlonMediaFetchTimeouts(cfg?: OpenClawConfig) {
  return {
    timeoutMs: resolveTimeoutMs("plugin.tlon.media-fetch", 180_000, cfg),
    responseHeaderTimeoutMs: resolveTimeoutMs("plugin.tlon.media-headers", 120_000, cfg),
    readIdleTimeoutMs: resolveTimeoutMs("plugin.tlon.media-read-idle", 30_000, cfg),
  };
}
