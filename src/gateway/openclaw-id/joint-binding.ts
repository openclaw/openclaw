import { isDeepStrictEqual } from "node:util";
import {
  bytesToBase64url,
  nativeMlDsa87,
  prepareClawBinding,
  prepareGrantSnapshot,
  randomBytes,
  type BindingRequest,
  type GrantInventory,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { StoredClaw } from "./claw-store.js";
import type { RecoveryAuthority } from "./client-recovery.js";
import type { ClientTrust } from "./client-trust.js";
import type { RegistrationForRun } from "./exclusive-registration.js";

type Setup = Pick<Extract<BindingRequest, { kind: "setup" }>, "kind" | "initial">;
type Upgrade = Pick<
  Extract<BindingRequest, { kind: "upgrade" }>,
  "kind" | "current" | "currentDigest"
>;
type Inputs = Pick<BindingRequest, "ownerKey" | "gatewayKey" | "audience"> & {
  inventory: GrantInventory;
} & (Setup | { kind: "upgrade" });
export type BindingApproval = {
  request: BindingRequest;
  bindingDigest: string;
  expiresAtMs: number;
};
export type LocalBindingOwner = {
  inputs(): Inputs | null;
  hasSigningKeyCustody(approval: BindingApproval): boolean;
  approves(approval: BindingApproval): boolean;
};

export type LiveGrantSource = {
  liveGrant(
    binding: ClientTrust["binding"],
    accountId: string,
  ): NonNullable<RecoveryAuthority["liveGrant"]> | null;
};

export function matchesInventory(
  trust: ClientTrust,
  inventory: GrantInventory,
  source: LiveGrantSource,
) {
  const registered = new Map(trust.subjects.map((s) => [s.registration.accountId, s]));
  for (const { grant, registration, devices } of inventory.subjects) {
    if (!isDeepStrictEqual(source.liveGrant(trust.binding, grant.accountId), grant)) {
      return false;
    }
    const stored = registered.get(grant.accountId);
    if (
      !isDeepStrictEqual(
        stored?.registration.recoveryKey ? stored.registration : null,
        registration,
      )
    ) {
      return false;
    }
    if (stored) {
      const pairs = new Map(devices.map((d) => [d.keys.ed25519, d]));
      if (
        stored.devices.some(
          ({ keys, scopeDigest }) =>
            !isDeepStrictEqual(pairs.get(keys.ed25519), { keys, scopeDigest }),
        )
      ) {
        return false;
      }
      registered.delete(grant.accountId);
    }
  }
  return registered.size === 0;
}

export async function prepareJointBinding(
  current: StoredClaw | undefined,
  source: (LiveGrantSource & { readonly binding?: LocalBindingOwner }) | undefined,
  registrationFor: RegistrationForRun,
) {
  const local = source?.binding;
  const input = structuredClone(local?.inputs());
  const trust = current?.client_trust;
  if (
    !source ||
    !local ||
    !input ||
    current?.authority ||
    current?.binding ||
    trust?.pendingReset
  ) {
    return null;
  }
  const registered = trust ? registrationFor(trust.binding) : null;
  if (trust && !registered) {
    return null;
  }
  const { inventory, ownerKey, gatewayKey, audience } = input;
  const signingKeys = new Set([ownerKey, gatewayKey]);
  let predecessor: Setup | Upgrade;
  if (input.kind === "setup") {
    if (
      trust ||
      (current &&
        (current.claw_id !== input.initial.clawId ||
          (current.hostname && current.hostname !== input.initial.hostname))) ||
      inventory.subjects.length !== 1 ||
      inventory.subjects[0]?.devices.length ||
      inventory.nodes.length
    ) {
      return null;
    }
    const { role, accountId, clawId, generation, rootPin, hostname } = input.initial;
    predecessor = {
      kind: "setup",
      initial: { role, accountId, clawId, generation, rootPin, hostname },
    };
  } else {
    const prior = trust?.publicBinding;
    if (
      input.kind !== "upgrade" ||
      !trust ||
      !prior ||
      !matchesInventory(trust, inventory, source)
    ) {
      return null;
    }
    signingKeys.add(prior.ownerKey);
    signingKeys.add(prior.gatewayKey);
    predecessor = { kind: "upgrade", current: prior, currentDigest: trust.binding.bindingDigest };
  }
  if (
    inventory.subjects.some(
      ({ registration, devices }) =>
        (registration && signingKeys.has(registration.recoveryKey)) ||
        devices.some((d) => signingKeys.has(d.keys.mlDsa87)),
    )
  ) {
    return null;
  }
  const snapshot = await prepareGrantSnapshot(
    predecessor.kind === "setup"
      ? { ...predecessor.initial, bindingDigest: null }
      : { ...predecessor.current, bindingDigest: predecessor.currentDigest },
    inventory,
  );
  const request: BindingRequest = {
    ...predecessor,
    ownerKey,
    gatewayKey,
    audience,
    grantDigest: snapshot.grantDigest,
    challenge: bytesToBase64url(randomBytes(32)),
  };
  const plan = await prepareClawBinding(request);
  const approval: BindingApproval = {
    request,
    bindingDigest: plan.bindingDigest,
    expiresAtMs: Date.now() + 120_000,
  };
  const valid = () =>
    Date.now() < approval.expiresAtMs &&
    source.binding === local &&
    isDeepStrictEqual(local.inputs(), input) &&
    (!trust || (registered?.() === true && matchesInventory(trust, inventory, source))) &&
    local.hasSigningKeyCustody(structuredClone(approval));
  if (!valid()) {
    return null;
  }
  return {
    approval,
    verify: (text: string) => plan.verify(text, nativeMlDsa87),
    current,
    binding: plan.binding,
    subjects: trust
      ? trust.subjects.map(({ registration, devices, member }) => ({
          member,
          registration: { ...registration, bindingDigest: plan.bindingDigest },
          devices,
          pending: null,
        }))
      : inventory.subjects.flatMap(({ registration }) =>
          registration
            ? [
                {
                  registration: { ...registration, bindingDigest: plan.bindingDigest },
                  devices: [],
                  pending: null,
                },
              ]
            : [],
        ),
    assertApproved() {
      if (!valid() || !local.approves(structuredClone(approval))) {
        throw new Error("OpenClaw ID binding approval expired or changed");
      }
    },
  };
}
