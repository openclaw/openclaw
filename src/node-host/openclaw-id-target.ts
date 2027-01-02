import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  clampFreshnessState,
  isClawId,
  isEd25519PublicKey,
  isKeyFingerprint,
  isNodeDiscoveryOrigin,
  parseStatement,
  type BindingEvidence,
  type ClawPin,
  type FreshnessState,
  sameGeneration,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { parseNodeV2Target, type NodeV2Target } from "./openclaw-id-v2-target.js";

export type NodeV1Target = {
  v?: never;
  hostname: string;
  pin: ClawPin & { claw_id: string };
  evidence: BindingEvidence;
  relayUrl: string;
  discoveryUrl: string;
  freshness?: FreshnessState;
};

export type NodeHostOpenClawIdTarget = NodeV1Target | NodeV2Target;
export type SavedNodeV1Target = Omit<NodeV1Target, "discoveryUrl"> & {
  discoveryUrl?: string;
};

export type SavedNodeHostOpenClawIdTarget = SavedNodeV1Target | NodeV2Target;

export function parseNodeHostOpenClawIdTarget(value: unknown): NodeHostOpenClawIdTarget {
  return dialableNodeHostOpenClawIdTarget(parseSavedNodeHostOpenClawIdTarget(value));
}

export function dialableNodeHostOpenClawIdTarget(
  target: SavedNodeHostOpenClawIdTarget,
): NodeHostOpenClawIdTarget {
  const { discoveryUrl } = target;
  if (discoveryUrl === undefined) {
    throw new Error(
      "OpenClaw ID Discovery origin is missing; ask the owner to remove this node on the Access page, then re-join this node with a new link and --discovery-url",
    );
  }
  return { ...target, discoveryUrl };
}

export function parseSavedNodeHostOpenClawIdTarget(value: unknown): SavedNodeHostOpenClawIdTarget {
  if (isRecord(value) && value.v !== undefined) {
    return parseNodeV2Target(value);
  }
  if (
    !isRecord(value) ||
    typeof value.hostname !== "string" ||
    !value.hostname ||
    !isRecord(value.pin) ||
    !isClawId(value.pin.claw_id) ||
    !isKeyFingerprint(value.pin.root_fp) ||
    typeof value.pin.binding_seq !== "number" ||
    !Number.isSafeInteger(value.pin.binding_seq) ||
    value.pin.binding_seq < 1 ||
    !isRecord(value.evidence) ||
    !isEd25519PublicKey(value.evidence.root_pub) ||
    typeof value.relayUrl !== "string"
  ) {
    throw new Error("invalid OpenClaw ID node target");
  }
  const relayUrl = parseNodeRelayUrl(value.relayUrl);
  if (!relayUrl) {
    throw new Error("invalid OpenClaw ID relay URL");
  }
  const discoveryUrl =
    value.discoveryUrl === undefined ? undefined : parseNodeDiscoveryOrigin(value.discoveryUrl);
  let freshness: FreshnessState | undefined;
  if (value.freshness !== undefined) {
    const stored = value.freshness;
    if (!isRecord(stored) || stored.claw_id !== value.pin.claw_id) {
      throw new Error("invalid OpenClaw ID node freshness state");
    }
    const marker = stored.snapshot;
    if (marker === null) {
      freshness = { claw_id: stored.claw_id, snapshot: null };
    } else {
      if (
        !isRecord(marker) ||
        !isNonNegativeInteger(marker.seq) ||
        !isNonNegativeInteger(marker.issued_at) ||
        !isNonNegativeInteger(marker.binding_seq) ||
        (marker.k_gw !== undefined && !isEd25519PublicKey(marker.k_gw))
      ) {
        throw new Error("invalid OpenClaw ID node freshness state");
      }
      freshness = {
        claw_id: stored.claw_id,
        snapshot: {
          seq: marker.seq,
          issued_at: marker.issued_at,
          binding_seq: marker.binding_seq,
          ...(marker.k_gw !== undefined ? { k_gw: marker.k_gw } : {}),
        },
      };
    }
  }
  if (value.pin.k_gw !== undefined && !isEd25519PublicKey(value.pin.k_gw)) {
    throw new Error("invalid OpenClaw ID node pin");
  }
  const binding = parseStatement(value.evidence.binding, "ServerBinding");
  if (
    !binding.ok ||
    binding.statement.body.binding_seq !== value.pin.binding_seq ||
    binding.statement.body.claw_id !== value.pin.claw_id ||
    binding.statement.body.hostname !== value.hostname ||
    (value.pin.k_gw !== undefined && binding.statement.body.k_gw !== value.pin.k_gw)
  ) {
    throw new Error("invalid OpenClaw ID ServerBinding");
  }
  return {
    hostname: value.hostname,
    pin: {
      claw_id: value.pin.claw_id,
      root_fp: value.pin.root_fp,
      binding_seq: value.pin.binding_seq,
      ...(value.pin.k_gw !== undefined ? { k_gw: value.pin.k_gw } : {}),
    },
    evidence: { root_pub: value.evidence.root_pub, binding: binding.statement },
    relayUrl,
    ...(discoveryUrl ? { discoveryUrl } : {}),
    ...(freshness ? { freshness: clampFreshnessState(freshness, value.pin.binding_seq) } : {}),
  };
}

export function parseNodeRelayUrl(value: unknown): string | undefined {
  const relay = typeof value === "string" ? URL.parse(value) : null;
  if (
    !relay ||
    !["https:", "http:"].includes(relay.protocol) ||
    relay.username ||
    relay.password ||
    relay.hash
  ) {
    return undefined;
  }
  return relay.href;
}

export function parseNodeDiscoveryOrigin(value: unknown): string {
  if (typeof value !== "string" || !isNodeDiscoveryOrigin(value)) {
    throw new Error("invalid OpenClaw ID Discovery origin");
  }
  return new URL(value).origin;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function sameNodeHostOpenClawIdIdentity(
  a: SavedNodeHostOpenClawIdTarget,
  b: SavedNodeHostOpenClawIdTarget,
): boolean {
  if (a.v === 2 || b.v === 2) {
    return (
      a.v === 2 &&
      b.v === 2 &&
      a.hostname === b.hostname &&
      a.clawId === b.clawId &&
      sameGeneration(a, b) &&
      a.bindingDigest === b.bindingDigest &&
      a.inviteId === b.inviteId &&
      a.requestId === b.requestId &&
      a.grantId === b.grantId &&
      a.scopeDigest === b.scopeDigest &&
      a.peerKey === b.peerKey &&
      a.nodeKeyId === b.nodeKeyId
    );
  }
  return (
    a.hostname === b.hostname && a.pin.claw_id === b.pin.claw_id && a.pin.root_fp === b.pin.root_fp
  );
}

export function sameNodeHostOpenClawIdScope(
  a: SavedNodeHostOpenClawIdTarget,
  b: SavedNodeHostOpenClawIdTarget,
): boolean {
  return sameNodeHostOpenClawIdIdentity(a, b) && a.discoveryUrl === b.discoveryUrl;
}
