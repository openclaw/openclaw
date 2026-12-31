import type { NodeConnectivityResult, NodeSession } from "../../node-session.types.js";
import { formatPeerTextForLog } from "../../ws-log.js";
import { resolvePinnedClientMetadata } from "./connect-device-metadata.js";

/** How long a registered node gets to answer a ping before a newcomer may replace it. */
const NODE_IDENTITY_LIVENESS_PROBE_MS = 2_000;

type NodeIdentityRegistry = {
  get(nodeId: string): NodeSession | undefined;
  checkConnectivity(nodeId: string, timeoutMs?: number): Promise<NodeConnectivityResult>;
};

/** One side of a shared device identity, as reported in the Gateway log. */
type NodeIdentityPeer = {
  connId?: string;
  displayName?: string;
  platform?: string;
  deviceFamily?: string;
  remoteIp?: string;
  connectedAtMs?: number;
};

type NodeIdentityClaim = {
  clientId?: string;
  clientMode?: string;
  platform?: string;
  deviceFamily?: string;
};

/** The platform and device family the approved pairing pinned for this device. */
type NodeIdentityPin = {
  platform?: string;
  deviceFamily?: string;
};

export type NodeIdentityHolderCheck =
  | { kind: "none" }
  | { kind: "replacement"; holder: NodeSession }
  | { kind: "conflict"; holder: NodeSession };

/**
 * Classifies a node connect against the session that already holds its device identity.
 *
 * The decision uses the approved pairing pin, by the same comparison metadata
 * pinning makes, never the holder's own reported metadata: a claim the pin admits
 * (an omitted family against an unpinned family included) is one node replacing
 * its socket, as upstream intends. A claim that would file a metadata change while
 * the holder still answers a ping is a second machine running from a copied state
 * directory: admitting it files a change that evicts the holder, which then does
 * the same in return. A holder that does not answer is a stale socket and may be
 * replaced.
 */
export async function checkNodeIdentityHolder(params: {
  registry: NodeIdentityRegistry;
  nodeId: string;
  connId: string;
  claim: NodeIdentityClaim;
  pinned: NodeIdentityPin;
  probeTimeoutMs?: number;
}): Promise<NodeIdentityHolderCheck> {
  const { registry, nodeId, connId, claim, pinned } = params;
  const holder = registry.get(nodeId);
  if (!holder || holder.connId === connId) {
    return { kind: "none" };
  }
  const { platformMismatch, deviceFamilyMismatch } = resolvePinnedClientMetadata({
    clientId: claim.clientId,
    clientMode: claim.clientMode,
    claimedPlatform: claim.platform,
    claimedDeviceFamily: claim.deviceFamily,
    pairedPlatform: pinned.platform,
    pairedDeviceFamily: pinned.deviceFamily,
  });
  if (!platformMismatch && !deviceFamilyMismatch) {
    return { kind: "replacement", holder };
  }
  const probe = await registry.checkConnectivity(
    nodeId,
    params.probeTimeoutMs ?? NODE_IDENTITY_LIVENESS_PROBE_MS,
  );
  if (!probe.ok || registry.get(nodeId) !== holder) {
    return { kind: "none" };
  }
  return { kind: "conflict", holder };
}

export function nodeIdentityPeerFromSession(session: NodeSession): NodeIdentityPeer {
  return {
    connId: session.connId,
    displayName: session.displayName,
    platform: session.platform,
    deviceFamily: session.deviceFamily,
    remoteIp: session.remoteIp,
    connectedAtMs: session.connectedAtMs,
  };
}

function describePeerIdentity(peer: NodeIdentityPeer): string[] {
  return [
    `name=${formatPeerTextForLog(peer.displayName ?? "<none>")}`,
    `platform=${formatPeerTextForLog(peer.platform ?? "<none>")}`,
    `family=${formatPeerTextForLog(peer.deviceFamily ?? "<none>")}`,
  ];
}

/** Every field, connection details included; for the Gateway log only. */
function describePeer(peer: NodeIdentityPeer): string {
  const fields = [...describePeerIdentity(peer), `ip=${peer.remoteIp ?? "unknown-ip"}`];
  if (peer.connId) {
    fields.push(`conn=${peer.connId}`);
  }
  if (peer.connectedAtMs !== undefined) {
    fields.push(`since=${new Date(peer.connectedAtMs).toISOString()}`);
  }
  return fields.join(" ");
}

const NODE_IDENTITY_CONFLICT_REMEDY =
  "two nodes started from one copied state directory share this identity, " +
  "so give one of them its own state directory and pair it separately";

/** The Gateway log line for a refusal; it names both connections in full. */
export function formatNodeIdentityConflictMessage(params: {
  deviceId: string;
  holder: NodeIdentityPeer;
  refused: NodeIdentityPeer;
}): string {
  return (
    `device identity already in use by a live node connection: device=${params.deviceId} ` +
    `holder=[${describePeer(params.holder)}] refused=[${describePeer(params.refused)}]; ` +
    NODE_IDENTITY_CONFLICT_REMEDY
  );
}

/**
 * The refusal sent to the refused node. It carries the name and platform of each
 * side but not the holder's address, connection id or connection time, which only
 * an operator with read access sees.
 */
export function formatNodeIdentityConflictRefusal(params: {
  deviceId: string;
  holder: NodeIdentityPeer;
  refused: NodeIdentityPeer;
}): string {
  return (
    `device identity already in use by a live node connection: device=${params.deviceId} ` +
    `holder=[${describePeerIdentity(params.holder).join(" ")}] ` +
    `refused=[${describePeerIdentity(params.refused).join(" ")}]; ` +
    NODE_IDENTITY_CONFLICT_REMEDY
  );
}

/**
 * Logged when a node connect would replace a live connection under the same
 * identity. It is written before admission completes, so it describes the
 * attempt; a repeating line names a shared identity.
 */
export function formatNodeIdentityReplacementAttemptMessage(params: {
  deviceId: string;
  previous: NodeIdentityPeer;
  incoming: NodeIdentityPeer;
}): string {
  return (
    `node connect would replace a live connection under the same device identity: device=${params.deviceId} ` +
    `previous=[${describePeer(params.previous)}] incoming=[${describePeer(params.incoming)}]; ` +
    "if this repeats, two hosts are running from one copied state directory"
  );
}
