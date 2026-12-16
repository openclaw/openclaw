import { isDeepStrictEqual as equal } from "node:util";
import {
  bytesToBase64url,
  canonicalize,
  nativeMlDsa87,
  prepareClawBinding,
  verifyOwnership,
  type BrowserDeviceKeys,
  type IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { createOpenClawIdAuthority, type OpenClawIdAuthority } from "./authority.js";
import { readStoredClaw, writeStoredClaw, type StoredClaw } from "./claw-store.js";
import type {
  ClientRecoveryTrustSource,
  ClientTrust,
  ResetScheduler,
} from "./client-recovery-operations.js";
import { registrationForRun, type ExclusiveRegistration } from "./exclusive-registration.js";
import type { GrantPublisher } from "./grant-publisher.js";
import type { BindingApproval, LocalBindingOwner } from "./joint-binding.js";
import {
  ownerInventory,
  ownerScopeDigest,
  validateOwnerTrust,
} from "./live-authority-inventory.js";
import { loadV2GatewaySigner } from "./live-authority-key.js";
export type LocalSetup = {
  clawId: string;
  generation: string;
  hostname: string;
  accountId: string;
  audience: string;
  grantId: string;
};
export type OwnerPublicKeys = { ownerKey: string; rootPin: string; recoveryKey: string };
export type SetupCommit = { bindingDigest: string; ownerProof: string };
export type LiveAuthorityInputs = {
  localSetup(connection: object): LocalSetup | null;
  approvesSetup(connection: object, approval: BindingApproval, keys: OwnerPublicKeys): boolean;
  authenticatedAccount: ClientRecoveryTrustSource["authenticatedAccount"];
  exclusiveRegistration: ExclusiveRegistration;
  notifyOwners: ClientRecoveryTrustSource["notifyOwners"];
  serverKey(): IrohEndpointKey | null;
  ownerPeers(keys: BrowserDeviceKeys): readonly IrohEndpointKey[] | null;
  publication: Pick<GrantPublisher, "read" | "send">;
};
type Attempt = {
  connection: object;
  context: LocalSetup;
  keys: OwnerPublicKeys;
  input: NonNullable<ReturnType<LocalBindingOwner["inputs"]>>;
  approval?: BindingApproval;
};
export async function createLiveAuthority(
  inputs: LiveAuthorityInputs,
  stateDir: string,
  active: () => boolean,
  onReduced: (id: string) => Promise<void>,
  scheduler: () => ResetScheduler | undefined,
) {
  const scopeDigest = await ownerScopeDigest();
  let signer: Awaited<ReturnType<typeof loadV2GatewaySigner>> | undefined;
  let attempt: Attempt | undefined;

  const trust = () => authority.current()?.client_trust;
  function current(candidate: Attempt) {
    return (
      active() &&
      candidate === attempt &&
      equal(inputs.localSetup(candidate.connection), candidate.context) &&
      inputs.authenticatedAccount(candidate.connection) === candidate.context.accountId
    );
  }
  function approved(candidate: Attempt, approval: BindingApproval) {
    return (
      Date.now() < approval.expiresAtMs &&
      current(candidate) &&
      equal(approval, candidate.approval) &&
      inputs.approvesSetup(candidate.connection, structuredClone(approval), {
        ...candidate.keys,
      }) === true
    );
  }
  function subjectFor(binding: ClientTrust["binding"]) {
    if (!active() || !signer) {
      return null;
    }
    const stored = trust();
    if (stored) {
      return equal(stored.binding, binding) &&
        stored.publicBinding?.gatewayKey === signer.gatewayKey
        ? stored.subjects[0]
        : null;
    }
    if (
      !attempt ||
      !current(attempt) ||
      attempt.approval?.bindingDigest !== binding.bindingDigest
    ) {
      return null;
    }
    const { accountId, grantId } = attempt.context;
    return {
      registration: {
        ...binding,
        role: "owner" as const,
        accountId,
        grantId,
        recoveryKey: attempt.keys.recoveryKey,
      },
      devices: [],
      pending: null,
    };
  }
  const source: ClientRecoveryTrustSource = {
    exclusiveRegistration: inputs.exclusiveRegistration,
    binding: {
      inputs: () => (attempt && current(attempt) ? attempt.input : null),
      hasSigningKeyCustody: (approval) =>
        Boolean(signer) && approval.request.gatewayKey === signer?.gatewayKey && active(),
      approves: (approval) => Boolean(attempt && approved(attempt, approval)),
    },
    authenticatedAccount: (connection) =>
      active() && trust()?.delivery?.accepted ? inputs.authenticatedAccount(connection) : null,
    approvedRegistration: () => null,
    approvedReset: () => null,
    publishedReset: () => false,
    liveGrant(binding, id) {
      const subject = subjectFor(binding);
      if (!subject || subject.registration.accountId !== id) {
        return null;
      }
      return { role: "owner", accountId: id, grantId: subject.registration.grantId, scopeDigest };
    },
    async notifyOwners(id, notice) {
      const stored = trust();
      const held = stored && registrationFor(stored.binding);
      return Boolean(
        active() && held && (await inputs.notifyOwners(id, notice)) && active() && held(),
      );
    },
    publication: {
      inputs(binding) {
        const subject = subjectFor(binding);
        const serverKey = inputs.serverKey();
        if (!subject || !serverKey) {
          return null;
        }
        const owners = [];
        for (const { keys } of subject.devices) {
          const peers = inputs.ownerPeers({ ...keys });
          if (!peers) {
            return null;
          }
          owners.push({ deviceKey: keys.ed25519, peers });
        }
        return {
          membershipRevision: trust()?.revision ?? 1,
          inventory: ownerInventory(subject, scopeDigest),
          owners,
          members: [],
          nodes: [],
          serverKey,
        };
      },
      async sign(digest, message) {
        if (
          !active() ||
          !signer ||
          digest !== (trust()?.binding.bindingDigest ?? attempt?.approval?.bindingDigest)
        ) {
          throw new Error("OpenClaw ID Gateway signer unavailable");
        }
        return signer.sign(message);
      },
      read: (id, signal) => inputs.publication.read(id, signal),
      send: (...args) => inputs.publication.send(...args),
    },
  };
  const registrationFor = registrationForRun(source);
  function requireV2(record: StoredClaw) {
    if (record.authority || record.binding || !record.client_trust) {
      throw new Error("Expected an OpenClaw ID v2 installation");
    }
    return record;
  }
  const authority: OpenClawIdAuthority = createOpenClawIdAuthority(
    {
      async read() {
        const stored = await readStoredClaw();
        return stored && requireV2(stored);
      },
      write: (record, ...rest) => writeStoredClaw(requireV2(record), ...rest),
      clientRecovery: source,
    },
    active,
    onReduced,
    scheduler,
  );
  const record = await authority.load();
  if (record?.client_trust) {
    const binding = await validateOwnerTrust(record.client_trust, scopeDigest);
    if (record.hostname !== binding.hostname || record.claw_id !== binding.clawId) {
      throw new Error("OpenClaw ID installation does not match binding");
    }
    signer = await loadV2GatewaySigner(stateDir, binding.gatewayKey);
  }
  const recovery = authority.clientRecovery;
  const notices = () => recovery.deliverOwnerNotices().catch(() => undefined);
  if (record?.client_trust && active()) {
    void notices();
  }
  const api = {
    async setupKey(connection: object) {
      const context = structuredClone(inputs.localSetup(connection));
      if (
        !active() ||
        authority.current() ||
        !context ||
        inputs.authenticatedAccount(connection) !== context.accountId
      ) {
        return null;
      }
      const key = await loadV2GatewaySigner(stateDir, null);
      if (
        !active() ||
        authority.current() ||
        inputs.authenticatedAccount(connection) !== context.accountId ||
        !equal(context, inputs.localSetup(connection))
      ) {
        return null;
      }
      signer = key;
      return { gatewayKey: key.gatewayKey, gatewayKeyId: key.gatewayKeyId };
    },
    async prepareSetup(connection: object, keys: OwnerPublicKeys) {
      const context = structuredClone(inputs.localSetup(connection));
      if (
        !active() ||
        !context ||
        authority.current() ||
        !signer ||
        inputs.authenticatedAccount(connection) !== context.accountId
      ) {
        return null;
      }
      const { ownerKey, rootPin, recoveryKey } = keys;
      if (!equal(keys, { ownerKey, rootPin, recoveryKey })) {
        return null;
      }
      const { accountId, grantId, clawId, hostname, generation, audience } = context;
      const identity = { accountId, clawId, generation, rootPin, role: "owner" as const };
      const candidate: Attempt = {
        connection,
        context,
        keys: { ownerKey, rootPin, recoveryKey },
        input: {
          kind: "setup",
          initial: { ...identity, hostname },
          ownerKey,
          gatewayKey: signer.gatewayKey,
          audience,
          inventory: {
            subjects: [
              {
                grant: { accountId, role: "owner", grantId, scopeDigest },
                registration: { ...identity, grantId, recoveryKey, bindingDigest: null },
                devices: [],
              },
            ],
            nodes: [],
          },
        },
      };
      attempt = candidate;
      const approval = await recovery.prepareBinding();
      if (!approval || !current(candidate)) {
        return null;
      }
      candidate.approval = approval;
      return structuredClone(approval);
    },
    async commitSetup(connection: object, { bindingDigest, ownerProof }: SetupCommit) {
      const candidate = attempt;
      const approval = candidate?.approval;
      if (
        !candidate ||
        !approval ||
        candidate.connection !== connection ||
        approval.bindingDigest !== bindingDigest ||
        !approved(candidate, approval)
      ) {
        return false;
      }
      const plan = await prepareClawBinding(approval.request);
      if (
        !(await verifyOwnership(plan.owner, plan.binding.ownerKey, ownerProof, nativeMlDsa87)) ||
        !approved(candidate, approval)
      ) {
        return false;
      }
      const key = await loadV2GatewaySigner(stateDir, plan.binding.gatewayKey);
      const gateway = bytesToBase64url(await key.sign(plan.gateway));
      if (!approved(candidate, approval)) {
        return false;
      }
      try {
        return await recovery.commitBinding(
          canonicalize({ binding: plan.binding, owner: ownerProof, gateway }),
        );
      } finally {
        if (attempt === candidate) {
          attempt = undefined;
        }
      }
    },
    prepareDevice: recovery.prepare,
    async commitDevice(connection: object, operationId: string, proof: unknown) {
      const ok = await recovery.complete(connection, operationId, proof);
      if (ok) {
        void notices();
      }
      return ok;
    },
    status: recovery.status,
  };
  return { authority, api };
}
