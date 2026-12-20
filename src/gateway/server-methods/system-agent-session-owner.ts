import { isGatewayClientProfilePending } from "./gateway-client-identity.js";
import type { GatewayClient } from "./types.js";

export function resolveSystemAgentSessionOwnerKey(params: {
  delegation?: { agentId?: string; sessionKey?: string };
  client: GatewayClient | null;
}): string | undefined {
  const delegation = params.delegation;
  const delegationKey = delegation
    ? JSON.stringify([delegation.agentId ?? null, delegation.sessionKey ?? null])
    : undefined;
  if (delegationKey !== undefined) {
    return delegationKey;
  }
  const profileId = params.client?.authenticatedUserProfile?.profileId.trim();
  if (profileId) {
    return `user:${profileId}`;
  }
  if (isGatewayClientProfilePending(params.client)) {
    return undefined;
  }
  const userId = params.client?.authenticatedUserId?.trim();
  if (userId) {
    return `user:${userId}`;
  }
  const deviceId = params.client?.connect.device?.id.trim();
  if (deviceId) {
    return `device:${deviceId}`;
  }
  const connId = params.client?.connId?.trim();
  return connId ? `connection:${connId}` : undefined;
}
