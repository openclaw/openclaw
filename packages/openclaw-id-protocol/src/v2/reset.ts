import { base64urlToBytes, bytesToBase64url, utf8 } from "../bytes.js";
import { sha256 } from "../crypto.js";
import { canonicalize } from "../jcs.js";
import { prepareClawBinding, signingPair, signature, type ClawBinding } from "./binding.js";
import type { MlDsa87Verifier } from "./browser-device.js";
import {
  verifyDiscoveryProjection,
  verifyDiscoveryRoute,
  type DiscoveryCheckpoint,
  type DiscoveryRouteCheckpoint,
} from "./discovery-projection.js";
import { checkPinnedBinding } from "./grant-publication.js";
import { prepareGrantSnapshot, type GrantInventory } from "./grant-snapshot.js";
import { digest } from "./ownership.js";

export type ResetPredecessor = Readonly<{
  binding: ClawBinding;
  bindingDigest: string;
  checkpoint: DiscoveryCheckpoint;
  route: DiscoveryRouteCheckpoint;
}>;
type ReplacementKeys = Pick<ClawBinding, "generation" | "rootPin" | "ownerKey" | "gatewayKey">;
export type ResetSuccessor = ReplacementKeys & { grantDigest: string };
export type ResetRequest = {
  current: ResetPredecessor;
  successor: ResetSuccessor;
  operationId: string;
  challenge: string;
  audience: string;
};
export type ResetEvidence = { publication: string; projection: string; route: string };

export async function prepareResetSuccessor(
  current: ResetPredecessor,
  inventory: GrantInventory,
  replacement: ReplacementKeys & { grantId: string; recoveryKey: string; scopeDigest: string },
): Promise<ResetSuccessor> {
  const { accountId, clawId, role, ownerKey: oldOwner, gatewayKey: oldGateway } = current.binding;
  const { generation, rootPin, ownerKey, gatewayKey, grantId, recoveryKey, scopeDigest } =
    replacement;
  const keys = new Set([oldOwner, oldGateway, ownerKey, gatewayKey, recoveryKey]);
  if (
    keys.size !== 5 ||
    inventory.subjects.some(
      ({ grant, registration, devices }) =>
        grant.grantId === grantId ||
        (registration && keys.has(registration.recoveryKey)) ||
        devices.some((device) => keys.has(device.keys.mlDsa87)),
    ) ||
    inventory.nodes.some((node) => node.grantId === grantId)
  ) {
    throw new Error("Reset requires fresh independent keys and a new owner grant");
  }
  const oldDigest = current.checkpoint.grantDigest;
  const original = await prepareGrantSnapshot(
    { ...current.binding, bindingDigest: current.bindingDigest },
    inventory,
  );
  if (original.grantDigest !== oldDigest) {
    throw new Error("Stale reset inventory");
  }
  const identity = { accountId, role, clawId, generation, rootPin, bindingDigest: null };
  const { grantDigest } = await prepareGrantSnapshot(identity, {
    subjects: [
      {
        grant: { accountId, role, grantId, scopeDigest },
        registration: { ...identity, grantId, recoveryKey },
        devices: [],
      },
    ],
    nodes: [],
  });
  return { generation, rootPin, ownerKey, gatewayKey, grantDigest };
}

function commitments(current: ResetPredecessor) {
  const { bindingDigest, checkpoint, route } = current;
  if (
    checkpoint.bindingDigest !== bindingDigest ||
    route.bindingDigest !== bindingDigest ||
    !Number.isSafeInteger(checkpoint.membershipRevision) ||
    checkpoint.membershipRevision < 0 ||
    !Number.isSafeInteger(checkpoint.issuedAtMs) ||
    checkpoint.issuedAtMs <= 0 ||
    !Number.isSafeInteger(route.revision) ||
    route.revision < 0
  ) {
    throw new Error("Invalid reset checkpoints");
  }
  return {
    bindingDigest: digest(bindingDigest),
    publicationDigest: digest(checkpoint.publicationDigest),
    grantDigest: digest(checkpoint.grantDigest),
    projectionDigest: digest(checkpoint.projectionDigest),
    routeDigest: digest(route.routeDigest),
    membershipRevision: checkpoint.membershipRevision,
    issuedAtMs: checkpoint.issuedAtMs,
    routeRevision: route.revision,
  };
}

export async function prepareClawReset(request: ResetRequest) {
  const { audience, operationId, challenge } = request;
  const old = { ...request.current.binding };
  const before = commitments(request.current);
  const { ownerKey, gatewayKey, grantDigest, generation, rootPin } = request.successor;
  if (
    Object.keys(request).length !== 5 ||
    Object.keys(request.successor).length !== 5 ||
    typeof operationId !== "string" ||
    !operationId.trim() ||
    operationId.length > 256 ||
    old.generation === generation ||
    old.rootPin === rootPin ||
    before.grantDigest === grantDigest ||
    new Set([old.ownerKey, old.gatewayKey, ownerKey, gatewayKey]).size !== 4
  ) {
    throw new Error("Invalid reset operation or reused authority");
  }
  await checkPinnedBinding(old, before.bindingDigest);
  const setup = await prepareClawBinding({
    kind: "setup",
    initial: {
      role: old.role,
      accountId: old.accountId,
      clawId: old.clawId,
      hostname: old.hostname,
      generation,
      rootPin,
    },
    ownerKey,
    gatewayKey,
    grantDigest,
    challenge,
    audience,
  });
  const { binding, bindingDigest } = setup;
  const state = { binding, bindingDigest, previous: null };
  async function prepareProof(evidence: ResetEvidence, verifier: MlDsa87Verifier) {
    if (Object.keys(evidence).length !== 3) {
      throw new Error("Unexpected reset evidence fields");
    }
    const { publication, projection, route } = evidence;
    const snapshot = await verifyDiscoveryProjection(state, publication, projection, verifier);
    if (!snapshot || Object.values(snapshot.projection).some((list) => list.length !== 0)) {
      throw new Error("Reset requires a verified empty Discovery projection");
    }
    const server = await verifyDiscoveryRoute(state, route, verifier);
    if (!server) {
      throw new Error("Reset requires a verified successor route");
    }
    const successor = Object.freeze({
      binding,
      bindingDigest,
      checkpoint: snapshot.checkpoint,
      route: server.checkpoint,
      serverKey: server.serverKey,
    });
    const after = commitments(successor);
    const transition = canonicalize({
      v: 2,
      kind: "reset-remote-access",
      profile: "ML-DSA-87",
      before,
      after,
      operationId,
      challenge,
      audience,
    });
    const transcript = "openclaw/reset-remote-access/v2\0" + transition;
    const resetDigest = bytesToBase64url(await sha256(utf8(transcript)));
    const pair = signingPair(binding, {
      ...setup.owner,
      intent: "accept-reset",
      challenge: resetDigest,
    });
    async function verify(text: string) {
      try {
        if (typeof text !== "string" || text.length > 49152) {
          return null;
        }
        const proof: unknown = JSON.parse(text);
        if (
          !proof ||
          typeof proof !== "object" ||
          !("owner" in proof) ||
          !("gateway" in proof) ||
          !("currentGateway" in proof)
        ) {
          return null;
        }
        const owner = signature(proof.owner);
        const gateway = signature(proof.gateway);
        const currentGateway = signature(proof.currentGateway);
        if (
          text !== canonicalize({ binding, owner, gateway, currentGateway }) ||
          !(await verifier.verify(
            base64urlToBytes(old.gatewayKey),
            utf8(transcript),
            base64urlToBytes(currentGateway),
          )) ||
          !(await pair.verify(owner, gateway, verifier))
        ) {
          return null;
        }
        return successor;
      } catch {
        return null;
      }
    }
    return Object.freeze({
      resetDigest,
      owner: pair.owner,
      gateway: pair.gateway,
      currentGateway: utf8(transcript),
      verify,
    });
  }
  return Object.freeze({ binding, bindingDigest, prepareProof });
}
