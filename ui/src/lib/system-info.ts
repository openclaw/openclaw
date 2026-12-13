import type { ApplicationGatewaySnapshot } from "../app/gateway.ts";
import { canCallGatewayMethod } from "./gateway-methods.ts";

export const SYSTEM_INFO_POLL_INTERVAL_MS = 10_000;

export function canReadSystemInfo(
  snapshot: ApplicationGatewaySnapshot | null | undefined,
): boolean {
  return canCallGatewayMethod(snapshot, "system.info", "operator.read");
}
