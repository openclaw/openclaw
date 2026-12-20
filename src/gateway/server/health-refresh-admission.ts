import { HEALTH_REFRESH_INTERVAL_MS } from "../server-constants.js";
import type { GatewayRequestContext } from "../server-methods/types.js";

const backgroundRefreshStartedAt = new WeakMap<
  GatewayRequestContext["refreshHealthSnapshot"],
  number
>();

export function shouldScheduleBackgroundHealthRefresh(
  refresh: GatewayRequestContext["refreshHealthSnapshot"],
  now: number,
): boolean {
  const startedAt = backgroundRefreshStartedAt.get(refresh);
  if (startedAt !== undefined && now - startedAt < HEALTH_REFRESH_INTERVAL_MS) {
    return false;
  }
  backgroundRefreshStartedAt.set(refresh, now);
  return true;
}
