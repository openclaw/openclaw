import type { PairedDeviceTokenIdentity } from "../infra/device-pairing-core.types.js";
import { getPublishedPairedDeviceTokenGrant } from "../infra/device-pairing-publication.js";
import { loadPairedDevicePairingStoreRecordReadOnly } from "../infra/device-pairing-store-readonly.js";
import { isDeviceTokenIssuerCurrent } from "../infra/device-pairing-token-policy.js";
import { verifyDeviceToken } from "../infra/device-pairing-tokens.js";
import type { DeviceAuthToken } from "../infra/device-pairing.types.js";
import { isGatewayAuthPolicyCurrent } from "./auth-policy.js";
import { prepareDeviceTokenBindingLookup } from "./openclaw-id/device-token-binding.js";
import { matchesVerifiedIdentity } from "./operator-identity-scopes.js";

export type PairedDeviceAccessReference = {
  identity: Readonly<PairedDeviceTokenIdentity>;
  scopes: string[];
};
export type PairedDeviceAccess = PairedDeviceAccessReference & {
  authPolicy?: NonNullable<DeviceAuthToken["person"]>["authPolicy"];
};

export function resolvePairedDeviceAccessGrant(
  access: PairedDeviceAccessReference,
  requiredSharedGatewaySessionGeneration: string | undefined,
  lookupPeer: Awaited<ReturnType<typeof prepareDeviceTokenBindingLookup>> | undefined,
) {
  try {
    if (!lookupPeer || lookupPeer(access.identity.deviceId, "operator") !== undefined) {
      return null;
    }
    const grant = getPublishedPairedDeviceTokenGrant(access.identity, "operator", access.scopes);
    return !grant ||
      !isDeviceTokenIssuerCurrent(grant, requiredSharedGatewaySessionGeneration) ||
      (grant.person && !isGatewayAuthPolicyCurrent(grant.person.authPolicy))
      ? null
      : grant;
  } catch {
    return null;
  }
}

export async function preparePairedDeviceAccess(
  access: PairedDeviceAccessReference,
  requiredSharedGatewaySessionGeneration: string | undefined,
  preparedPeerLookup?: Awaited<ReturnType<typeof prepareDeviceTokenBindingLookup>>,
) {
  await loadPairedDevicePairingStoreRecordReadOnly(access.identity.deviceId);
  const lookupPeer = preparedPeerLookup ?? (await prepareDeviceTokenBindingLookup());
  return resolvePairedDeviceAccessGrant(access, requiredSharedGatewaySessionGeneration, lookupPeer);
}

export async function verifyGatewayDeviceToken(
  params: Parameters<typeof verifyDeviceToken>[0] & { expectedVerifiedIdentity?: string },
) {
  const { expectedVerifiedIdentity, ...credential } = params;
  const verified = await verifyDeviceToken(credential);
  if (
    verified.ok &&
    (expectedVerifiedIdentity !== undefined ||
      verified.person?.authPolicy.authMethod === "trusted-proxy") &&
    (expectedVerifiedIdentity === undefined ||
      !verified.person?.authPolicy.verifiedIdentity ||
      !matchesVerifiedIdentity(
        verified.person.authPolicy.verifiedIdentity,
        expectedVerifiedIdentity,
      ))
  ) {
    return { ok: false, reason: "person-identity-mismatch" };
  }
  return verified.ok && verified.person && !isGatewayAuthPolicyCurrent(verified.person.authPolicy)
    ? { ok: false, reason: "person-policy-changed" }
    : verified;
}
