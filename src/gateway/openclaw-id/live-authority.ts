import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import {
  answerBrowserChannel as answerChannel,
  bytesToBase64url,
  randomBytes,
  type Bytes,
  canonicalize,
  nativeMlDsa87,
  prepareClawBinding,
  signRegistrationLease,
  verifyOwnership,
  type RegistrationLeaseRequest,
  type IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { createOpenClawIdAuthority, type OpenClawIdAuthority } from "./authority.js";
import type { EnrollRelay } from "./ceremony-relay.js";
import { clearStoredClaw, readStoredClaw, writeStoredClaw, type StoredClaw } from "./claw-store.js";
import type { ClientRecoveryTrustSource } from "./client-recovery-operations.js";
import type { ClientTrust, ResetScheduler } from "./client-trust.js";
import { createDeviceEnrollment } from "./device-enrollment.js";
import { registrationForRun } from "./exclusive-registration.js";
import { project, type GrantPublisher } from "./grant-publisher.js";
import type { BindingApproval, LocalBindingOwner } from "./joint-binding.js";
import {
  publicationListing,
  subjectGrant,
  ownerScopeDigest,
  validateLiveTrust,
} from "./live-authority-inventory.js";
import {
  discardStagedV2GatewaySigner,
  loadV2GatewaySigner,
  promoteStagedV2GatewaySigner,
  stageV2GatewaySigner,
  type V2GatewaySigner,
} from "./live-authority-key.js";
import { createMembershipApprovals } from "./membership-approval.js";
import type { LeaseSigner, RegistrationOwner } from "./registration-lease.js";
import { createResetRelay, type CeremonyRelay } from "./reset-relay.js";
import { resetSchedulePreview } from "./reset-schedule-preview.js";
import type { BrowserChannelAdmission, BrowserChannelStart } from "./tunnel-channel-owner.js";
import type { OpenClawIdTunnelPrincipal } from "./tunnel-principal.js";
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
  stagingUpgrade?: boolean;
  localSetup(connection: object): LocalSetup | null;
  approvesSetup(connection: object, approval: BindingApproval, keys: OwnerPublicKeys): boolean;
  authenticatedAccount: ClientRecoveryTrustSource["authenticatedAccount"];
  /** Called once with this authority's lease signer; the owner may start leasing immediately. */
  exclusiveRegistration: (signer: LeaseSigner) => RegistrationOwner;
  notifyOwners: ClientRecoveryTrustSource["notifyOwners"];
  serverKey(): IrohEndpointKey | null;
  publication: Pick<GrantPublisher, "read" | "send">;
  /** Discovery's ceremony relay and the verifier audience; without it a full reset cannot start. */
  ceremony?: {
    relay: CeremonyRelay & EnrollRelay;
    audience: string;
    loaderOrigin: string | null;
  };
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
  onReduced: (id: string, activeGrantIds?: ReadonlySet<string>) => Promise<void>,
  scheduler: () => ResetScheduler | undefined,
  readStartup?: () => Promise<StoredClaw | undefined>,
  stopPredecessorWork?: ClientRecoveryTrustSource["stopPredecessorWork"],
) {
  let initialRead = readStartup;
  const scopeDigest = await ownerScopeDigest();
  let signer: V2GatewaySigner | undefined;
  /** The fresh key of a reset being prepared, and the retiring one until Discovery publishes. */
  let staged: V2GatewaySigner | undefined;
  let retiring: V2GatewaySigner | undefined;
  let signingSuccessor = false;
  let attempt: Attempt | undefined;
  const resetListeners = new Set<() => void>();
  let resetPublished = () => false;
  /** Enrollment requests relayed by Discovery, keyed to the account Discovery attested. */
  const relayedAccounts = new WeakMap<object, string>();

  const trust = () => authority.current()?.client_trust;
  const registration = inputs.exclusiveRegistration({
    pin() {
      const pinned = leasePin();
      return pinned && { clawId: pinned.binding.clawId, bindingDigest: pinned.bindingDigest };
    },
    async sign(request: RegistrationLeaseRequest) {
      const pinned = leasePin(request.op === "release");
      return pinned && signRegistrationLease(pinned, request, pinned.sign);
    },
    matches(current: unknown) {
      const delivery = leasePin() && trust()?.delivery;
      return Boolean(
        delivery &&
        [delivery.accepted, delivery.pending?.target].some(
          (head) => head && equal(current, { projection: head.checkpoint, route: head.route }),
        ),
      );
    },
  });
  /**
   * Release stays signable after shutdown begins, so a stopping run can hand over promptly.
   * Only an incumbent lease can stay on the predecessor. Discovery requires the committed successor for acquisition.
   */
  function leasePin(releasing = false) {
    const stored = trust();
    const pending = stored?.pendingReset;
    const predecessor = pending?.publication?.request.current;
    if (predecessor && retiring && !resetPublished() && registration.current(pending.predecessor)) {
      const key = retiring;
      return (releasing || active()) && predecessor.binding.gatewayKey === key.gatewayKey
        ? { binding: predecessor.binding, bindingDigest: predecessor.bindingDigest, sign: key.sign }
        : null;
    }
    const binding = stored?.publicBinding;
    const key = signer;
    if (
      (!releasing && !active()) ||
      !stored ||
      !binding ||
      !key ||
      binding.gatewayKey !== key.gatewayKey
    ) {
      return null;
    }
    return { binding, bindingDigest: stored.binding.bindingDigest, sign: key.sign };
  }
  function currentSetup(candidate: Attempt) {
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
      currentSetup(candidate) &&
      equal(approval, candidate.approval) &&
      inputs.approvesSetup(candidate.connection, structuredClone(approval), {
        ...candidate.keys,
      })
    );
  }
  function subjectFor(binding: ClientTrust["binding"], id?: string) {
    if (!active() || !signer) {
      return null;
    }
    const stored = trust();
    if (stored) {
      return equal(stored.binding, binding) &&
        stored.publicBinding?.gatewayKey === signer.gatewayKey
        ? stored.subjects.find(
            (s) => s.registration.accountId === (id ?? stored.publicBinding?.accountId),
          )
        : null;
    }
    if (
      !attempt ||
      !currentSetup(attempt) ||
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
  function resetInventory() {
    const stored = trust();
    if (!stored) {
      return null;
    }
    const invites = (stored.invites ?? []).filter((invite) => invite.expiresAtMs > Date.now());
    return {
      hostname: stored.publicBinding?.hostname ?? null,
      members: stored.subjects.filter((s) => s.member).length,
      ownerDevices: stored.subjects
        .filter((s) => !s.member)
        .reduce((n, s) => n + s.devices.length, 0),
      memberDevices: stored.subjects
        .filter((s) => s.member)
        .reduce((n, s) => n + s.devices.length, 0),
      nodes: stored.nodes?.length ?? 0,
      openInvites: invites.filter((i) => !i.pending).length,
      pendingApprovals:
        invites.filter((i) => i.pending).length +
        stored.subjects.filter((s) => s.pending && s.pending.expiresAtMs > Date.now()).length,
    };
  }
  const source: ClientRecoveryTrustSource = {
    stopPredecessorWork,
    exclusiveRegistration: registration,
    binding: {
      inputs: () => (attempt && currentSetup(attempt) ? attempt.input : null),
      hasSigningKeyCustody: (approval) =>
        Boolean(signer) && approval.request.gatewayKey === signer?.gatewayKey && active(),
      approves: (approval) => Boolean(attempt && approved(attempt, approval)),
    },
    authenticatedAccount: (connection) =>
      active() && trust()?.delivery?.accepted
        ? (relayedAccounts.get(connection) ?? inputs.authenticatedAccount(connection))
        : null,
    approvedRegistration: () => null,
    resetInventory,
    liveGrant(binding, id) {
      const subject = subjectFor(binding, id);
      if (!subject || subject.registration.accountId !== id) {
        return null;
      }
      return subjectGrant(subject, scopeDigest);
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
        const current = trust();
        return publicationListing(
          current?.subjects ?? [subject],
          current?.nodes ?? [],
          scopeDigest,
          current?.revision ?? 1,
          serverKey,
        );
      },
      async sign(digest, message) {
        if (active() && signingSuccessor && staged && digest !== trust()?.binding.bindingDigest) {
          return staged.sign(message);
        }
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
        const read = initialRead ?? readStoredClaw;
        initialRead = undefined;
        const stored = inputs.stagingUpgrade ? undefined : await read();
        if (
          stored &&
          !stored.client_trust &&
          !stored.authority &&
          !stored.binding &&
          !stored.upgrade &&
          !stored.pending_unlinks?.length &&
          !stored.token_bindings?.length
        ) {
          return undefined;
        }
        return stored && requireV2(stored);
      },
      clear: inputs.stagingUpgrade ? undefined : clearStoredClaw,
      write: inputs.stagingUpgrade
        ? async (record, guard, roles, install) => {
            requireV2(record);
            if (roles?.length) {
              throw new Error("Cannot stage existing roles during upgrade");
            }
            guard?.();
            install?.();
          }
        : (record, ...rest) => writeStoredClaw(requireV2(record), ...rest),
      clientRecovery: source,
    },
    active,
    onReduced,
    scheduler,
  );
  const record = await authority.load();
  source.upgradedEndpoint = record?.upgradedEndpoint;
  if (record?.client_trust) {
    const binding = await validateLiveTrust(record.client_trust, scopeDigest);
    if (record.hostname !== binding.hostname || record.claw_id !== binding.clawId) {
      throw new Error("OpenClaw ID installation does not match binding");
    }
    signer = await loadV2GatewaySigner(
      stateDir,
      binding.gatewayKey,
      Boolean(record.client_trust.pendingReset),
    );
    if (record.client_trust.pendingReset?.publication) {
      staged = signer;
    }
  }
  const recovery = authority.clientRecovery;
  const ceremony = inputs.ceremony;
  const resetRelay =
    ceremony &&
    createResetRelay(ceremony.relay, {
      clawId: () => trust()?.binding.clawId ?? null,
      holder() {
        const lease = registration.status();
        return lease.state === "held" ? lease.holder : null;
      },
      async impact() {
        const impact = await authority.resetImpact();
        if ("ok" in impact && !impact.ok) {
          throw new Error(impact.detail);
        }
        return {
          ...impact,
          scheduledWork: resetSchedulePreview(impact.scheduledWork, scheduler()?.getLoadedJobs?.()),
        };
      },
      async stage() {
        staged = await stageV2GatewaySigner(stateDir);
        return staged;
      },
      async discard(key) {
        if (staged === key) {
          staged = undefined;
        }
        await discardStagedV2GatewaySigner(stateDir, key.gatewayKey);
      },
      retiringSign: () => signer?.sign ?? null,
      async prepareReset(signal) {
        signingSuccessor = true;
        try {
          return await recovery.prepareReset("local_operator", signal);
        } finally {
          signingSuccessor = false;
        }
      },
      commitReset: (proof, signal, requestId) => recovery.commitReset({ proof, signal, requestId }),
      pending() {
        const stored = trust();
        const intent = stored?.pendingReset;
        const target = stored?.delivery?.pending?.target;
        return intent && target
          ? { operationId: intent.operationId, requestId: intent.requestId, target }
          : null;
      },
      async publish(signal) {
        const stored = trust();
        if (!stored?.pendingReset) {
          return stored &&
            staged &&
            stored.delivery?.accepted?.checkpoint.bindingDigest === stored.binding.bindingDigest &&
            stored.publicBinding?.gatewayKey === staged.gatewayKey
            ? { state: "published" }
            : undefined;
        }
        if (stored.pendingReset.suspension?.stopRequested !== 0) {
          await recovery.resumeSuspension();
        }
        return recovery.publish(signal);
      },
      cancelPrepared: (operationId) => recovery.cancelReset(operationId),
      adopt() {
        retiring = signer;
        signer = staged;
      },
      async promote(key) {
        if (!(await promoteStagedV2GatewaySigner(stateDir, key.gatewayKey))) {
          throw new Error("The committed OpenClaw ID Gateway key is unavailable");
        }
        retiring = undefined;
        staged = undefined;
      },
      loaderOrigin: () => ceremony.loaderOrigin,
      onChange() {
        for (const listener of resetListeners) {
          listener();
        }
      },
    });
  let resetGrantId: { keys: unknown; grantId: string } | undefined;
  source.resetOwner = resetRelay
    ? {
        inputs() {
          const serverKey = inputs.serverKey();
          if (!serverKey) {
            return null;
          }
          const probe = resetRelay.owner.inputsFor(
            { grantId: "", scopeDigest },
            serverKey,
            ceremony.audience,
          );
          if (!probe) {
            return null;
          }
          if (!resetGrantId || !equal(resetGrantId.keys, probe.replacement.ownerKey)) {
            resetGrantId = { keys: probe.replacement.ownerKey, grantId: randomGrantId() };
          }
          return resetRelay.owner.inputsFor(
            { grantId: resetGrantId.grantId, scopeDigest },
            serverKey,
            ceremony.audience,
          );
        },
        directLocalOwner: () => resetRelay.owner.directLocalOwner(),
        verifiesPublishedListing: (listing, accepted) => listing.serverKey === accepted.serverKey,
        confirmsImpact: () => resetRelay.owner.confirmsImpact(),
        acknowledgesSavedKit: () => resetRelay.owner.acknowledgesSavedKit(),
        approvesAccount: (plan) => resetRelay.owner.approvesAccount(plan),
        verifiesKeyCustodyAndFreshness: (plan) =>
          resetRelay.owner.verifiesKeyCustodyAndFreshness(plan),
        readOutcome: (operationId, resetDigest, signal) =>
          resetRelay.owner.readOutcome(operationId, resetDigest, signal),
        publishIfApproved: (publication, signal) =>
          resetRelay.owner.publishIfApproved(publication, signal),
      }
    : undefined;
  if (resetRelay) {
    resetPublished = resetRelay.published;
    if (staged) {
      resetRelay.resume(staged);
    }
  }
  function deliverNotices() {
    const stored = trust();
    if (active() && stored?.notices.length && registrationFor(stored.binding)) {
      void recovery.deliverOwnerNotices().catch(() => undefined);
    }
  }
  const stopNotices = registration.subscribe(deliverNotices);
  deliverNotices();
  function settledInventory() {
    const stored = trust();
    const binding = stored?.publicBinding;
    const accepted = stored?.delivery?.accepted;
    const key = signer;
    if (
      !active() ||
      !stored ||
      !binding ||
      !accepted ||
      !key ||
      stored.pendingReset ||
      stored.delivery?.pending ||
      accepted.checkpoint.membershipRevision !== stored.revision ||
      accepted.checkpoint.bindingDigest !== stored.binding.bindingDigest ||
      accepted.route.bindingDigest !== stored.binding.bindingDigest
    ) {
      return null;
    }
    const { serverKey } = accepted;
    const registered = registrationFor(stored.binding);
    if (!registered) {
      return null;
    }
    const listing = source.publication?.inputs(stored.binding);
    if (!listing || listing.serverKey !== serverKey) {
      return null;
    }
    const projected = project(listing);
    const rows = {
      members: projected.members.toSorted((a, b) => (a.accountId < b.accountId ? -1 : 1)),
      ownerPeerKeys: projected.ownerPeerKeys.toSorted(),
      memberPeerKeys: projected.memberPeerKeys.toSorted(),
      nodePeerKeys: projected.nodePeerKeys.toSorted(),
    };
    const peers = [...rows.ownerPeerKeys, ...rows.memberPeerKeys, ...rows.nodePeerKeys];
    if (peers.includes(serverKey) || new Set(peers).size !== peers.length) {
      return null;
    }
    const { clawId, generation } = binding;
    const { bindingDigest } = stored.binding;
    if (
      createHash("sha256")
        .update("openclaw/discovery-rows/v2\0" + canonicalize(rows))
        .digest("base64url") !== accepted.checkpoint.projectionDigest
    ) {
      return null;
    }
    let valid = true;
    const isCurrent = (): boolean => {
      if (!valid) {
        return false;
      }
      try {
        const now = trust();
        valid = Boolean(
          active() &&
          signer === key &&
          now &&
          !now.pendingReset &&
          ((now.delivery === stored.delivery && now.digest === stored.digest) ||
            ((now.revision > stored.revision || now.digest === stored.digest) &&
              now.delivery?.accepted?.serverKey === serverKey &&
              equal(now.delivery.accepted.route, accepted.route) &&
              now.delivery.accepted.checkpoint.membershipRevision >= stored.revision)) &&
          now.publicBinding === binding &&
          registered() &&
          inputs.serverKey() === serverKey,
        );
      } catch {
        valid = false;
      }
      return valid;
    };
    return {
      binding,
      accepted,
      key,
      stored,
      clawId,
      generation,
      bindingDigest,
      isCurrent,
      peers,
      seq: stored.revision,
    };
  }
  const api = {
    browserMembership() {
      try {
        const current = settledInventory();
        if (current && current.isCurrent()) {
          return {
            seq: current.seq,
            admitted: current.peers,
            principal(peerKey: string) {
              return current.isCurrent() && current.peers.some((key) => key === peerKey)
                ? authority.currentV2Peer(peerKey)
                : undefined;
            },
            person(recorded: OpenClawIdTunnelPrincipal) {
              return current.isCurrent() ? authority.currentV2Person(recorded) : undefined;
            },
            isCurrent: current.isCurrent,
          };
        }
      } catch {
        return null;
      }
      return null;
    },
    answerBrowserChannel: async ({
      clientKey,
      serverKey,
      channelBinding,
      hello,
    }: BrowserChannelStart) => {
      if (
        !(hello instanceof Uint8Array) ||
        hello.length !== 32 ||
        !(channelBinding instanceof Uint8Array) ||
        channelBinding.length !== 32
      ) {
        return null;
      }
      const current = settledInventory();
      if (!current || current.accepted.serverKey !== serverKey) {
        return null;
      }
      const { binding, accepted, key, stored, clawId, generation, bindingDigest } = current;
      const subject = stored.subjects.find((s) => s.devices.some((d) => d.peerKey === clientKey));
      const node = stored.nodes?.find((n) => n.peerKey === clientKey);
      const device = node ?? subject?.devices.find((d) => d.peerKey === clientKey);
      const grant = node
        ? {
            role: "node" as const,
            nodeId: node.nodeId,
            grantId: node.grantId,
            scopeDigest: node.scopeDigest,
          }
        : subject
          ? {
              ...subjectGrant(subject, scopeDigest),
              ...(subject.member
                ? { role: "member" as const, memberRole: subject.member.role }
                : { role: "owner" as const }),
            }
          : null;
      if (!device || !grant) {
        return null;
      }
      const isCurrent = () => {
        if (!current.isCurrent()) {
          return false;
        }
        const now = trust();
        if (node) {
          return now?.nodes?.includes(node) === true;
        }
        const activeSubject = now?.subjects.find((s) => s.registration.grantId === grant.grantId);
        return Boolean(
          activeSubject &&
          activeSubject.registration.accountId === subject?.registration.accountId &&
          activeSubject.devices.some((d) => d === device) &&
          activeSubject.member?.scopeDigest === subject?.member?.scopeDigest,
        );
      };
      if (!isCurrent()) {
        return null;
      }
      const first = new Uint8Array(hello);
      const connection = new Uint8Array(channelBinding);
      const answer = await answerChannel(
        {
          binding,
          bindingDigest,
          route: { serverKey, checkpoint: accepted.route },
          clientKey,
          serverKey,
          channelBinding: connection,
          keys: device.keys,
          role: grant.role,
          grantId: grant.grantId,
          scopeDigest: grant.scopeDigest,
        },
        first,
        async (message) => {
          if (!isCurrent()) {
            throw new Error("OpenClaw ID channel authority changed");
          }
          return key.sign(message);
        },
        nativeMlDsa87,
      );
      if (!isCurrent()) {
        return null;
      }
      const admitted = Object.freeze({
        v: 2 as const,
        clawId,
        generation,
        bindingDigest,
        ...grant,
      });
      return {
        challenge: answer.challenge,
        async finish(frame: Bytes): Promise<BrowserChannelAdmission> {
          const receipt = await answer.finish(
            frame instanceof Uint8Array && frame.length === 4691
              ? new Uint8Array(frame)
              : new Uint8Array(),
            isCurrent,
          );
          if (!isCurrent()) {
            throw new Error("OpenClaw ID channel authority changed");
          }
          return { receipt, grant: admitted, isCurrent };
        },
      };
    },
    async retire(clawId: string) {
      const assertRetired = () => {
        const lease = registration.status();
        if (lease.state !== "unlinked" || lease.clawId !== clawId) {
          throw new Error("Discovery has not retired this claw");
        }
      };
      assertRetired();
      if (trust()?.binding.clawId !== clawId) {
        return;
      }
      resetRelay?.retire();
      if (await authority.retireClientTrust(clawId, assertRetired)) {
        attempt = undefined;
        signer = staged = retiring = undefined;
      }
    },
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
      if (!approval || !currentSetup(candidate)) {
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
    prepareDevice: recovery.prepare.bind(recovery),
    async commitDevice(connection: object, operationId: string, proof: unknown) {
      const ok = await recovery.complete(connection, operationId, proof);
      if (ok) {
        deliverNotices();
      }
      return ok;
    },
    approvals: createMembershipApprovals(trust),
    membership: authority.liveMembership,
    async serveJoins(signal: AbortSignal) {
      const stored = trust();
      const relay = ceremony?.relay;
      const lease = registration.status();
      if (
        !stored?.delivery?.accepted ||
        stored.pendingReset ||
        !relay?.listJoins ||
        !relay.postJoinResult ||
        lease.state !== "held" ||
        !active()
      ) {
        return;
      }
      const { clawId } = stored.binding;
      const held = registrationFor(stored.binding);
      if (!held) {
        return;
      }
      const guard = () => {
        signal.throwIfAborted();
        if (!active() || !held()) {
          throw new Error("Join registration changed");
        }
      };
      const mail = await relay.listJoins(clawId, lease.holder, signal);
      for (const item of mail) {
        guard();
        const result = await authority.liveMembership.receive(item, guard);
        if (result) {
          guard();
          await relay.postJoinResult(clawId, lease.holder, item.requestId, result, signal);
        }
      }
    },
    enrollment: createDeviceEnrollment({
      relay: ceremony?.relay,
      account: (connection, id) => relayedAccounts.set(connection, id),
      signer: () => signer,
      holder() {
        const lease = registration.status();
        return active() && lease.state === "held" ? lease.holder : null;
      },
      trust,
      recovery,
      notify: deliverNotices,
    }),
    reset: {
      available: () => Boolean(resetRelay),
      start: (assertCurrent: () => void) => {
        if (!resetRelay) {
          throw new Error("Full reset needs the Discovery ceremony relay");
        }
        return resetRelay.start(assertCurrent);
      },
      status: () => resetRelay?.status() ?? { state: "idle" as const },
      cancel: () => resetRelay?.cancel() ?? false,
      subscribe(listener: () => void) {
        resetListeners.add(listener);
        return () => resetListeners.delete(listener);
      },
      stop: () => resetRelay?.stop(),
    },
    registration: {
      subscribe: (listener: () => void) => registration.subscribe(listener),
      stop() {
        stopNotices();
        return registration.stop();
      },
      status: () => registration.status(),
    },
    status: recovery.status.bind(recovery),
  };
  return { authority, api };
}

function randomGrantId() {
  return bytesToBase64url(randomBytes(16));
}
