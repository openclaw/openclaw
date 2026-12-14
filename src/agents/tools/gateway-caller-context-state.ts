import { AsyncContext } from "../../shared/async-context.js";
import type { GatewayToolCallerIdentity } from "./gateway-caller-context.types.js";

export const gatewayToolCallerStorage = new AsyncContext<GatewayToolCallerIdentity>(
  Symbol("gatewayToolCaller"),
);

export function getGatewayToolCallerIdentity(): GatewayToolCallerIdentity | undefined {
  return gatewayToolCallerStorage.getStore();
}
