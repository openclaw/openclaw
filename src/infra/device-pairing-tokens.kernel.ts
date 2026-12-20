import { normalizeDeviceAuthScopes } from "../shared/device-auth.js";
import {
  intersectOperatorScopes,
  resolveMissingRequestedScope,
  roleScopesAllow,
} from "../shared/operator-scope-compat.js";
import { permitsDeviceManagementTarget } from "./device-pairing-access.js";
import type {
  PairedDeviceTokenIdentity,
  RotateDeviceTokenResult,
  RevokeDeviceTokenResult,
} from "./device-pairing-core.types.js";
import {
  clearNodePairingGenerationState,
  isPairedDeviceTokenIdentityCurrent,
  listApprovedPairedDeviceRoles,
  resolveApprovedDeviceScopeBaseline,
  resolveNodePairingGeneration,
} from "./device-pairing-identity.js";
import { requestDevicePairingMutationAdmission } from "./device-pairing-mutation.worker.js";
import { normalizeDevicePairingRole } from "./device-pairing-roles.js";
import { loadDevicePairingStateForMutation } from "./device-pairing-state.kernel.js";
import {
  persistDevicePairingStoreState as persistState,
  updatePairedDeviceInTransaction,
} from "./device-pairing-store.js";
import {
  reusablePairedDeviceToken,
  scopesWithinApprovedDeviceBaseline,
  verifyPairedDeviceToken,
  type DeviceTokenVerification,
} from "./device-pairing-token-policy.js";
import { createDeviceAuthToken, getDeviceOperatorPerson } from "./device-pairing-token-utils.js";
import type {
  DeviceAuthToken,
  DeviceOperatorPerson,
  PairedDevice,
} from "./device-pairing.types.js";

export function verifyDeviceTokenInWorker(params: {
  deviceId: string;
  token: string;
  role: string;
  scopes: string[];
  requiredSharedGatewaySessionGeneration?: string;
  nowMs: number;
}): DeviceTokenVerification {
  return updatePairedDeviceInTransaction<DeviceTokenVerification>(params.deviceId, (device) => {
    const value = verifyPairedDeviceToken(device, params);
    if (!value.ok || !device) {
      return { value };
    }
    const role = params.role.trim();
    const entry = device.tokens![role]!;
    return {
      value,
      patch: {
        tokens: { ...device.tokens, [role]: { ...entry, lastUsedAtMs: params.nowMs } },
        lastSeenAtMs: params.nowMs,
        lastSeenReason: "device-token-auth",
      },
    };
  });
}

export function ensureDeviceTokenInWorker(params: {
  deviceId: string;
  role: string;
  scopes: string[];
  issuer?: DeviceAuthToken["issuer"];
  person?: DeviceOperatorPerson;
  approval?: DeviceAuthToken["approval"];
  nowMs: number;
}): DeviceAuthToken | null {
  return updatePairedDeviceInTransaction<DeviceAuthToken | null>(params.deviceId, (paired) => {
    requestDevicePairingMutationAdmission({ kind: "pairing-token-issuance" });
    const requestedScopes = normalizeDeviceAuthScopes(params.scopes);
    const context = resolveDeviceTokenUpdateContext({
      device: paired,
      role: params.role,
    });
    if (!context || (params.person !== undefined && context.role !== "operator")) {
      return { value: null };
    }
    const { device, role, tokens, existing } = context;
    const previousNodeGeneration = resolveNodePairingGeneration(device);
    const approvedScopes = resolveApprovedDeviceScopeBaseline(device);
    if (
      !scopesWithinApprovedDeviceBaseline({
        role,
        scopes: params.person?.deviceScopes ?? requestedScopes,
        approvedScopes,
      })
    ) {
      return { value: null };
    }
    const reusable = reusablePairedDeviceToken(device, params);
    if (reusable) {
      return { value: reusable };
    }
    const now = params.nowMs;
    const next = createDeviceAuthToken({
      role,
      scopes: requestedScopes,
      issuer: params.issuer,
      person: params.person,
      approval: params.approval,
      existing,
      now,
      rotatedAtMs: existing ? now : undefined,
    });
    tokens[role] = next;
    device.tokens = tokens;
    clearNodePairingGenerationState(device, previousNodeGeneration);
    return { value: next, patch: { tokens, nodeSurface: device.nodeSurface } };
  });
}

function resolveDeviceTokenUpdateContext(params: { device: PairedDevice | null; role: string }): {
  device: PairedDevice;
  role: string;
  tokens: Record<string, DeviceAuthToken>;
  existing: DeviceAuthToken | undefined;
} | null {
  const device = params.device;
  if (!device) {
    return null;
  }
  const role = normalizeDevicePairingRole(params.role);
  if (!role) {
    return null;
  }
  if (!listApprovedPairedDeviceRoles(device).includes(role)) {
    return null;
  }
  const tokens = { ...device.tokens };
  const existing = tokens[role];
  return { device, role, tokens, existing };
}

export function rotateDeviceTokenInWorker(
  params: {
    deviceId: string;
    role: string;
    scopes?: string[];
    permittedPersonalOwner?: string | null;
    callerScopes?: readonly string[];
    nowMs: number;
  },
  onRetiredNodeToken?: (token: { deviceId: string; expectedToken: string }) => void,
): RotateDeviceTokenResult {
  const state = loadDevicePairingStateForMutation(params.nowMs);
  const context = resolveDeviceTokenUpdateContext({
    device: state.pairedByDeviceId[params.deviceId.trim()] ?? null,
    role: params.role,
  });
  if (!context) {
    return { ok: false, reason: "unknown-device-or-role" };
  }
  const { device, role, tokens, existing } = context;
  if (!permitsDeviceManagementTarget(device, params.permittedPersonalOwner)) {
    return { ok: false, reason: "personal-node-owner-mismatch" };
  }
  const previousNodeGeneration = resolveNodePairingGeneration(device);
  const requestedScopes = normalizeDeviceAuthScopes(
    params.scopes ?? existing?.scopes ?? device.scopes,
  );
  const approvedScopes = resolveApprovedDeviceScopeBaseline(device);
  if (!approvedScopes) {
    return { ok: false, reason: "missing-approved-scope-baseline" };
  }
  const person = role === "operator" ? getDeviceOperatorPerson(existing) : undefined;
  if (
    (existing &&
      person &&
      !roleScopesAllow({ role, requestedScopes, allowedScopes: existing.scopes })) ||
    !scopesWithinApprovedDeviceBaseline({
      role,
      scopes: person?.deviceScopes ?? requestedScopes,
      approvedScopes,
    })
  ) {
    return { ok: false, reason: "scope-outside-approved-baseline" };
  }
  if (params.callerScopes) {
    const missingScope = resolveMissingRequestedScope({
      role,
      requestedScopes,
      allowedScopes: params.callerScopes,
    });
    if (missingScope) {
      return { ok: false, reason: "caller-missing-scope", scope: missingScope };
    }
  }
  const now = params.nowMs;
  const next = createDeviceAuthToken({
    role,
    scopes: requestedScopes,
    person:
      person?.authPolicy.verifiedIdentity && params.scopes
        ? {
            ...person,
            deviceScopes: intersectOperatorScopes(person.deviceScopes, requestedScopes),
          }
        : person,
    existing,
    preserveExistingIssuer: true,
    now,
    rotatedAtMs: now,
  });
  tokens[role] = next;
  device.tokens = tokens;
  clearNodePairingGenerationState(device, previousNodeGeneration);
  state.pairedByDeviceId[device.deviceId] = device;
  const retiredNodeToken =
    role === "node" &&
    params.scopes !== undefined &&
    requestedScopes.length === 0 &&
    existing &&
    !scopesWithinApprovedDeviceBaseline({
      role,
      scopes: existing.scopes,
      approvedScopes,
    })
      ? { deviceId: device.deviceId, expectedToken: existing.token }
      : undefined;
  persistState(state, undefined, "paired");
  if (retiredNodeToken) {
    onRetiredNodeToken?.(retiredNodeToken);
  }
  return { ok: true, entry: next };
}

export function revokeDeviceTokenInWorker(params: {
  deviceId: string;
  role: string;
  expectedIdentity?: PairedDeviceTokenIdentity;
  permittedPersonalOwner?: string | null;
  callerScopes?: readonly string[];
  nowMs: number;
}): RevokeDeviceTokenResult {
  const state = loadDevicePairingStateForMutation(params.nowMs);
  const context = resolveDeviceTokenUpdateContext({
    device: state.pairedByDeviceId[params.deviceId.trim()] ?? null,
    role: params.role,
  });
  if (!context || !context.existing) {
    return { ok: false, reason: "unknown-device-or-role" };
  }
  const { device, role, tokens, existing } = context;
  if (!permitsDeviceManagementTarget(device, params.permittedPersonalOwner)) {
    return { ok: false, reason: "personal-node-owner-mismatch" };
  }
  if (
    params.expectedIdentity &&
    !isPairedDeviceTokenIdentityCurrent(device, role, params.expectedIdentity, existing.scopes)
  ) {
    return { ok: false, reason: "unknown-device-or-role" };
  }
  const previousNodeGeneration = resolveNodePairingGeneration(device);
  const targetScopes = normalizeDeviceAuthScopes(
    Array.isArray(existing.scopes) ? existing.scopes : device.scopes,
  );
  if (params.callerScopes) {
    const missingScope = resolveMissingRequestedScope({
      role,
      requestedScopes: targetScopes,
      allowedScopes: params.callerScopes,
    });
    if (missingScope) {
      return { ok: false, reason: "caller-missing-scope", scope: missingScope };
    }
  }
  const entry = { ...existing, revokedAtMs: params.nowMs };
  tokens[role] = entry;
  device.tokens = tokens;
  clearNodePairingGenerationState(device, previousNodeGeneration);
  state.pairedByDeviceId[device.deviceId] = device;
  persistState(state, undefined, "paired");
  return { ok: true, entry };
}
