import { isDeepStrictEqual as equal } from "node:util";
import {
  MAX_MEMBER_PEER_KEYS,
  MAX_OWNER_DEVICE_PEER_KEYS,
  nativeMlDsa87,
  prepareGrantSnapshot,
  prepareClawBinding,
  type BindingRequest,
  signDiscoveryProjection,
  signDiscoveryRoute,
  signGrantPublication,
  verifyDiscoveryProjection,
  verifyDiscoveryRoute,
  type Bytes,
  type DiscoveryCheckpoint,
  type DiscoveryProjection,
  type DiscoveryRouteCheckpoint,
  type GrantInventory,
  type IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { ClientRecoveryTrustSource, ClientTrust } from "./client-recovery-operations.js";
import { matchesInventory } from "./joint-binding.js";

type SetupRequest = Extract<BindingRequest, { kind: "setup" }>;
type Peers = readonly IrohEndpointKey[];
type Listing = {
  membershipRevision: number;
  inventory: GrantInventory;
  owners: readonly { deviceKey: string; peers: Peers }[];
  members: readonly { grantId: string; role: string; peers: Peers }[];
  nodes: readonly { grantId: string; peer: IrohEndpointKey }[];
  serverKey: IrohEndpointKey;
};
type Head = {
  checkpoint: DiscoveryCheckpoint;
  route: DiscoveryRouteCheckpoint;
  serverKey: IrohEndpointKey;
};
type Evidence =
  | { publication: string; projection: string; route?: string }
  | { route: string; publication?: never };
export type GrantDelivery = {
  accepted: Head | null;
  pending: { target: Head; evidence: Evidence; receipt?: string; request?: SetupRequest } | null;
};
export type GrantPublisher = {
  inputs(binding: ClientTrust["binding"]): Listing | null;
  sign(bindingDigest: string, message: Bytes): Promise<Bytes>;
  read(clawId: string, signal: AbortSignal): Promise<Head | null>;
  send(
    clawId: string,
    evidence: Evidence,
    signal: AbortSignal,
    receipt?: string,
    request?: SetupRequest,
  ): Promise<Head>;
};
function check(value: unknown): asserts value {
  if (!value) {
    throw new Error("OpenClaw ID publication evidence unavailable or changed");
  }
}
function project(input: Listing): DiscoveryProjection {
  const grants = new Map(
    input.inventory.subjects
      .filter((s) => s.grant.role === "member")
      .map((s) => [s.grant.grantId, s.grant.accountId]),
  );
  const devices = new Set(
    input.inventory.subjects
      .find((s) => s.grant.role === "owner")
      ?.devices.map((d) => d.keys.ed25519),
  );
  const nodes = new Set(input.inventory.nodes.map((n) => n.grantId));
  const members = input.members.map(({ grantId, role, peers }) => {
    const accountId = grants.get(grantId);
    check(accountId && grants.delete(grantId) && peers.length <= MAX_MEMBER_PEER_KEYS);
    return { accountId, role };
  });
  check(!grants.size);
  const ownerPeerKeys = input.owners.flatMap(({ deviceKey, peers }) => {
    check(devices.delete(deviceKey) && peers.length <= MAX_OWNER_DEVICE_PEER_KEYS);
    return peers;
  });
  const nodePeerKeys = input.nodes.map(({ grantId, peer }) => {
    check(nodes.delete(grantId));
    return peer;
  });
  check(!devices.size && !nodes.size);
  const memberPeerKeys = input.members.flatMap((m) => m.peers);
  check(![...ownerPeerKeys, ...memberPeerKeys, ...nodePeerKeys].includes(input.serverKey));
  return { members, ownerPeerKeys, memberPeerKeys, nodePeerKeys };
}
export async function planDelivery(
  trust: ClientTrust,
  source: ClientRecoveryTrustSource,
  receipt?: string,
  request?: SetupRequest,
) {
  const publisher = source.publication;
  const binding = trust.publicBinding;
  const { bindingDigest } = trust.binding;
  const delivery = trust.delivery;
  check(publisher && binding && !trust.pendingReset && delivery);
  const previous = delivery.accepted;
  check(Boolean(receipt) === (previous?.checkpoint.bindingDigest !== bindingDigest));
  const input = structuredClone(publisher.inputs(trust.binding));
  check(input && matchesInventory(trust, input.inventory, source));
  const { membershipRevision, inventory, serverKey } = input;
  const { grantDigest } = await prepareGrantSnapshot({ ...binding, bindingDigest }, inventory);
  const rows = project(input);
  const sign = (bytes: Bytes) => publisher.sign(bindingDigest, bytes);
  const state = { binding, bindingDigest, previous: previous?.checkpoint ?? null };
  const routeState = { binding, bindingDigest, previous: previous?.route ?? null };
  const route =
    receipt || previous?.serverKey !== serverKey
      ? await signDiscoveryRoute(routeState, serverKey, sign)
      : undefined;
  const routing = route ? await verifyDiscoveryRoute(routeState, route, nativeMlDsa87) : null;
  check(!route || routing);
  const routeHead = routing?.checkpoint ?? previous?.route;
  check(routeHead);
  let evidence: Evidence;
  let checkpoint: DiscoveryCheckpoint;
  if (
    route &&
    !receipt &&
    previous &&
    previous.checkpoint.membershipRevision === membershipRevision &&
    previous.checkpoint.grantDigest === grantDigest
  ) {
    evidence = { route };
    checkpoint = previous.checkpoint;
  } else {
    const publication = await signGrantPublication(
      state,
      { membershipRevision, grantDigest, issuedAtMs: Date.now() },
      sign,
    );
    const projection = await signDiscoveryProjection(state, publication, rows, sign, nativeMlDsa87);
    const verified = await verifyDiscoveryProjection(state, publication, projection, nativeMlDsa87);
    check(verified);
    checkpoint = verified.checkpoint;
    evidence = {
      publication,
      projection,
      ...(route ? { route } : {}),
    };
  }
  const pending = {
    target: { checkpoint, route: routeHead, serverKey },
    evidence,
    ...(receipt ? { receipt } : {}),
    ...(request ? { request } : {}),
  };
  return {
    pending,
    guard() {
      check(
        source.publication === publisher &&
          equal(publisher.inputs(trust.binding), input) &&
          matchesInventory(trust, inventory, source),
      );
    },
  };
}

export async function deliver(
  trust: ClientTrust,
  source: ClientRecoveryTrustSource,
  signal: AbortSignal,
  assertRegistered: () => void,
) {
  const publisher = source.publication;
  const binding = trust.publicBinding;
  const { clawId, bindingDigest } = trust.binding;
  const pending = trust.delivery?.pending;
  check(publisher && binding && pending && !trust.pendingReset);
  const { target, evidence } = pending;
  const previous = trust.delivery?.accepted;
  check(
    target.checkpoint.bindingDigest === bindingDigest &&
      target.route.bindingDigest === bindingDigest,
  );
  const remote = await publisher.read(clawId, signal);
  if (equal(remote, target)) {
    return target;
  }
  check(equal(remote, previous));
  if (!previous) {
    check(pending.request?.kind === "setup" && pending.receipt);
    const setup = await prepareClawBinding(pending.request);
    check(
      setup.bindingDigest === bindingDigest && (await setup.verify(pending.receipt, nativeMlDsa87)),
    );
  }
  assertRegistered();
  const input = structuredClone(publisher.inputs(trust.binding));
  check(input);
  const snapshot = await prepareGrantSnapshot({ ...binding, bindingDigest }, input.inventory);
  if (
    input.serverKey !== target.serverKey ||
    input.membershipRevision !== target.checkpoint.membershipRevision ||
    snapshot.grantDigest !== target.checkpoint.grantDigest
  ) {
    return null;
  }
  if (evidence.publication !== undefined) {
    const proof = await verifyDiscoveryProjection(
      { binding, bindingDigest, previous: previous?.checkpoint ?? null },
      evidence.publication,
      evidence.projection,
      nativeMlDsa87,
    );
    const rows = project(input);
    check(
      proof &&
        equal(proof.checkpoint, target.checkpoint) &&
        equal(proof.projection, {
          members: rows.members.toSorted((a, b) => (a.accountId < b.accountId ? -1 : 1)),
          ownerPeerKeys: rows.ownerPeerKeys.toSorted(),
          memberPeerKeys: rows.memberPeerKeys.toSorted(),
          nodePeerKeys: rows.nodePeerKeys.toSorted(),
        }),
    );
  } else {
    check(equal(previous?.checkpoint, target.checkpoint));
  }
  if (evidence.route) {
    const proof = await verifyDiscoveryRoute(
      { binding, bindingDigest, previous: previous?.route ?? null },
      evidence.route,
      nativeMlDsa87,
    );
    check(proof && proof.serverKey === target.serverKey && equal(proof.checkpoint, target.route));
  } else {
    check(equal(previous?.route, target.route) && previous?.serverKey === target.serverKey);
  }
  check(
    source.publication === publisher &&
      equal(input, publisher.inputs(trust.binding)) &&
      matchesInventory(trust, input.inventory, source),
  );
  assertRegistered();
  check(
    equal(
      await publisher.send(
        clawId,
        structuredClone(evidence),
        signal,
        pending.receipt,
        structuredClone(pending.request),
      ),
      target,
    ),
  );
  return target;
}
