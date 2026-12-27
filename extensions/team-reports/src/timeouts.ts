import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";

type TimeoutConfig = { timeouts?: Record<string, number> };

export function reportRunTimeoutMs(config?: TimeoutConfig): number {
  return resolveTimeoutMs("plugin.team-reports.run", 45 * 60_000, config);
}

export function sourceRequestTimeoutMs(config?: TimeoutConfig): number {
  return resolveTimeoutMs("plugin.team-reports.source-request", 30_000, config);
}
