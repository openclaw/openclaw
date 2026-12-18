import { createHash } from "node:crypto";
import { readConfigMachineStateRowInDatabase } from "../state/config-machine-state-row.js";
import { writeConfigMachineStateInDatabase } from "../state/config-machine-state-write.js";
import type { OpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { approveDevicePairingInWorker } from "./device-pairing-approval.kernel.js";
import { removePairedDeviceRoleInWorker } from "./device-pairing-core.kernel.js";
import type {
  ApproveDevicePairingResult,
  DevicePairingAccessMetadata,
} from "./device-pairing-core.types.js";
import { resolveMemberOperatorGrantChange } from "./device-pairing-identity.js";
import {
  loadDevicePairingStateForMutation,
  resolveRequestedDeviceRoles,
} from "./device-pairing-state.kernel.js";
import { persistDevicePairingStoreState } from "./device-pairing-store.js";
import { createDeviceAuthToken, getDeviceOperatorPerson } from "./device-pairing-token-utils.js";
import type {
  DeviceOperatorPerson,
  OpenClawIdNodePairingProvenance,
} from "./device-pairing.types.js";
import type { EngineConnection } from "./sql-connection.js";

type NodeListing = Pick<OpenClawIdNodePairingProvenance, "peerKey" | "authority">;

const receiptKey = ({ peerKey, authority }: NodeListing) =>
  `devicePairing.openclawIdNode.${peerKey}.${createHash("sha256")
    .update(JSON.stringify([authority.clawId, authority.rootPub, authority.listedSeq]))
    .digest("hex")}`;

export function consumeOpenClawIdNodePairingInWorker(
  db: EngineConnection,
  listing: NodeListing,
): boolean {
  const key = receiptKey(listing);
  if (readConfigMachineStateRowInDatabase(db, key)) {
    return false;
  }
  writeConfigMachineStateInDatabase(db, key, true);
  return true;
}

type OpenClawIdNodePairingInput = {
  requestId: string;
  peerKey: string;
  authority: OpenClawIdNodePairingProvenance["authority"];
  deviceId: string;
  publicKey: string;
  commands: string[];
  caps: string[];
  permissions?: Record<string, boolean>;
  displayName: string;
  accessMetadata?: DevicePairingAccessMetadata;
  nowMs: number;
};

export function approveOpenClawIdNodeInWorker(
  db: EngineConnection,
  input: OpenClawIdNodePairingInput,
): ApproveDevicePairingResult {
  const state = loadDevicePairingStateForMutation(input.nowMs);
  const pending = state.pendingById[input.requestId];
  if (
    !pending ||
    pending.deviceId !== input.deviceId ||
    pending.publicKey !== input.publicKey ||
    pending.clientMode !== "node" ||
    pending.isRepair ||
    state.pairedByDeviceId[pending.deviceId] ||
    pending.scopes?.length ||
    resolveRequestedDeviceRoles(pending).some((role) => role !== "node") ||
    pending.role !== "node"
  ) {
    return null;
  }
  const claimed = consumeOpenClawIdNodePairingInWorker(db, input);
  if (!claimed) {
    return null;
  }
  const result = approveDevicePairingInWorker(
    input.requestId,
    {
      approvedVia: "openclaw-id-node",
      accessMetadata: input.accessMetadata,
    },
    input.nowMs,
  );
  if (result?.status !== "approved") {
    throw new Error("Node pairing approval changed inside its transaction");
  }
  result.device.tokens!.node!.approval = {
    approvedVia: "openclaw-id-node",
    peerKey: input.peerKey,
    authority: input.authority,
  };
  result.device.nodeSurface = {
    displayName: input.displayName,
    commands: input.commands,
    caps: input.caps,
    ...(input.permissions ? { permissions: input.permissions } : {}),
    createdAtMs: input.nowMs,
    approvedAtMs: input.nowMs,
  };
  const approvedState = loadDevicePairingStateForMutation(input.nowMs);
  approvedState.pairedByDeviceId[input.deviceId] = result.device;
  persistDevicePairingStoreState(approvedState, undefined, "paired");
  return result;
}

export function removeOpenClawIdNodePairingsInWorker(
  input: {
    peerKeys: readonly string[];
    sources?: readonly OpenClawIdNodePairingProvenance[];
    nowMs: number;
  },
  context: { database: OpenClawStateDatabase },
): string[] {
  const peers = new Set(input.peerKeys);
  const removed: string[] = [];
  const state = loadDevicePairingStateForMutation(input.nowMs);
  for (const device of Object.values(state.pairedByDeviceId)) {
    const provenance = device.tokens?.node?.approval;
    if (
      !provenance ||
      !peers.has(provenance.peerKey) ||
      (input.sources &&
        !input.sources.some(
          (source) =>
            source.peerKey === provenance.peerKey &&
            source.authority.clawId === provenance.authority.clawId &&
            source.authority.rootPub === provenance.authority.rootPub &&
            source.authority.listedSeq === provenance.authority.listedSeq,
        ))
    ) {
      continue;
    }
    if (
      removePairedDeviceRoleInWorker(
        {
          deviceId: device.deviceId,
          role: "node",
          nowMs: input.nowMs,
        },
        context,
      )
    ) {
      removed.push(device.deviceId);
    }
  }
  return removed;
}

export function setOpenClawIdMemberOperatorGrantInWorker(input: {
  deviceId: string;
  publicKey: string;
  scopes: string[];
  nowMs: number;
}): boolean {
  const state = loadDevicePairingStateForMutation(input.nowMs);
  const device = state.pairedByDeviceId[input.deviceId];
  const token = device?.tokens?.operator;
  const change = resolveMemberOperatorGrantChange(device, input.publicKey, input.scopes);
  if (!device || !token || !change) {
    return false;
  }
  const person: DeviceOperatorPerson | undefined = getDeviceOperatorPerson(token);
  state.pairedByDeviceId[input.deviceId] = {
    ...device,
    scopes: change.approvedScopes,
    approvedScopes: change.approvedScopes,
    tokens: {
      ...device.tokens,
      operator:
        token.revokedAtMs === undefined
          ? createDeviceAuthToken({
              role: "operator",
              scopes: change.tokenScopes,
              person: person ? { ...person, deviceScopes: change.tokenScopes } : undefined,
              existing: token,
              preserveExistingIssuer: true,
              now: input.nowMs,
              rotatedAtMs: input.nowMs,
            })
          : { ...token, scopes: change.tokenScopes },
    },
  };
  persistDevicePairingStoreState(state, undefined, "paired");
  return true;
}
