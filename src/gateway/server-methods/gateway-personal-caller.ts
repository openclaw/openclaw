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

/** Creation-only defaults require a direct profiled operator, not a delegated transport. */
export function isAttendedSessionCreator(client: GatewayClient | null): boolean {
  return Boolean(
    client?.authenticatedUserProfile?.profileId &&
    client.connect.role === "operator" &&
    !client.internal?.remoteIngressPrincipal &&
    !client.internal?.sessionCreation?.requesterSessionKey &&
    !isSyntheticGatewayCaller(client),
  );
}

/** Handshake-attested profile, including the Gateway owner. Never infer one from client metadata. */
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

/** A named display profile alone cannot establish a plugin publisher's individual identity. */
export function resolvePluginRequestPersonProfileId(client: GatewayClient): string | undefined {
  const profileId = resolveAuthenticatedPersonalGatewayProfileId(client);
  if (!profileId) {
    return undefined;
  }
  const ingress = client.internal?.remoteIngressPrincipal?.principal;
  if (ingress) {
    return ingress.kind !== "owner" && ingress.profileId === profileId ? profileId : undefined;
  }
  // Owner-device enrollment authenticates the owner's OpenClaw ID account.
  // Shared secrets and unlinked devices have no individual login or linked owner profile.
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
  // Shared-secret owner sockets and host-bound person grants retain their own
  // profile authority; other delegated actors cannot authorize personal accounts.
  return (
    isSyntheticGatewayCaller(client) ||
    Boolean(actor && (actor.kind !== "system" || !client.authenticatedUserProfile))
  );
}

/** Personal actions retain either the exact registered socket or the live host-bound grant. */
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
