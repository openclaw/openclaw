// Device-token fallback for HTTP operator auth: a bearer token may be a paired
// device's Control UI operator token instead of the shared Gateway credential.
import type { PairedDeviceTokenIdentity } from "../infra/device-pairing-core.types.js";
import { resolveAuthenticatedDeviceTokenIdentity } from "../infra/device-pairing-identity.js";
import { deviceAuthTokenForWire } from "../infra/device-pairing-token-utils.js";
import { listDevicePairing } from "../infra/device-pairing.js";
import type { DeviceAuthToken } from "../infra/device-pairing.types.js";
import { verifyPairingToken } from "../infra/pairing-token.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { checkDeviceTokenPeer } from "./openclaw-id/device-token-binding.js";
import { verifyGatewayDeviceToken, type PairedDeviceAccess } from "./person-device-token.js";

const CONTROL_UI_OPERATOR_READ_SCOPE = "operator.read";
const CONTROL_UI_OPERATOR_ROLE = "operator";

/** The paired device token an HTTP request authenticated with: which device, and its scopes. */
export type HttpOperatorDeviceToken = {
  identity: Readonly<PairedDeviceTokenIdentity>;
  scopes: string[];
  publicKey: string;
  sharedGeneration?: string;
  clientId: string | undefined;
  person?: DeviceAuthToken["person"];
  pairedDeviceAccess?: PairedDeviceAccess;
};

/**
 * Returns the paired device whose Control UI operator token matches `token`, or
 * null when none matches, verification fails or the token is bound to an
 * OpenClaw ID tunnel peer.
 */
export async function verifyHttpOperatorDeviceToken(
  token: string,
  requiredSharedGatewaySessionGeneration: string | undefined,
  requiredScopes: readonly string[] = [],
  expectedVerifiedIdentity?: string,
): Promise<HttpOperatorDeviceToken | null> {
  const pairing = await listDevicePairing();
  for (const device of pairing.paired) {
    const operatorToken = device.tokens?.[CONTROL_UI_OPERATOR_ROLE];
    if (
      !operatorToken ||
      operatorToken.revokedAtMs ||
      !verifyPairingToken(token, deviceAuthTokenForWire(operatorToken))
    ) {
      continue;
    }
    const readScope = operatorScopeSatisfied(CONTROL_UI_OPERATOR_READ_SCOPE, operatorToken.scopes)
      ? CONTROL_UI_OPERATOR_READ_SCOPE
      : "operator.sessions.read";
    const verified = await verifyGatewayDeviceToken({
      deviceId: device.deviceId,
      token,
      role: CONTROL_UI_OPERATOR_ROLE,
      // Verify the whole observed grant so a concurrent scope reduction cannot
      // leave the HTTP request with authority from the earlier pairing snapshot.
      scopes: [readScope, ...operatorToken.scopes, ...requiredScopes],
      requiredSharedGatewaySessionGeneration,
      expectedVerifiedIdentity,
    });
    // HTTP fallback is ordinary ingress only; tunnel-bound tokens cannot escape their peer.
    const identity = { deviceId: device.deviceId, role: CONTROL_UI_OPERATOR_ROLE };
    const peer = await checkDeviceTokenPeer({ ...identity, peerKey: undefined });
    // The same accepted-token identity a WebSocket device-token session records.
    const accepted = resolveAuthenticatedDeviceTokenIdentity(device, {
      role: CONTROL_UI_OPERATOR_ROLE,
      publicKey: device.publicKey,
      token,
      scopes: operatorToken.scopes,
    });
    return verified.ok && peer.ok && accepted
      ? {
          identity: accepted,
          scopes: [...operatorToken.scopes],
          publicKey: device.publicKey,
          sharedGeneration:
            verified.issuer?.kind === "shared-gateway-auth"
              ? verified.issuer.generation
              : undefined,
          clientId: device.clientId,
          ...(verified.person ? { person: verified.person } : {}),
          pairedDeviceAccess: {
            ...(verified.person ? { authPolicy: verified.person.authPolicy } : {}),
            identity: accepted,
            scopes: [...operatorToken.scopes],
          },
        }
      : null;
  }
  return null;
}
