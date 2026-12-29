import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

export function partialResultGraceMs(config?: OpenClawConfig): number {
  return resolveTimeoutMs("plugin.active-memory.partial-result-grace", 500, config);
}

export function hookRecoveryGraceMs(config?: OpenClawConfig): number {
  return resolveTimeoutMs(
    "plugin.active-memory.hook-recovery",
    Math.min(MAX_TIMER_TIMEOUT_MS, partialResultGraceMs(config) + 1000),
    config,
  );
}
