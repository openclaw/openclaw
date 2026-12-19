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
  type GrantInventory,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { checkPinnedBinding } from "../../../packages/openclaw-id-protocol/src/v2/grant-publication.js";
import { CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES } from "../../shared/device-bootstrap-profile.js";
import { recoveryMembership } from "./client-recovery-operations.js";
import type { ClientTrust } from "./client-trust.js";
import { verifyPendingReset } from "./publication-reset.js";

export async function ownerScopeDigest() {
  return bytesToBase64url(
    await sha256(utf8(canonicalize(CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES))),
  );
}
export function ownerInventory(
  subject: ClientTrust["subjects"][number],
  scopeDigest: string,
): GrantInventory {
  const { registration, devices } = subject;
  const { accountId, grantId, role } = registration;
  if (role !== "owner" || devices.some((device) => device.scopeDigest !== scopeDigest)) {
    throw new Error("Unexpected OpenClaw ID owner grant");
  }
  return {
    subjects: [
      {
        grant: { accountId, grantId, role, scopeDigest },
        registration,
        devices: devices.map(({ keys }) => ({ keys, scopeDigest })),
      },
    ],
    nodes: [],
  };
}
export async function validateOwnerTrust(trust: ClientTrust, scopeDigest: string) {
  const { publicBinding: binding, delivery, subjects, revision } = trust;
  const subject = subjects[0];
  if (
    !binding ||
    binding.revision !== 0 ||
    binding.keyRevision !== 0 ||
    binding.predecessorDigest !== null ||
    !delivery ||
    subjects.length !== 1 ||
    !subject ||
    revision !== subject.devices.length + 1
  ) {
    throw new Error("Unsupported OpenClaw ID owner inventory");
  }
  const { clawId, generation, rootPin, accountId } = binding;
  const { bindingDigest } = trust.binding;
  await checkPinnedBinding(binding, bindingDigest);
  if (
    !equal(trust.binding, { clawId, generation, rootPin, bindingDigest }) ||
    rootPin !==
      (await initialTrustPin(
        { clawId, generation, accountId },
        await kitKeyId("ownership", binding.ownerKey),
        await gatewayKeyId(binding.gatewayKey),
      )) ||
    trust.digest !== (await recoveryMembership(trust.binding, revision, subjects)).digest
  ) {
    throw new Error("OpenClaw ID binding or membership changed");
  }
  const context = { ...binding, bindingDigest };
  const snapshot = (count: number) =>
    prepareGrantSnapshot(
      context,
      ownerInventory({ ...subject, devices: subject.devices.slice(0, count) }, scopeDigest),
    );
  const initial = await snapshot(0);
  if (initial.grantDigest !== binding.grantDigest) {
    throw new Error("OpenClaw ID initial grant mismatch");
  }
  const current = await snapshot(subject.devices.length);
  if (!current.recoveryGrant(accountId) || (!delivery.accepted && !delivery.pending)) {
    throw new Error("Missing OpenClaw ID owner authority");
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
        (membershipRevision === revision ? current : await snapshot(membershipRevision - 1))
          .grantDigest
    ) {
      throw new Error("OpenClaw ID inventory checkpoint mismatch");
    }
  }
  return binding;
}
