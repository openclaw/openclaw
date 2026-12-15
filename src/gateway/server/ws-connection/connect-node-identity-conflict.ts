import type { NodeConnectivityResult, NodeSession } from "../../node-session.types.js";
import { formatPeerTextForLog } from "../../ws-log.js";
import { resolvePinnedClientMetadata } from "./connect-device-metadata.js";

/** How long a registered node gets to answer a ping before a newcomer may replace it. */
const NODE_IDENTITY_LIVENESS_PROBE_MS = 2_000;

type NodeIdentityRegistry = {
  get(nodeId: string): NodeSession | undefined;
  checkConnectivity(nodeId: string, timeoutMs?: number): Promise<NodeConnectivityResult>;
};

/** One side of a shared device identity, as reported to the operator and the refused node. */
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

export type NodeIdentityHolderCheck =
  | { kind: "none" }
  | { kind: "replacement"; holder: NodeSession }
  | { kind: "conflict"; holder: NodeSession };

/**
 * Classifies a node connect against the session that already holds its device identity.
 *
 * One node replacing its own socket keeps its platform and device family, so a
 * newcomer that matches the holder stays a replacement, as upstream intends. A
 * newcomer that would be a metadata change against a holder that still answers a
 * ping is a second machine running from a copied state directory: admitting it
 * files a metadata change that evicts the holder, which then does the same in
 * return. A holder that does not answer is a stale socket and may be replaced.
 */
export async function checkNodeIdentityHolder(params: {
  registry: NodeIdentityRegistry;
  nodeId: string;
  connId: string;
  claim: NodeIdentityClaim;
  probeTimeoutMs?: number;
}): Promise<NodeIdentityHolderCheck> {
  const { registry, nodeId, connId, claim } = params;
  const holder = registry.get(nodeId);
  if (!holder || holder.connId === connId) {
    return { kind: "none" };
  }
  const { platformMismatch, deviceFamilyMismatch } = resolvePinnedClientMetadata({
    clientId: claim.clientId,
    clientMode: claim.clientMode,
    claimedPlatform: claim.platform,
    claimedDeviceFamily: claim.deviceFamily,
    pairedPlatform: holder.platform,
    pairedDeviceFamily: holder.deviceFamily,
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

function describePeer(peer: NodeIdentityPeer): string {
  const fields = [
    `name=${formatPeerTextForLog(peer.displayName ?? "<none>")}`,
    `platform=${formatPeerTextForLog(peer.platform ?? "<none>")}`,
    `family=${formatPeerTextForLog(peer.deviceFamily ?? "<none>")}`,
    `ip=${peer.remoteIp ?? "unknown-ip"}`,
  ];
  if (peer.connId) {
    fields.push(`conn=${peer.connId}`);
  }
  if (peer.connectedAtMs !== undefined) {
    fields.push(`since=${new Date(peer.connectedAtMs).toISOString()}`);
  }
  return fields.join(" ");
}

/** The refusal both the refused node and the gateway log carry; it names both machines. */
export function formatNodeIdentityConflictMessage(params: {
  deviceId: string;
  holder: NodeIdentityPeer;
  refused: NodeIdentityPeer;
}): string {
  return (
    `device identity already in use by a live node connection: device=${params.deviceId} ` +
    `holder=[${describePeer(params.holder)}] refused=[${describePeer(params.refused)}]; ` +
    "two nodes started from one copied state directory share this identity, " +
    "so give one of them its own state directory and pair it separately"
  );
}

/** Logged when a live node connection is replaced; a repeating line names a shared identity. */
export function formatNodeIdentityReplacementMessage(params: {
  deviceId: string;
  previous: NodeIdentityPeer;
  replacement: NodeIdentityPeer;
}): string {
  return (
    `node connection replaced under the same device identity: device=${params.deviceId} ` +
    `previous=[${describePeer(params.previous)}] replacement=[${describePeer(params.replacement)}]; ` +
    "if this repeats, two hosts are running from one copied state directory"
  );
}
