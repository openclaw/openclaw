import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";

const scopeRegistry = resolveGlobalSingleton(
  Symbol.for("openclaw.agentHarnessCompletionScope.registry"),
  () => ({
    hostIssuedScopes: new WeakSet<object>(),
  }),
);

export type AgentHarnessCompletionScope = {
  readonly requesterSessionKey: string;
  readonly requesterAgentId: string;
  readonly requesterOrigin?: DeliveryContext;
};

export function createAgentHarnessCompletionScope(params: {
  requesterSessionKey: string;
  requesterAgentId?: string;
  gatewayContextResolver?: GatewayContextResolver;
}): AgentHarnessCompletionScope {
  const requesterSessionKey = params.requesterSessionKey.trim();
  if (!requesterSessionKey) {
    throw new Error("Harness completion scope requires requesterSessionKey");
  }
  const requesterAgentId =
    params.requesterAgentId?.trim() || parseAgentSessionKey(requesterSessionKey)?.agentId;
  if (!requesterAgentId) {
    throw new Error("Harness completion scope requires an exact requester agent");
  }
  const scope: AgentHarnessCompletionScope = {
    requesterSessionKey,
    requesterAgentId,
  };
  scopeRegistry.hostIssuedScopes.add(scope);
  bindGatewayContextResolver(scope, params.gatewayContextResolver);
  return scope;
}

export function assertAgentHarnessCompletionScope(
  scope: AgentHarnessCompletionScope,
): AgentHarnessCompletionScope {
  if (!scopeRegistry.hostIssuedScopes.has(scope)) {
    throw new Error("Harness completion requires a host-issued scope");
  }
  return scope;
}
