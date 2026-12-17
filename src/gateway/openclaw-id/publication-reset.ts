import { isDeepStrictEqual as equal } from "node:util";
import {
  bytesToBase64url,
  nativeMlDsa87,
  prepareClawReset,
  prepareResetSuccessor,
  randomBytes,
  signDiscoveryProjection,
  signDiscoveryRoute,
  signGrantPublication,
  type ResetRequest,
  type ResetEvidence,
  type IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { matchesOpenClawIdJob } from "../../cron/service/openclaw-id-impact.js";
import type {
  ClientRecoveryTrustSource,
  ClientTrust,
  ResetScheduler,
} from "./client-recovery-operations.js";
import type { RegistrationForRun } from "./exclusive-registration.js";
import type { GrantDelivery } from "./grant-publisher.js";
import { matchesInventory } from "./joint-binding.js";

type Head = NonNullable<GrantDelivery["accepted"]>;
type Replacement = Parameters<typeof prepareResetSuccessor>[2];
type Inputs = {
  replacement: Replacement;
  audience: string;
  serverKey: IrohEndpointKey;
  inviteIds: string[];
  approvalIds: string[];
  sessionIds: string[];
};
type Outcome = { operationId: string; resetDigest: string; head: Head };
export type ResetPublication = {
  request: ResetRequest;
  evidence: ResetEvidence;
  proof: string;
  resetDigest: string;
};
export type ResetApproval = {
  request: ResetRequest;
  evidence: ResetEvidence;
  resetDigest: string;
  expiresAtMs: number;
  impact: ReturnType<typeof impact>;
  replacement: Replacement;
};
export type PublicationResetOwner = {
  inputs(): Inputs | null;
  directLocalOwner(): boolean;
  verifiesPublishedListing(listing: ResetApproval["impact"]["listing"], accepted: Head): boolean;
  confirmsImpact(plan: ResetApproval): boolean;
  acknowledgesSavedKit(plan: ResetApproval): boolean;
  approvesAccount(plan: ResetApproval): boolean;
  verifiesKeyCustodyAndFreshness(plan: ResetApproval): boolean;
  readOutcome(
    operationId: string,
    resetDigest: string,
    signal: AbortSignal,
  ): Promise<Outcome | "unapplied" | null>;
  publishIfApproved(publication: ResetPublication, signal: AbortSignal): Promise<void>;
};
function requireCurrent(value: unknown): asserts value {
  if (!value) {
    throw new Error("OpenClaw ID reset approval or predecessor unavailable or changed");
  }
}
function impact(
  trust: ClientTrust,
  source: ClientRecoveryTrustSource,
  cron: ResetScheduler,
  inputs: Inputs,
) {
  const listing = source.publication?.inputs(trust.binding);
  const { clawId, generation } = trust.binding;
  const lineage = { v: 2, clawId, generation } as const;
  const counts = cron.openClawIdResetImpact?.(lineage);
  const jobs = cron.getLoadedJobs?.();
  const storeKey = cron.getStoreKey?.();
  requireCurrent(
    listing &&
      matchesInventory(trust, listing.inventory, source) &&
      counts &&
      jobs &&
      storeKey &&
      cron.suspendOpenClawIdJobs &&
      cron.prepareStoreKey,
  );
  const affected = jobs
    .filter((job) => matchesOpenClawIdJob(job, lineage))
    .map(({ id, updatedAtMs, enabled }) => ({ id, updatedAtMs, enabled }));
  const { inviteIds, approvalIds, sessionIds } = inputs;
  requireCurrent(
    [inviteIds, approvalIds, sessionIds].every(
      (ids) =>
        Array.isArray(ids) &&
        ids.every((id) => typeof id === "string" && id.trim()) &&
        new Set(ids).size === ids.length,
    ),
  );
  return {
    listing,
    inviteIds,
    approvalIds,
    sessionIds,
    storeKey,
    affected,
    counts,
    revision: trust.revision,
    digest: trust.digest,
    pending: trust.subjects.flatMap((s) => (s.pending ? [s.pending.operationId] : [])),
  };
}
export async function preparePublicationReset(
  trust: ClientTrust | undefined,
  source: ClientRecoveryTrustSource | undefined,
  cron: ResetScheduler | undefined,
  registered: () => boolean,
) {
  const local = source?.resetOwner;
  const publisher = source?.publication;
  const accepted = trust?.delivery?.accepted;
  if (
    !source ||
    !local?.directLocalOwner() ||
    !publisher ||
    !cron ||
    !trust?.publicBinding ||
    trust.pendingReset ||
    !accepted ||
    trust.delivery?.pending
  ) {
    return null;
  }
  const input = structuredClone(local.inputs());
  if (!input) {
    return null;
  }
  const before = structuredClone(impact(trust, source, cron, input));
  const { listing } = before;
  requireCurrent(
    local.verifiesPublishedListing(listing, accepted) &&
      listing.membershipRevision === accepted.checkpoint.membershipRevision &&
      listing.serverKey === accepted.serverKey,
  );
  const current = {
    binding: trust.publicBinding,
    bindingDigest: trust.binding.bindingDigest,
    checkpoint: accepted.checkpoint,
    route: accepted.route,
  };
  const { replacement, audience, serverKey } = input;
  const successor = await prepareResetSuccessor(current, listing.inventory, replacement);
  const request = {
    current,
    successor,
    audience,
    challenge: bytesToBase64url(randomBytes(32)),
    operationId: bytesToBase64url(randomBytes(32)),
  };
  const plan = await prepareClawReset(request);
  const { binding, bindingDigest } = plan;
  const state = { binding, bindingDigest, previous: null };
  const sign = (bytes: Parameters<typeof publisher.sign>[1]) => {
    requireCurrent(registered());
    return publisher.sign(bindingDigest, bytes);
  };
  const publication = await signGrantPublication(
    state,
    { grantDigest: successor.grantDigest, membershipRevision: 1, issuedAtMs: Date.now() },
    sign,
  );
  const evidence = {
    publication,
    projection: await signDiscoveryProjection(
      state,
      publication,
      { members: [], memberPeerKeys: [], ownerPeerKeys: [], nodePeerKeys: [] },
      sign,
      nativeMlDsa87,
    ),
    route: await signDiscoveryRoute(state, serverKey, sign),
  };
  const proof = await plan.prepareProof(evidence, nativeMlDsa87);
  if (!registered()) {
    return null;
  }
  const { resetDigest } = proof;
  const approval = {
    request,
    evidence,
    resetDigest,
    impact: before,
    replacement,
    expiresAtMs: Date.now() + 120000,
  };
  const registration = {
    clawId: binding.clawId,
    generation: binding.generation,
    rootPin: binding.rootPin,
    bindingDigest,
    accountId: binding.accountId,
    role: binding.role,
    grantId: replacement.grantId,
    recoveryKey: replacement.recoveryKey,
  };
  return {
    trust,
    cron,
    approval,
    registration,
    binding,
    attempted: false,
    async verify(text: string, signal: AbortSignal) {
      requireCurrent(registered());
      const result = await proof.verify(text);
      if (!result) {
        return null;
      }
      requireCurrent(equal(await publisher.read(binding.clawId, signal), accepted));
      const { checkpoint, route } = result;
      return {
        target: { checkpoint, route, serverKey },
        evidence,
        publication: { request, proof: text, resetDigest },
      };
    },
    guard() {
      requireCurrent(
        source.resetOwner === local &&
          source.publication === publisher &&
          local.directLocalOwner() &&
          local.verifiesPublishedListing(before.listing, accepted) &&
          equal(input, local.inputs()) &&
          equal(before, impact(trust, source, cron, input)) &&
          Date.now() < approval.expiresAtMs &&
          local.confirmsImpact(structuredClone(approval)) &&
          local.acknowledgesSavedKit(structuredClone(approval)) &&
          local.approvesAccount(structuredClone(approval)) &&
          local.verifiesKeyCustodyAndFreshness(structuredClone(approval)) &&
          registered(),
      );
    },
  };
}
export async function verifyPendingReset(trust: ClientTrust) {
  const intent = trust.pendingReset;
  const pending = trust.delivery?.pending;
  const reset = intent?.publication;
  requireCurrent(intent && reset && pending && trust.revision === 1);
  const { request, proof, resetDigest } = reset;
  const { publication, projection, route } =
    pending.evidence.publication !== undefined
      ? pending.evidence
      : { publication: null, projection: null, route: null };
  requireCurrent(publication && projection && route);
  const evidence = { publication, projection, route };
  const { operationId } = intent;
  const plan = await prepareClawReset(request);
  const checked = await plan.prepareProof(evidence, nativeMlDsa87);
  const verified = await checked.verify(proof);
  const { target } = pending;
  requireCurrent(
    verified &&
      operationId === request.operationId &&
      checked.resetDigest === resetDigest &&
      equal(verified, {
        ...target,
        binding: trust.publicBinding,
        bindingDigest: trust.binding.bindingDigest,
      }) &&
      equal(request.current.checkpoint, trust.delivery?.accepted?.checkpoint) &&
      equal(request.current.route, trust.delivery?.accepted?.route) &&
      target.checkpoint.membershipRevision === trust.revision &&
      request.current.checkpoint.membershipRevision === intent.predecessorRevision &&
      equal(intent.predecessor, {
        clawId: request.current.binding.clawId,
        generation: request.current.binding.generation,
        rootPin: request.current.binding.rootPin,
        bindingDigest: request.current.bindingDigest,
      }),
  );
  return { intent, reset, target, evidence };
}
export async function reconcileReset(
  trust: ClientTrust,
  source: ClientRecoveryTrustSource,
  signal: AbortSignal,
  registrationFor: RegistrationForRun,
) {
  const local = source.resetOwner;
  const publisher = source.publication;
  requireCurrent(local && publisher && trust.pendingReset?.suspension?.stopRequested === 0);
  const { intent, reset, target, evidence } = await verifyPendingReset(trust);
  const { operationId } = intent;
  const { resetDigest } = reset;
  const read = () => local.readOutcome(operationId, resetDigest, signal);
  let outcome = await read();
  if (outcome === "unapplied") {
    const holder = registrationFor(intent.predecessor) ?? registrationFor(trust.binding);
    requireCurrent(holder);
    requireCurrent(
      equal(await publisher.read(trust.binding.clawId, signal), trust.delivery?.accepted),
    );
    signal.throwIfAborted();
    requireCurrent(holder());
    await local.publishIfApproved(structuredClone({ ...reset, evidence }), signal);
    outcome = await read();
  }
  const registered = registrationFor(trust.binding);
  requireCurrent(
    registered &&
      equal(outcome, { operationId, resetDigest, head: target }) &&
      equal(await publisher.read(trust.binding.clawId, signal), target),
  );
  return { accepted: target, registered };
}
