import { randomUUID } from "node:crypto";
import {
  GATEWAY_CLIENT_IDS,
  normalizeGatewayClientName,
} from "../../packages/gateway-protocol/src/client-info.js";
import { normalizeDeviceAuthScopes } from "../shared/device-auth.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import type { OpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { revokeDeviceBootstrapTokensForDeviceInDatabase } from "./device-bootstrap.worker-kernel.js";
import { permitsDeviceManagementTarget } from "./device-pairing-access.js";
import type {
  RequestDevicePairingResult,
  PairedDeviceMetadataPatch,
  PrunedSupersededPairedDevice,
} from "./device-pairing-core.types.js";
import {
  listApprovedPairedDeviceRoles,
  resolveNodePairingGeneration,
  type NodePairingGeneration,
} from "./device-pairing-identity.js";
import { requestDevicePairingMutationAdmission } from "./device-pairing-mutation.worker.js";
import { mergeDevicePairingRoles, normalizeDevicePairingRole } from "./device-pairing-roles.js";
import {
  loadDevicePairingStateForMutation,
  mergeDevicePairingScopes,
  preserveDeviceRoleScopes,
  resolvePairingRequestExpiry,
  resolveRequestedDeviceRoles,
  sameDevicePairingStringSet,
} from "./device-pairing-state.kernel.js";
import {
  persistDevicePairingStoreState as persistState,
  updatePairedDeviceInTransaction,
} from "./device-pairing-store.js";
import type {
  DevicePairingPendingRecord,
  DevicePairingPendingRequest,
  DevicePairingStoreState,
  PairedDevice,
} from "./device-pairing.types.js";

function canRefreshPendingDevicePairingRequest(
  existing: DevicePairingPendingRequest,
  incoming: Omit<DevicePairingPendingRequest, "requestId" | "ts" | "isRepair">,
): boolean {
  if (existing.publicKey !== incoming.publicKey) {
    return false;
  }
  if (existing.browserOrigin !== incoming.browserOrigin) {
    return false;
  }
  if (normalizeDevicePairingRole(existing.role) !== normalizeDevicePairingRole(incoming.role)) {
    return false;
  }
  const incomingRoles = resolveRequestedDeviceRoles(incoming);
  const existingRoles = resolveRequestedDeviceRoles(existing);
  const incomingScopes = normalizeDeviceAuthScopes(incoming.scopes);
  const existingScopes = normalizeDeviceAuthScopes(existing.scopes);
  if (
    sameDevicePairingStringSet(existingRoles, incomingRoles) &&
    sameDevicePairingStringSet(existingScopes, incomingScopes)
  ) {
    return true;
  }
  const existingRoleSet = new Set(existingRoles);
  if (!incomingRoles.every((role) => existingRoleSet.has(role))) {
    return false;
  }
  return incomingScopes.every((scope) =>
    incomingRoles.some((role) =>
      roleScopesAllow({
        role,
        requestedScopes: [scope],
        allowedScopes: existingScopes,
      }),
    ),
  );
}

function refreshPendingDevicePairingRequest(
  existing: DevicePairingPendingRecord,
  incoming: Omit<DevicePairingPendingRequest, "requestId" | "ts" | "isRepair">,
  isRepair: boolean,
  nowMs: number,
): DevicePairingPendingRecord {
  return {
    ...existing,
    publicKey: incoming.publicKey,
    displayName: incoming.displayName ?? existing.displayName,
    platform: incoming.platform ?? existing.platform,
    deviceFamily: incoming.deviceFamily ?? existing.deviceFamily,
    clientId: incoming.clientId ?? existing.clientId,
    clientMode: incoming.clientMode ?? existing.clientMode,
    browserOrigin: existing.browserOrigin,
    remoteIp: incoming.remoteIp ?? existing.remoteIp,
    silent: Boolean(existing.silent && incoming.silent),
    isRepair: existing.isRepair || isRepair,
    ts: existing.ts,
    refreshedAtMs: nowMs,
  };
}

function toPublicPendingDevicePairingRequest(
  pending: DevicePairingPendingRecord,
): DevicePairingPendingRequest {
  const { refreshedAtMs: _refreshedAtMs, ...request } = pending;
  return request;
}

export function requestDevicePairingInWorker(
  req: Omit<DevicePairingPendingRequest, "requestId" | "ts" | "isRepair">,
  nowMs: number,
): RequestDevicePairingResult {
  const state = loadDevicePairingStateForMutation(nowMs);
  const deviceId = req.deviceId.trim();
  if (!deviceId) {
    throw new Error("deviceId required");
  }
  const isRepair = Boolean(state.pairedByDeviceId[deviceId]);
  const pendingForDevice = Object.values(state.pendingById)
    .filter((pending) => pending.deviceId === deviceId)
    .toSorted((left, right) => right.ts - left.ts);
  const latestPending = pendingForDevice[0];
  let request: DevicePairingPendingRecord;
  let created = false;
  if (
    pendingForDevice.length === 1 &&
    latestPending &&
    canRefreshPendingDevicePairingRequest(latestPending, req)
  ) {
    request = refreshPendingDevicePairingRequest(latestPending, req, isRepair, nowMs);
  } else {
    for (const pending of pendingForDevice) {
      delete state.pendingById[pending.requestId];
    }
    const role =
      normalizeDevicePairingRole(req.role) ??
      normalizeDevicePairingRole(latestPending?.role) ??
      undefined;
    request = {
      requestId: randomUUID(),
      deviceId,
      publicKey: req.publicKey,
      displayName: req.displayName,
      platform: req.platform,
      deviceFamily: req.deviceFamily,
      clientId: req.clientId,
      clientMode: req.clientMode,
      browserOrigin: req.browserOrigin,
      role,
      roles: mergeDevicePairingRoles(
        ...pendingForDevice.flatMap((pending) => [pending.roles, pending.role]),
        req.roles,
        req.role,
        role,
      ),
      scopes: mergeDevicePairingScopes(
        ...pendingForDevice.map((pending) => pending.scopes),
        req.scopes,
      ),
      remoteIp: req.remoteIp,
      silent: Boolean(req.silent && pendingForDevice.every((pending) => pending.silent === true)),
      isRepair,
      ts: nowMs,
    };
    created = true;
  }
  state.pendingById[request.requestId] = request;
  persistState(state, undefined, "pending");
  const superseded = created
    ? pendingForDevice
        .filter((pending) => pending.requestId !== request.requestId)
        .map((pending) => ({ requestId: pending.requestId, deviceId: pending.deviceId }))
    : [];
  return {
    status: "pending",
    request: toPublicPendingDevicePairingRequest(request),
    created,
    expiresAtMs: resolvePairingRequestExpiry(request.refreshedAtMs ?? request.ts),
    ...(superseded.length > 0 ? { superseded } : {}),
  };
}

export function rejectDevicePairingInWorker(
  database: OpenClawStateDatabase,
  requestId: string,
  nowMs: number,
  permittedPersonalOwner?: string | null,
): { requestId: string; deviceId: string } | null {
  const state = loadDevicePairingStateForMutation(nowMs);
  const pending = state.pendingById[requestId];
  if (
    !pending ||
    !permitsDeviceManagementTarget(state.pairedByDeviceId[pending.deviceId], permittedPersonalOwner)
  ) {
    return null;
  }
  delete state.pendingById[requestId];
  persistState(state, undefined, "pending");
  revokeDeviceBootstrapTokensForDeviceInDatabase(database, {
    deviceId: pending.deviceId,
    publicKey: pending.publicKey,
    nowMs,
  });
  return { requestId, deviceId: pending.deviceId };
}

function removePairedDeviceRecord(state: DevicePairingStoreState, deviceId: string): void {
  delete state.pairedByDeviceId[deviceId];
  for (const [requestId, pending] of Object.entries(state.pendingById)) {
    if (pending.deviceId === deviceId) {
      delete state.pendingById[requestId];
    }
  }
}

export function removePairedDeviceInWorker(
  database: OpenClawStateDatabase,
  deviceId: string,
  nowMs: number,
  permittedPersonalOwner?: string | null,
): { deviceId: string } | null {
  const state = loadDevicePairingStateForMutation(nowMs);
  const normalized = deviceId.trim();
  const paired = state.pairedByDeviceId[normalized];
  if (!normalized || !paired || !permitsDeviceManagementTarget(paired, permittedPersonalOwner)) {
    return null;
  }
  removeDeviceAndRevokeBootstrap(database, state, normalized, paired.publicKey, nowMs);
  return { deviceId: normalized };
}

function removeDeviceAndRevokeBootstrap(
  database: OpenClawStateDatabase,
  state: DevicePairingStoreState,
  deviceId: string,
  publicKey: string,
  nowMs: number,
): void {
  removePairedDeviceRecord(state, deviceId);
  persistState(state, undefined, "both", { clearApnsNodeIds: [deviceId] });
  if (publicKey) {
    revokeDeviceBootstrapTokensForDeviceInDatabase(database, {
      deviceId,
      publicKey,
      nowMs,
    });
  }
}

const PERSISTENT_IDENTITY_CLIENT_IDS = new Set<string>([
  GATEWAY_CLIENT_IDS.CONTROL_UI,
  GATEWAY_CLIENT_IDS.WEBCHAT_UI,
  GATEWAY_CLIENT_IDS.BROWSER_COPILOT,
  GATEWAY_CLIENT_IDS.MACOS_APP,
  GATEWAY_CLIENT_IDS.LINUX_APP,
]);

function silentPairingClusterKey(
  device: Pick<PairedDevice, "clientId" | "clientMode" | "displayName">,
): string | null {
  if (PERSISTENT_IDENTITY_CLIENT_IDS.has(normalizeGatewayClientName(device.clientId) ?? "")) {
    return null;
  }
  const clientId = device.clientId?.trim().toLowerCase() ?? "";
  const clientMode = device.clientMode?.trim().toLowerCase() ?? "";
  const displayName = device.displayName?.trim().toLowerCase() ?? "";
  if (!clientId && !clientMode && !displayName) {
    return null;
  }
  return `${clientId}\0${clientMode}\0${displayName}`;
}

const PRUNE_RECENT_APPROVAL_GRACE_MS = 60_000;

export function pruneSupersededSilentPairedDevicesInWorker(params: {
  deviceId: string;
  protectedDeviceIds: readonly string[];
  nowMs: number;
}): PrunedSupersededPairedDevice[] {
  const state = loadDevicePairingStateForMutation(params.nowMs);
  const anchor = state.pairedByDeviceId[params.deviceId.trim()];
  if (!anchor || anchor.approvedVia !== "silent") {
    return [];
  }
  const anchorKey = silentPairingClusterKey(anchor);
  if (!anchorKey) {
    return [];
  }
  const nowMs = params.nowMs;
  const protectedDeviceIds = new Set(params.protectedDeviceIds);
  const removed: PrunedSupersededPairedDevice[] = [];
  for (const device of Object.values(state.pairedByDeviceId)) {
    if (device.deviceId === anchor.deviceId) {
      continue;
    }
    if (device.approvedVia !== "silent") {
      continue;
    }
    if (silentPairingClusterKey(device) !== anchorKey) {
      continue;
    }
    if (nowMs - device.approvedAtMs < PRUNE_RECENT_APPROVAL_GRACE_MS) {
      continue;
    }
    if (protectedDeviceIds.has(device.deviceId)) {
      continue;
    }
    removePairedDeviceRecord(state, device.deviceId);
    removed.push({
      deviceId: device.deviceId,
      roles: listApprovedPairedDeviceRoles(device),
    });
  }
  if (removed.length === 0) {
    return [];
  }
  requestDevicePairingMutationAdmission({
    kind: "pairing-prune",
    deviceIds: removed.map((entry) => entry.deviceId),
  });
  persistState(state, undefined, "both", {
    clearApnsNodeIds: removed.map((entry) => entry.deviceId),
  });
  return removed;
}

export function removePairedDeviceRoleInWorker(
  params: {
    permittedPersonalOwner?: string | null;
    deviceId: string;
    role: string;
    nowMs: number;
  },
  { database }: { database: OpenClawStateDatabase },
): { deviceId: string; role: string; removedDevice: boolean } | null {
  const state = loadDevicePairingStateForMutation(params.nowMs);
  const normalizedDeviceId = params.deviceId.trim();
  const role = normalizeDevicePairingRole(params.role);
  const device = state.pairedByDeviceId[normalizedDeviceId];
  if (
    !device ||
    !role ||
    !listApprovedPairedDeviceRoles(device).includes(role) ||
    !permitsDeviceManagementTarget(device, params.permittedPersonalOwner)
  ) {
    return null;
  }

  const tokens = { ...device.tokens };
  delete tokens[role];
  const remainingRoles = listApprovedPairedDeviceRoles(device).filter((entry) => entry !== role);
  if (remainingRoles.length === 0) {
    removeDeviceAndRevokeBootstrap(
      database,
      state,
      normalizedDeviceId,
      device.publicKey,
      params.nowMs,
    );
    return { deviceId: normalizedDeviceId, role, removedDevice: true };
  }

  for (const [requestId, pending] of Object.entries(state.pendingById)) {
    if (pending.deviceId !== normalizedDeviceId) {
      continue;
    }
    const pendingRoles = resolveRequestedDeviceRoles(pending);
    if (!pendingRoles.includes(role)) {
      continue;
    }
    const nextPendingRoles = pendingRoles.filter((entry) => entry !== role);
    if (nextPendingRoles.length === 0) {
      delete state.pendingById[requestId];
      continue;
    }
    const pendingScopes = Array.isArray(pending.scopes)
      ? mergeDevicePairingScopes(
          ...nextPendingRoles.map((entry) => preserveDeviceRoleScopes(entry, pending.scopes)),
        )
      : undefined;
    state.pendingById[requestId] = {
      ...pending,
      role: nextPendingRoles[0],
      roles: nextPendingRoles,
      scopes: pendingScopes,
    };
  }

  const scopeBaseline = device.approvedScopes ?? device.scopes;
  const preservedScopes = Array.isArray(scopeBaseline)
    ? mergeDevicePairingScopes(
        ...remainingRoles.map((entry) => preserveDeviceRoleScopes(entry, scopeBaseline)),
      )
    : undefined;
  const next: PairedDevice = {
    ...device,
    role: remainingRoles[0],
    roles: remainingRoles,
    ...(preservedScopes !== undefined
      ? { scopes: preservedScopes, approvedScopes: preservedScopes }
      : {}),
    tokens: Object.keys(tokens).length > 0 ? tokens : undefined,
  };
  if (role === "node") {
    delete next.nodeSurface;
    delete next.pendingNodeSurface;
  }
  state.pairedByDeviceId[normalizedDeviceId] = next;
  persistState(state, undefined, "both");
  return { deviceId: normalizedDeviceId, role, removedDevice: false };
}

export function updatePairedDeviceMetadataInWorker(
  deviceId: string,
  patch: Partial<PairedDeviceMetadataPatch>,
  accessIdentity?: import("./device-pairing-access.js").DevicePairingAccessIdentity,
  permittedPersonalOwner?: string | null,
): boolean {
  return updatePairedDeviceInTransaction(deviceId, (device) => {
    if (
      !device ||
      !permitsDeviceManagementTarget(device, permittedPersonalOwner) ||
      (accessIdentity &&
        (device.publicKey !== accessIdentity.publicKey ||
          device.approvedAtMs !== accessIdentity.approvedAtMs))
    ) {
      return { value: false };
    }
    const next: Partial<PairedDeviceMetadataPatch> = {};
    for (const key of [
      "displayName",
      "operatorLabel",
      "platform",
      "clientId",
      "clientMode",
      "remoteIp",
      "lastSeenAtMs",
      "lastSeenReason",
    ] as const) {
      if (key in patch) {
        Object.assign(next, { [key]: patch[key] });
      }
    }
    return { value: true, patch: next };
  });
}

export function updatePairedDevicePresenceInWorker(
  deviceId: string,
  patch: { lastSeenAtMs: number; lastSeenReason: string },
  expectedPairingGeneration: NodePairingGeneration,
): boolean {
  return updatePairedDeviceInTransaction(deviceId, (device) => {
    const currentPairingGeneration = resolveNodePairingGeneration(device);
    if (
      !device ||
      expectedPairingGeneration.nodeId !== device.deviceId ||
      currentPairingGeneration?.key !== expectedPairingGeneration.key
    ) {
      return { value: false };
    }
    return {
      value: true,
      patch: { lastSeenAtMs: patch.lastSeenAtMs, lastSeenReason: patch.lastSeenReason },
    };
  });
}
