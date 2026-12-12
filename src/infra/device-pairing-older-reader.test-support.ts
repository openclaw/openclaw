import { normalizeDeviceAuthScopes } from "../shared/device-auth.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import { normalizeDevicePairingRole } from "./device-pairing-roles.js";
import type { DeviceAuthToken, PairedDevice } from "./device-pairing.types.js";
import { verifyPairingToken } from "./pairing-token.js";

type HistoricalDeviceToken = Omit<DeviceAuthToken, "issuer"> & {
  issuer?: { kind: string; generation: string };
};
type HistoricalPairedDevice = Omit<PairedDevice, "tokens"> & {
  tokens?: Record<string, HistoricalDeviceToken>;
};

export function verifyHistoricalPairedDeviceToken(
  device: HistoricalPairedDevice | null,
  params: {
    token: string;
    role: string;
    scopes: string[];
    requiredSharedGatewaySessionGeneration?: string;
  },
): { ok: boolean; reason?: string; issuer?: HistoricalDeviceToken["issuer"] } {
  if (!device) {
    return { ok: false, reason: "device-not-paired" };
  }
  const role = normalizeDevicePairingRole(params.role);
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
  if (!verifyPairingToken(params.token, entry.token)) {
    return { ok: false, reason: "token-mismatch" };
  }
  if (
    entry.issuer?.kind === "shared-gateway-auth" &&
    entry.issuer.generation !== params.requiredSharedGatewaySessionGeneration
  ) {
    return { ok: false, reason: "issuer-generation-stale" };
  }
  if (
    !entry.issuer &&
    params.requiredSharedGatewaySessionGeneration !== undefined &&
    (device.clientMode?.trim().toLowerCase() === "webchat" ||
      ["openclaw-control-ui", "webchat-ui"].includes(device.clientId?.trim().toLowerCase() ?? ""))
  ) {
    return { ok: false, reason: "legacy-browser-token" };
  }
  const baseline = device.approvedScopes ?? device.scopes;
  const approvedScopes = Array.isArray(baseline) ? normalizeDeviceAuthScopes(baseline) : null;
  if (
    !approvedScopes ||
    !roleScopesAllow({ role, requestedScopes: entry.scopes, allowedScopes: approvedScopes })
  ) {
    return { ok: false, reason: "scope-mismatch" };
  }
  const requestedScopes = normalizeDeviceAuthScopes(params.scopes);
  if (!roleScopesAllow({ role, requestedScopes, allowedScopes: entry.scopes })) {
    return { ok: false, reason: "scope-mismatch" };
  }
  return entry.issuer ? { ok: true, issuer: entry.issuer } : { ok: true };
}
