import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { normalizeDeviceAuthScopes } from "../shared/device-auth.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import type {
  NodePairingGeneration,
  NodePairingState,
  PairedDeviceTokenIdentity,
} from "./device-pairing-core.types.js";
import { mergeDevicePairingRoles, normalizeDevicePairingRole } from "./device-pairing-roles.js";
import { deviceAuthTokenForWire, getDeviceOperatorPerson } from "./device-pairing-token-utils.js";
import type {
  DeviceAuthToken,
  DeviceOperatorPerson,
  PairedDevice,
} from "./device-pairing.types.js";
export type { NodePairingGeneration, NodePairingState } from "./device-pairing-core.types.js";

export function resolveMemberOperatorGrantChange(
  device: PairedDevice | null | undefined,
  publicKey: string,
  roleScopes: readonly string[],
): { approvedScopes: string[]; tokenScopes: string[] } | null {
  const token = device?.tokens?.operator;
  if (
    !device ||
    device.publicKey !== publicKey ||
    !token ||
    !listApprovedPairedDeviceRoles(device).includes("operator")
  ) {
    return null;
  }
  const tokenScopes = normalizeDeviceAuthScopes(roleScopes);
  const current = device.approvedScopes ?? device.scopes ?? [];
  const approvedScopes = normalizeDeviceAuthScopes([
    ...current.filter((scope) => !scope.startsWith("operator.")),
    ...tokenScopes,
  ]);
  return normalizeDeviceAuthScopes(current).join(",") === approvedScopes.join(",") &&
    normalizeDeviceAuthScopes(token.scopes).join(",") === tokenScopes.join(",")
    ? null
    : { approvedScopes, tokenScopes };
}

export function resolveApprovedDeviceScopeBaseline(device: PairedDevice): string[] | null {
  const baseline = device.approvedScopes ?? device.scopes;
  return Array.isArray(baseline) ? normalizeDeviceAuthScopes(baseline) : null;
}

export function resolveAuthenticatedDeviceTokenIdentity(
  device: PairedDevice | null,
  authenticated: { role: string; publicKey: string; token: string; scopes: readonly string[] },
): PairedDeviceTokenIdentity | null {
  if (
    !device ||
    device.publicKey !== authenticated.publicKey ||
    !device.tokens?.[authenticated.role] ||
    deviceAuthTokenForWire(device.tokens[authenticated.role]!) !== authenticated.token
  ) {
    return null;
  }
  const identity = resolvePairedDeviceTokenIdentity(
    device,
    authenticated.role,
    authenticated.scopes,
  );
  return identity ? Object.freeze(identity) : null;
}

function listActiveTokenRoles(
  tokens: Record<string, DeviceAuthToken> | undefined,
): string[] | undefined {
  if (!tokens) {
    return undefined;
  }
  return mergeDevicePairingRoles(
    Object.values(tokens)
      .filter((entry) => !entry.revokedAtMs)
      .map((entry) => entry.role),
  );
}

export function listApprovedPairedDeviceRoles(
  device: Pick<PairedDevice, "role" | "roles">,
): string[] {
  return mergeDevicePairingRoles(device.roles, device.role) ?? [];
}

export function listEffectivePairedDeviceRoles(
  device: Pick<PairedDevice, "role" | "roles" | "tokens">,
): string[] {
  const activeTokenRoles = listActiveTokenRoles(device.tokens);
  if (activeTokenRoles && activeTokenRoles.length > 0) {
    const approvedRoles = new Set(listApprovedPairedDeviceRoles(device));
    return activeTokenRoles.filter((role) => approvedRoles.has(role));
  }
  return [];
}

export function hasEffectivePairedDeviceRole(
  device: Pick<PairedDevice, "role" | "roles" | "tokens">,
  role: string,
): boolean {
  const normalized = normalizeDevicePairingRole(role);
  if (!normalized) {
    return false;
  }
  return listEffectivePairedDeviceRoles(device).includes(normalized);
}

function resolvePairedDeviceTokenIdentity(
  device: PairedDevice | null,
  role: string,
  scopes?: readonly string[],
): PairedDeviceTokenIdentity | null {
  const normalizedRole = normalizeDevicePairingRole(role);
  if (!device || !normalizedRole || !hasEffectivePairedDeviceRole(device, normalizedRole)) {
    return null;
  }
  const token = device.tokens?.[normalizedRole];
  if (!token || token.role !== normalizedRole || token.revokedAtMs) {
    return null;
  }
  if (scopes) {
    const approvedScopes = resolveApprovedDeviceScopeBaseline(device);
    const person: DeviceOperatorPerson | undefined = getDeviceOperatorPerson(token);
    if (
      approvedScopes === null ||
      !roleScopesAllow({
        role: normalizedRole,
        requestedScopes: person?.deviceScopes ?? token.scopes,
        allowedScopes: approvedScopes,
      }) ||
      !roleScopesAllow({
        role: normalizedRole,
        requestedScopes: scopes,
        allowedScopes: token.scopes,
      })
    ) {
      return null;
    }
  }
  const key = sha256Hex(
    [
      device.publicKey,
      device.createdAtMs,
      token.token,
      token.createdAtMs,
      token.rotatedAtMs ?? "",
      token.revokedAtMs ?? "",
    ].join("\0"),
  );
  return { deviceId: device.deviceId, key };
}

export function isPairedDeviceTokenIdentityCurrent(
  device: PairedDevice | null,
  role: string,
  identity: PairedDeviceTokenIdentity,
  scopes: readonly string[],
): boolean {
  const current = resolvePairedDeviceTokenIdentity(device, role, scopes);
  return current !== null && current.deviceId === identity.deviceId && current.key === identity.key;
}

export function resolveNodePairingGeneration(
  device: PairedDevice | null,
): NodePairingGeneration | null {
  if (!device || !hasEffectivePairedDeviceRole(device, "node") || !device.nodeSurface) {
    return null;
  }
  const nodeToken = device.tokens?.node;
  const personalOwnerProfileId = nodeToken?.person?.profileId;
  const nodeSurface = device.nodeSurface;
  const key = sha256Hex(
    [
      device.publicKey,
      device.createdAtMs,
      nodeToken?.token ?? "",
      nodeToken?.revokedAtMs ?? "",
      nodeSurface.createdAtMs,
      nodeSurface.approvedAtMs,
    ].join("\0"),
  );
  return {
    nodeId: device.deviceId,
    key,
    ...(personalOwnerProfileId ? { personalOwnerProfileId } : {}),
  };
}

export function clearNodePairingGenerationState(
  device: PairedDevice,
  previousGeneration: NodePairingGeneration | null,
): void {
  const nextGeneration = resolveNodePairingGeneration(device);
  if (previousGeneration?.key === nextGeneration?.key || !device.nodeSurface) {
    return;
  }
  delete device.nodeSurface.bins;
  delete device.nodeSurface.sessionHost;
}

export function resolveNodePairingState(device: PairedDevice | null): NodePairingState | null {
  const identity = resolvePairedDeviceTokenIdentity(device, "node");
  if (!identity) {
    return null;
  }
  return {
    identity: { nodeId: identity.deviceId, key: identity.key },
    generation: resolveNodePairingGeneration(device),
  };
}

// Bind retries to the enrollment, not activity timestamps or the device key alone.
export function resolveBootstrapRecoveryGeneration(
  device: PairedDevice | null,
): string | undefined {
  if (!device) {
    return undefined;
  }
  const tokens = Object.entries(device.tokens ?? {})
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([role, entry]) => [role, entry.token, entry.revokedAtMs]);
  return sha256Hex(
    JSON.stringify([device.deviceId, device.publicKey, device.approvedAtMs, tokens]),
  );
}
