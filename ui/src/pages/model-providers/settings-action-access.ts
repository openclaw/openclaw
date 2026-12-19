import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";

export function canOpenModelProviderSettings(snapshot: ApplicationGatewaySnapshot) {
  return canCallGatewayMethod(snapshot, "models.authStatus", "operator.read");
}
