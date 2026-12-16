import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";

export function hasInProcessGatewayToolCaller(): boolean {
  const resolver = getGatewayToolCallerIdentity()?.gatewayContextResolver;
  return Boolean(resolver) && resolver?.()?.localEmbedded !== true;
}
