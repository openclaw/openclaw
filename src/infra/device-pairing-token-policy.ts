import { isDeepStrictEqual } from "node:util";
import { normalizeDeviceAuthScopes } from "../shared/device-auth.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import {
  listApprovedPairedDeviceRoles,
  resolveApprovedDeviceScopeBaseline,
} from "./device-pairing-identity.js";
import { deviceAuthTokenForWire } from "./device-pairing-token-utils.js";
import type { DeviceAuthToken, PairedDevice } from "./device-pairing.types.js";
import { verifyPairingToken } from "./pairing-token.js";

export type DeviceTokenVerification = {
  ok: boolean;
  reason?: string;
  issuer?: DeviceAuthToken["issuer"];
  person?: DeviceAuthToken["person"];
};
const SHARED_GATEWAY_AUTH_ISSUER_KIND = "shared-gateway-auth";
const BROWSER_DEVICE_CLIENT_IDS = new Set(["openclaw-control-ui", "webchat-ui"]);
const BROWSER_DEVICE_CLIENT_MODE = "webchat";

function isBrowserRelatedPairedDevice(device: Pick<PairedDevice, "clientId" | "clientMode">) {
  const clientMode = device.clientMode?.trim().toLowerCase();
  if (clientMode === BROWSER_DEVICE_CLIENT_MODE) {
    return true;
  }
  const clientId = device.clientId?.trim().toLowerCase();
  return clientId ? BROWSER_DEVICE_CLIENT_IDS.has(clientId) : false;
}

function deviceTokenIssuerMatches(
  entry: Pick<DeviceAuthToken, "issuer">,
  issuer: DeviceAuthToken["issuer"] | undefined,
): boolean {
  if (!issuer) {
    return !entry.issuer;
  }
  return entry.issuer?.kind === issuer.kind && entry.issuer.generation === issuer.generation;
}

export function isDeviceTokenIssuerCurrent(
  entry: Pick<DeviceAuthToken, "issuer">,
  requiredSharedGatewaySessionGeneration: string | undefined,
): boolean {
  return (
    entry.issuer?.kind !== SHARED_GATEWAY_AUTH_ISSUER_KIND ||
    (requiredSharedGatewaySessionGeneration !== undefined &&
      deviceTokenIssuerMatches(entry, {
        kind: SHARED_GATEWAY_AUTH_ISSUER_KIND,
        generation: requiredSharedGatewaySessionGeneration,
      }))
  );
}

export function scopesWithinApprovedDeviceBaseline(params: {
  role: string;
  scopes: readonly string[];
  approvedScopes: readonly string[] | null;
}): boolean {
  if (!params.approvedScopes) {
    return false;
  }
  return roleScopesAllow({
    role: params.role,
    requestedScopes: params.scopes,
    allowedScopes: params.approvedScopes,
  });
}

export function verifyPairedDeviceToken(
  device: PairedDevice | null,
  params: {
    token: string;
    role: string;
    scopes: string[];
    requiredSharedGatewaySessionGeneration?: string;
  },
): DeviceTokenVerification {
  if (!device) {
    return { ok: false, reason: "device-not-paired" };
  }
  const role = params.role.trim();
  if (!role) {
    return { ok: false, reason: "role-missing" };
  }
  const entry = device.tokens?.[role];
  if (!entry) {
    return { ok: false, reason: "token-missing" };
  }
  if (entry.revokedAtMs) {
    return { ok: false, reason: "token-revoked" };
  }
  if (!verifyPairingToken(params.token, deviceAuthTokenForWire(entry))) {
    return { ok: false, reason: "token-mismatch" };
  }
  if (!isDeviceTokenIssuerCurrent(entry, params.requiredSharedGatewaySessionGeneration)) {
    return { ok: false, reason: "issuer-generation-stale" };
  }
  if (
    !entry.issuer &&
    !entry.person &&
    params.requiredSharedGatewaySessionGeneration !== undefined &&
    isBrowserRelatedPairedDevice(device)
  ) {
    return { ok: false, reason: "legacy-browser-token" };
  }
  const approvedScopes = resolveApprovedDeviceScopeBaseline(device);
  if (
    !scopesWithinApprovedDeviceBaseline({
      role,
      scopes: entry.person?.deviceScopes ?? entry.scopes,
      approvedScopes,
    })
  ) {
    return { ok: false, reason: "scope-mismatch" };
  }
  const requestedScopes = normalizeDeviceAuthScopes(params.scopes);
  if (!roleScopesAllow({ role, requestedScopes, allowedScopes: entry.scopes })) {
    return { ok: false, reason: "scope-mismatch" };
  }
  return {
    ok: true,
    ...(entry.issuer ? { issuer: entry.issuer } : {}),
    ...(entry.person ? { person: entry.person } : {}),
  };
}

function comparablePerson(person: DeviceAuthToken["person"]) {
  return person && { ...person, deviceScopes: normalizeDeviceAuthScopes(person.deviceScopes) };
}

export function reusablePairedDeviceToken(
  device: PairedDevice | null,
  params: {
    role: string;
    scopes: string[];
    authenticatedToken?: string;
    issuer?: DeviceAuthToken["issuer"];
    person?: DeviceAuthToken["person"];
    approval?: DeviceAuthToken["approval"];
  },
): DeviceAuthToken | null {
  const role = params.role.trim();
  const existing = device?.tokens?.[role];
  const approvedScopes = device ? resolveApprovedDeviceScopeBaseline(device) : null;
  const requestedScopes = normalizeDeviceAuthScopes(params.scopes);
  return device &&
    role &&
    listApprovedPairedDeviceRoles(device).includes(role) &&
    existing &&
    !existing.revokedAtMs &&
    scopesWithinApprovedDeviceBaseline({
      role,
      scopes: params.person?.deviceScopes ?? requestedScopes,
      approvedScopes,
    }) &&
    scopesWithinApprovedDeviceBaseline({
      role,
      scopes: existing.person?.deviceScopes ?? existing.scopes,
      approvedScopes,
    }) &&
    isDeepStrictEqual(comparablePerson(existing.person), comparablePerson(params.person)) &&
    (params.authenticatedToken !== undefined
      ? verifyPairingToken(params.authenticatedToken, deviceAuthTokenForWire(existing))
      : !params.person ||
        isDeepStrictEqual(normalizeDeviceAuthScopes(existing.scopes), requestedScopes)) &&
    deviceTokenIssuerMatches(existing, params.issuer) &&
    (!params.approval || isDeepStrictEqual(existing.approval, params.approval)) &&
    roleScopesAllow({
      role,
      requestedScopes,
      allowedScopes: existing.scopes,
    })
    ? existing
    : null;
}
