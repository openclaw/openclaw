import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { gatewayOperatorAccessError } from "../../../../packages/gateway-protocol/src/connect-error-details.js";
import { ErrorCodes } from "../../../../packages/gateway-protocol/src/index.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/users.js";
import { getRuntimeConfig } from "../../../config/io.js";
import { resolveAuthenticatedDeviceTokenIdentity } from "../../../infra/device-pairing-identity.js";
import { loadPairedDevicePairingStoreRecordReadOnly } from "../../../infra/device-pairing-store-readonly.js";
import { isOperatorAuthorityUnavailable } from "../../../infra/operator-authority-error.js";
import { errorShapeFromError } from "../../error-shape.js";
import { currentOwnerDevicePrincipal } from "../../openclaw-id/tunnel-principal.js";
import {
  GatewayOperatorAccessDeniedError,
  hasGatewayOperatorAccessPolicies,
  resolveGatewayOperatorAccessAuthority,
} from "../../operator-access-policy.js";
import {
  onOperatorRolePolicyChanged,
  resolveOperatorRolePolicy,
} from "../../operator-role-policy.js";
import type { GatewayClient } from "../../server-methods/types.js";
import { invalidateGatewayPolicyClient } from "../ws-policy-close.js";
import type { GatewayWsClient } from "../ws-types.js";
import type {
  DeviceAuthorizedGatewayConnect,
  GatewayConnectPhaseContext,
} from "./message-handler-types.js";

export function prepareGatewayConnectOperatorAccess(client: GatewayClient): void {
  if (client.connect.role !== "operator" || client.internal?.operatorRoleActor?.kind === "system") {
    return;
  }
  const profile = client.authenticatedUserProfile;
  const config = getRuntimeConfig();
  if (
    profile &&
    profile.profileId !== GATEWAY_OWNER_PROFILE_ID &&
    !currentOwnerDevicePrincipal(client) &&
    resolveOperatorRolePolicy(client, config)?.scopes.length === 0
  ) {
    throw new GatewayOperatorAccessDeniedError("access-record-inactive");
  }
  const source = { openclawIdPrincipal: client.internal?.openclawIdPrincipal };
  if (hasGatewayOperatorAccessPolicies(config, source) && !profile) {
    throw new GatewayOperatorAccessDeniedError("profile-invalidated");
  }
  const operatorAccessAuthority = profile
    ? resolveGatewayOperatorAccessAuthority(profile.profileId, config, source)
    : undefined;
  if (operatorAccessAuthority !== undefined) {
    client.internal = { ...client.internal, operatorAccessAuthority };
  }
}

export async function rejectGatewayConnectOperatorAccess(
  context: GatewayConnectPhaseContext,
  error: unknown,
): Promise<void> {
  if (isOperatorAuthorityUnavailable(error)) {
    const unavailable = errorShapeFromError(ErrorCodes.UNAVAILABLE, error);
    context.markHandshakeFailure("operator-access-unavailable", {});
    context.sendHandshakeErrorResponse(ErrorCodes.UNAVAILABLE, unavailable.message, unavailable);
    await context.releasePendingNodePairingCleanup();
    context.handler.close(1013, unavailable.message);
    return;
  }
  const denial = gatewayOperatorAccessError(
    error instanceof GatewayOperatorAccessDeniedError ? error.accessCause : "profile-invalidated",
  );
  context.markHandshakeFailure("operator-access-denied", {
    accessCause: denial.details.accessCause,
  });
  context.sendHandshakeErrorResponse(ErrorCodes.FORBIDDEN, denial.message, denial);
  await context.releasePendingNodePairingCleanup();
  context.handler.close(1008, denial.message);
}

/** Attach only this connection to the grant; disconnect never closes the retained authority. */
export function bindGatewayConnectOperatorAccess(
  context: GatewayConnectPhaseContext,
  client: GatewayWsClient,
): boolean {
  const releaseRole = onOperatorRolePolicyChanged((change) => {
    if (
      change.kind === "assignment" &&
      change.profileId === client.authenticatedUserProfile?.profileId &&
      !(change.roleOnly && currentOwnerDevicePrincipal(client))
    ) {
      invalidateGatewayPolicyClient(client, {
        reason: "operator-role-changed",
        code: 4001,
        message: "operator role changed",
        close: () => context.handler.close(4001, "operator role changed"),
      });
    }
  });
  client.socket.once("close", releaseRole);
  const authority = client.internal?.operatorAccessAuthority;
  if (!authority) {
    return true;
  }
  const revoke = () => {
    const denial = gatewayOperatorAccessError(authority.failureCause ?? "policy-check-failed");
    context.handler.setCloseCause("operator-access-closed", {
      accessCause: denial.details.accessCause,
    });
    invalidateGatewayPolicyClient(client, {
      reason: "operator-access-closed",
      code: 4001,
      message: denial.message,
      close: () => context.handler.close(4001, denial.message),
    });
  };
  // Socket retirement releases only its listener. Accepted work keeps the same
  // grant signal through its existing request/run owner.
  const release = () => authority.signal.removeEventListener("abort", revoke);
  client.socket.once("close", release);
  authority.signal.addEventListener("abort", revoke, { once: true });
  if (authority.signal.aborted) {
    revoke();
    return false;
  }
  return true;
}

/** Capture the accepted credential before any run can retain this connection's authority. */
export async function prepareGatewayConnectOperatorDeviceSource(
  context: GatewayConnectPhaseContext,
  state: DeviceAuthorizedGatewayConnect,
  scopes: readonly string[],
) {
  const { device, devicePublicKey, deviceToken, authMethod } = state;
  const usesAuthenticatedToken = authMethod === "device-token";
  const token = usesAuthenticatedToken
    ? normalizeOptionalString(
        state.authenticatedDeviceToken ??
          context.connectParams.auth?.deviceToken ??
          context.connectParams.auth?.token,
      )
    : deviceToken?.token;
  const paired =
    device && devicePublicKey && token
      ? await loadPairedDevicePairingStoreRecordReadOnly(device.id)
      : null;
  // Recheck the whole stored grant at the final handshake boundary. An earlier
  // classification cannot accept a grant broadened while admission was awaiting.
  const tokenScopes = paired?.tokens?.operator?.scopes;
  const exactTransport =
    !state.publicationTransport ||
    (tokenScopes?.length === 1 && tokenScopes[0] === state.publicationTransport.scope);
  const identity =
    device && devicePublicKey && token && exactTransport
      ? resolveAuthenticatedDeviceTokenIdentity(paired, {
          role: "operator",
          publicKey: devicePublicKey,
          token,
          scopes: usesAuthenticatedToken ? scopes : (deviceToken?.scopes ?? scopes),
        })
      : null;
  // Shared/proxy identity can be tokenless. A token-bearing handshake cannot
  // bind to a replacement credential discovered while preparation yielded.
  if ((token || usesAuthenticatedToken) && !identity) {
    context.markHandshakeFailure("operator-pairing-generation-changed");
    context.sendHandshakeErrorResponse(
      ErrorCodes.NOT_PAIRED,
      "device pairing changed during connect",
    );
    await context.releasePendingNodePairingCleanup();
    context.handler.close(1008, "device pairing changed during connect");
    return undefined;
  }
  return identity;
}
