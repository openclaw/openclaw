import type { NodeConnectivityResult, NodeSession } from "../../node-session.types.js";
import { formatPeerTextForLog } from "../../ws-log.js";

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

export type NodeIdentityHolderCheck =
  | { kind: "none" }
  | { kind: "replacement"; holder: NodeSession }
  | { kind: "conflict"; holder: NodeSession };

/**
 * Classifies a metadata claim on a device identity against the live node
 * session that already holds that identity.
 *
 * The caller passes the approved-metadata verdict it already holds (from
 * `resolveDeviceMetadataVerdict`, the metadata owner), so the pin is compared once.
 * A claim the pin admits is one node replacing its socket. A claim that would
 * change the pin while the holder still answers a ping comes from a second
 * machine running from a copied state directory: admitting it, or approving the
 * change it filed, evicts the holder, which then files the change back. A holder
 * that does not answer is a stale socket and may be replaced.
 *
 * `connId` is the claiming connection, when there is one; an approval has none.
 */
export async function checkNodeIdentityHolder(params: {
  registry: NodeIdentityRegistry;
  nodeId: string;
  connId?: string;
  metadataChange: boolean;
  probeTimeoutMs?: number;
}): Promise<NodeIdentityHolderCheck> {
  const { registry, nodeId, connId } = params;
  const holder = registry.get(nodeId);
  if (!holder || (connId !== undefined && holder.connId === connId)) {
    return { kind: "none" };
  }
  if (!params.metadataChange) {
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
 * The refusal of an approval for a pending metadata change while another live
 * node holds the identity. It names the holder without its connection details;
 * approving once the holder has stopped is the deliberate handover.
 */
export function formatNodeIdentityApprovalRefusal(params: {
  deviceId: string;
  holder: NodeIdentityPeer;
  requested: NodeIdentityPeer;
}): string {
  return (
    `device metadata change not approved: a live node connection holds this identity: device=${params.deviceId} ` +
    `holder=[${describePeerIdentity(params.holder).join(" ")}] ` +
    `requested=[${describePeerIdentity(params.requested).join(" ")}]; ` +
    "approving would disconnect the holder, so stop the holder first to hand the identity over, " +
    "or give the requesting node its own state directory and pair it separately"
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
