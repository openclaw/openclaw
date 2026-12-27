import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import type { GatewayClient } from "./client-types.js";
import type { GatewayRequestContext } from "./types.js";

export function isSyntheticGatewayConnection(client: GatewayClient | null): boolean {
  return Boolean(
    client?.internal?.syntheticClient ||
    client?.internal?.agentToolCaller ||
    client?.internal?.agentRuntimeIdentity,
  );
}

export function isSyntheticGatewayCaller(client: GatewayClient | null): boolean {
  return isSyntheticGatewayConnection(client) || Boolean(getGatewayToolCallerIdentity());
}

export function isAttendedSessionCreator(client: GatewayClient | null): boolean {
  return Boolean(
    client?.authenticatedUserProfile?.profileId &&
    client.connect.role === "operator" &&
    !client.internal?.remoteIngressPrincipal &&
    !client.internal?.sessionCreation?.requesterSessionKey &&
    !isSyntheticGatewayCaller(client),
  );
}

export function resolveAuthenticatedGatewayOperatorProfileId(
  client: GatewayClient | null,
): string | undefined {
  return client?.internal?.authenticatedOperator === true &&
    client.connect.role === "operator" &&
    !isSyntheticGatewayCaller(client)
    ? client.authenticatedUserProfile?.profileId
    : undefined;
}

/** Only a directly authenticated Control UI profile receives WebUI creation defaults. */
export function isAttendedControlUiSessionCreator(client: GatewayClient | null): boolean {
  return Boolean(
    isAttendedSessionCreator(client) &&
    client?.internal?.authenticatedControlUi === true &&
    resolveAuthenticatedPersonalGatewayProfileId(client),
  );
}

export function resolveSessionCreationCallerDefaults(client: GatewayClient | null) {
  return {
    applyAgentPermissionDefault: isAttendedSessionCreator(client),
    attendedControlUiProfile: isAttendedControlUiSessionCreator(client),
  };
}

/** Handshake-attested person identity; callers still own current request and target authority. */
export function resolveAuthenticatedPersonalGatewayProfileId(
  client: GatewayClient | null,
): string | undefined {
  const profileId = resolveAuthenticatedGatewayOperatorProfileId(client);
  return profileId && profileId !== GATEWAY_OWNER_PROFILE_ID ? profileId : undefined;
}

export function resolvePluginRequestPersonProfileId(client: GatewayClient): string | undefined {
  const profileId = resolveAuthenticatedPersonalGatewayProfileId(client);
  if (!profileId) {
    return undefined;
  }
  const ingress = client.internal?.remoteIngressPrincipal?.principal;
  if (ingress) {
    return ingress.kind !== "owner" && ingress.profileId === profileId ? profileId : undefined;
  }
  return client.authenticatedUserId || client.internal?.openclawIdPrincipal?.kind === "owner"
    ? profileId
    : undefined;
}

export function isIneligiblePersonalGatewayCaller(client: GatewayClient): boolean {
  const actor = client.internal?.operatorRoleActor;
  const delegated = client.internal?.remoteIngressPrincipal;
  if (delegated) {
    try {
      delegated.signal.throwIfAborted();
      delegated.assertCurrent();
    } catch {
      return true;
    }
    if (
      client.authenticatedUserProfile?.profileId !== delegated.authenticatedUserProfile.profileId
    ) {
      return true;
    }
    const delegatedActor = delegated.operatorRoleActor;
    return (
      isSyntheticGatewayCaller(client) ||
      (delegatedActor.kind === "operator"
        ? actor?.kind !== "operator" || actor.profileId !== delegatedActor.profileId
        : actor?.kind !== "system")
    );
  }
  return (
    isSyntheticGatewayCaller(client) ||
    Boolean(actor && (actor.kind !== "system" || !client.authenticatedUserProfile))
  );
}

export function hasCurrentPersonalGatewaySource(
  client: GatewayClient | null,
  context: Pick<GatewayRequestContext, "getClientConnIds">,
): client is GatewayClient {
  if (
    !client ||
    client.invalidated ||
    client.connectionSignal?.aborted ||
    client.connect.role !== "operator" ||
    isIneligiblePersonalGatewayCaller(client)
  ) {
    return false;
  }
  return Boolean(
    client.internal?.remoteIngressPrincipal ||
    (client.connId &&
      context.getClientConnIds?.((current) => current === client).has(client.connId)),
  );
}
