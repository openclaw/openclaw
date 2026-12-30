import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isIrohEndpointKey,
  isNodeDiscoveryOrigin,
  type DiscoveryRouteCheckpoint,
  type IrohEndpointKey,
} from "../../packages/openclaw-id-protocol/src/index.js";

export type NodeV2Pin = {
  hostname: string;
  clawId: string;
  generation: string;
  bindingDigest: string;
  inviteId: string;
};
export type NodeV2Link = NodeV2Pin & { secret: string };
export type NodeV2Target = NodeV2Pin & {
  v: 2;
  discoveryUrl: string;
  relayUrl: string;
  requestId: string;
  grantId: string;
  scopeDigest: string;
  peerKey: IrohEndpointKey;
  nodeKeyId: string;
  route: DiscoveryRouteCheckpoint;
};

export function isNodeDigest(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

export function isNodeRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{16,256}$/.test(value);
}

export function isNodeIdField(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 256 &&
    Boolean(value.trim()) &&
    value !== "." &&
    value !== ".."
  );
}

function parsePin(value: Record<string, unknown>): NodeV2Pin {
  const { hostname, clawId, generation, bindingDigest, inviteId } = value;
  if (
    typeof hostname !== "string" ||
    hostname.length > 253 ||
    !hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    !isNodeIdField(clawId) ||
    !isNodeIdField(generation) ||
    !isNodeDigest(bindingDigest) ||
    typeof inviteId !== "string" ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(inviteId)
  ) {
    throw new Error("Invalid OpenClaw ID v2 node invitation; copy a fresh link from the owner.");
  }
  return { hostname, clawId, generation, bindingDigest, inviteId };
}

export function parseNodeV2Link(text: string): NodeV2Link {
  const url = text.length <= 4096 ? URL.parse(text) : null;
  const fragment = new URLSearchParams(url?.hash.slice(1));
  const secret = fragment.get("secret");
  if (
    !url ||
    url.protocol !== "openclaw-node:" ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.pathname !== "/join" ||
    fragment.size !== 6 ||
    fragment.get("v") !== "2" ||
    !isNodeDigest(secret)
  ) {
    throw new Error("Invalid OpenClaw ID v2 node invitation; copy a fresh link from the owner.");
  }
  return { ...parsePin({ ...Object.fromEntries(fragment), hostname: url.hostname }), secret };
}

export function parseNodeV2Target(value: Record<string, unknown>): NodeV2Target {
  const pin = parsePin(value);
  const { discoveryUrl, relayUrl, requestId, grantId, scopeDigest, peerKey, nodeKeyId, route } =
    value;
  if (
    value.v !== 2 ||
    typeof discoveryUrl !== "string" ||
    !isNodeDiscoveryOrigin(discoveryUrl) ||
    typeof relayUrl !== "string" ||
    !isNodeDiscoveryOrigin(relayUrl) ||
    !isNodeRequestId(requestId) ||
    !isNodeIdField(grantId) ||
    !isNodeDigest(scopeDigest) ||
    !isIrohEndpointKey(peerKey) ||
    !isNodeDigest(nodeKeyId) ||
    !isRecord(route) ||
    route.bindingDigest !== pin.bindingDigest ||
    typeof route.revision !== "number" ||
    !Number.isSafeInteger(route.revision) ||
    route.revision < 0 ||
    !isNodeDigest(route.routeDigest)
  ) {
    throw new Error("Invalid OpenClaw ID v2 node target; re-join this node");
  }
  return {
    v: 2,
    ...pin,
    discoveryUrl: new URL(discoveryUrl).origin,
    relayUrl: new URL(relayUrl).href,
    requestId,
    grantId,
    scopeDigest,
    peerKey,
    nodeKeyId,
    route: {
      bindingDigest: pin.bindingDigest,
      revision: route.revision,
      routeDigest: route.routeDigest,
    },
  };
}
