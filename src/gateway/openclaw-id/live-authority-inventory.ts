import { isDeepStrictEqual as equal } from "node:util";
import {
  bytesToBase64url,
  canonicalize,
  prepareGrantSnapshot,
  sha256,
  utf8,
  initialTrustPin,
  gatewayKeyId,
  kitKeyId,
  nodeKeyId,
  nodeScopeDigest,
  memberScopeDigest,
  isIrohEndpointKey,
  MAX_MEMBER_PEER_KEYS,
  MAX_MEMBERS,
  MAX_NODES,
  MAX_OWNER_DEVICES,
  type GrantInventory,
  type IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { checkPinnedBinding } from "../../../packages/openclaw-id-protocol/src/v2/grant-publication.js";
import { CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES } from "../../shared/device-bootstrap-profile.js";
import { recoveryMembership } from "./client-recovery-operations.js";
import type { ClientTrust, Subject } from "./client-trust.js";
import { verifyPendingReset } from "./publication-reset.js";

export async function ownerScopeDigest() {
  return bytesToBase64url(
    await sha256(utf8(canonicalize(CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES))),
  );
}
export function subjectGrant({ registration, member }: Subject, ownerScope: string) {
  const { accountId, grantId, role } = registration;
  if ((role === "member") !== Boolean(member) || (role !== "owner" && role !== "member")) {
    throw new Error("Invalid OpenClaw ID subject");
  }
  return { accountId, grantId, role, scopeDigest: member?.scopeDigest ?? ownerScope };
}
export function liveInventory(
  subjects: Subject[],
  nodes: NonNullable<ClientTrust["nodes"]>,
  ownerScope: string,
): GrantInventory {
  return {
    subjects: subjects.map((subject) => {
      const { registration, devices } = subject;
      const grant = subjectGrant(subject, ownerScope);
      if (
        devices.some((d) => d.scopeDigest !== grant.scopeDigest) ||
        devices.length > (subject.member ? MAX_MEMBER_PEER_KEYS : MAX_OWNER_DEVICES)
      ) {
        throw new Error("Invalid OpenClaw ID device inventory");
      }
      return {
        grant,
        registration: registration.recoveryKey ? registration : null,
        devices: devices.map(({ keys, scopeDigest }) => ({ keys, scopeDigest })),
      };
    }),
    nodes: nodes.map(({ nodeId, grantId, keyId, scopeDigest }) => ({
      nodeId,
      grantId,
      keyId,
      scopeDigest,
    })),
  };
}
export function publicationListing(
  subjects: Subject[],
  nodes: NonNullable<ClientTrust["nodes"]>,
  ownerScope: string,
  membershipRevision: number,
  serverKey: IrohEndpointKey,
) {
  const inventory = liveInventory(subjects, nodes, ownerScope);
  const owners = subjects.flatMap((s) =>
    s.registration.role === "owner"
      ? s.devices.map(({ keys, peerKey }) => ({ deviceKey: keys.ed25519, peers: [peerKey] }))
      : [],
  );
  const members = subjects.flatMap((s) =>
    s.member
      ? [
          {
            grantId: s.registration.grantId,
            role: s.member.role,
            peers: s.devices.map((d) => d.peerKey),
          },
        ]
      : [],
  );
  return {
    membershipRevision,
    inventory,
    owners,
    members,
    nodes: nodes.map((n) => ({ grantId: n.grantId, peer: n.peerKey })),
    serverKey,
  };
}
export async function validateLiveTrust(trust: ClientTrust, scopeDigest: string) {
  const { publicBinding: binding, delivery, subjects, revision, nodes = [] } = trust;
  const owner = subjects.find((s) => s.registration.role === "owner");
  if (
    !binding ||
    !delivery ||
    !owner ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    subjects.length > MAX_MEMBERS + 1 ||
    nodes.length > MAX_NODES
  ) {
    throw new Error("Invalid OpenClaw ID inventory");
  }
  const { clawId, generation, rootPin, accountId } = binding;
  const { bindingDigest } = trust.binding;
  await checkPinnedBinding(binding, bindingDigest);
  if (
    !equal(trust.binding, { clawId, generation, rootPin, bindingDigest }) ||
    (binding.revision === 0 &&
      rootPin !==
        (await initialTrustPin(
          { clawId, generation, accountId },
          await kitKeyId("ownership", binding.ownerKey),
          await gatewayKeyId(binding.gatewayKey),
        ))) ||
    trust.digest !== (await recoveryMembership(trust.binding, revision, subjects, nodes)).digest
  ) {
    throw new Error("OpenClaw ID binding or membership changed");
  }
  const context = { ...binding, bindingDigest };
  if (binding.revision === 0) {
    const initial = await prepareGrantSnapshot(
      context,
      liveInventory([{ ...owner, devices: [] }], [], scopeDigest),
    );
    if (initial.grantDigest !== binding.grantDigest) {
      throw new Error("OpenClaw ID initial grant mismatch");
    }
  }
  const current = await prepareGrantSnapshot(context, liveInventory(subjects, nodes, scopeDigest));
  if (!current.recoveryGrant(accountId) || (!delivery.accepted && !delivery.pending)) {
    throw new Error("Missing OpenClaw ID owner authority");
  }
  const peers = new Set<string>();
  const signers = new Set([binding.ownerKey, binding.gatewayKey]);
  const ed = new Set<string>();
  function unique(set: Set<string>, id: string) {
    if (set.has(id)) {
      throw new Error("OpenClaw ID key already enrolled");
    }
    set.add(id);
  }
  for (const subject of subjects) {
    const { registration, member } = subject;
    if (
      !equal(registration, {
        ...trust.binding,
        accountId: registration.accountId,
        role: registration.role,
        grantId: registration.grantId,
        recoveryKey: registration.recoveryKey,
      }) ||
      (member && (await memberScopeDigest(member.role)) !== member.scopeDigest)
    ) {
      throw new Error("Invalid OpenClaw ID member scope");
    }
    if (registration.recoveryKey) {
      unique(signers, registration.recoveryKey);
    }
  }
  for (const node of nodes) {
    if (
      node.keyId !== (await nodeKeyId(node.keys)) ||
      node.scopeDigest !== (await nodeScopeDigest(node.description))
    ) {
      throw new Error("Invalid OpenClaw ID node grant");
    }
  }
  for (const device of [...subjects.flatMap((s) => s.devices), ...nodes]) {
    if (
      !isIrohEndpointKey(device.peerKey) ||
      device.peerKey === delivery.accepted?.serverKey ||
      device.peerKey === delivery.pending?.target.serverKey
    ) {
      throw new Error("Invalid OpenClaw ID peer");
    }
    unique(peers, device.peerKey);
    unique(signers, device.keys.mlDsa87);
    unique(ed, device.keys.ed25519);
  }
  if (trust.pendingReset) {
    await verifyPendingReset(trust);
  }
  for (const head of [trust.pendingReset ? null : delivery.accepted, delivery.pending?.target]) {
    if (!head) {
      continue;
    }
    const { membershipRevision, grantDigest } = head.checkpoint;
    if (
      !Number.isSafeInteger(membershipRevision) ||
      membershipRevision < 1 ||
      membershipRevision > revision ||
      head.route.bindingDigest !== bindingDigest ||
      head.checkpoint.bindingDigest !== bindingDigest ||
      grantDigest !==
        (membershipRevision === revision
          ? current.grantDigest
          : head === delivery.pending?.target
            ? trust.stagedGrantDigest
            : trust.previousGrantDigest)
    ) {
      throw new Error("OpenClaw ID inventory checkpoint mismatch");
    }
  }
  return binding;
}
