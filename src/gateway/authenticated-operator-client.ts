import type { PairedDeviceTokenIdentity } from "../infra/device-pairing-core.types.js";
import { ADMIN_SCOPE } from "./method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../../packages/gateway-protocol/src/client-info.js";

export function isAuthenticatedGatewayOperator(role: string, authMethod: string | undefined) {
  return role === "operator" && authMethod !== undefined && authMethod !== "none";
}

/** Project already-verified, scope-limited ingress evidence. This does not authenticate callers. */
export function buildAuthenticatedOperatorClientFields(input: {
  clientId: string;
  scopes: readonly string[];
  deviceSource: Readonly<PairedDeviceTokenIdentity> | null;
  deviceScopes?: readonly string[];
}) {
  const controlUi = input.clientId === GATEWAY_CLIENT_IDS.CONTROL_UI;
  return {
    authenticatedOperator: true as const,
    ...(controlUi ? { authenticatedControlUi: true as const } : {}),
    ...(controlUi && input.scopes.includes(ADMIN_SCOPE) ? { controlUiAdmin: true as const } : {}),
    operatorDeviceTokenIdentity: input.deviceSource,
    operatorDeviceScopeCeiling: input.deviceScopes
      ? Object.freeze([...input.deviceScopes])
      : undefined,
  };
}
