import { DEFAULT_UPDATE_STEP_TIMEOUT_MS } from "../infra/update-run-timeouts.js";

type GatewayStartupTiming = { deadlineMs: number; probeTimeoutMs: number };
type UpdateStartupTiming = {
  timeoutMs?: number;
  migrationLeaseMs: number;
};

export function resolveGatewayStartupTiming(platform?: NodeJS.Platform): GatewayStartupTiming;
export function resolveGatewayStartupTiming(
  platform: NodeJS.Platform,
  update: UpdateStartupTiming,
): GatewayStartupTiming & { derivation: string };
export function resolveGatewayStartupTiming(
  platform: NodeJS.Platform = process.platform,
  update?: UpdateStartupTiming,
) {
  const windows = platform === "win32";
  const timing = {
    deadlineMs: windows ? 3 * DEFAULT_UPDATE_STEP_TIMEOUT_MS : 45_000,
    probeTimeoutMs: windows ? 15_000 : 10_000,
  };
  if (!update) {
    return timing;
  }
  const floorMs = Math.max(update.migrationLeaseMs, windows ? timing.deadlineMs : 0);
  return {
    ...timing,
    deadlineMs: update.timeoutMs ?? floorMs,
    derivation:
      update.timeoutMs !== undefined ? "explicit --timeout" : `${floorMs}ms startup floor`,
  };
}
