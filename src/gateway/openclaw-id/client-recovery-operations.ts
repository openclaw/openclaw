import { isDeepStrictEqual } from "node:util";
import {
  base64urlToBytes,
  bytesToBase64url,
  canonicalize,
  sha256,
  utf8,
  type BrowserDeviceKeys,
  type ClientRecoveryRequest,
  isIrohEndpointKey,
  type ClawBinding,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { GatewayCronServiceContract } from "../server-cron-contract.js";
import { emptyRecord, type StoredClaw } from "./claw-store.js";
import {
  completeClientRecovery,
  prepareClientRecovery,
  type RecoveryAuthority,
} from "./client-recovery.js";
import { registrationForRun, type ExclusiveRegistration } from "./exclusive-registration.js";
import {
  deliver,
  planDelivery,
  type GrantPublisher,
  type GrantDelivery,
} from "./grant-publisher.js";
import { prepareJointBinding, type LocalBindingOwner } from "./joint-binding.js";
import {
  preparePublicationReset,
  reconcileReset,
  type PublicationResetOwner,
  type ResetPublication,
} from "./publication-reset.js";
import type { GenerationLineage } from "./schedule-lineage.js";

type Binding = RecoveryAuthority["binding"];
type Registration = NonNullable<RecoveryAuthority["registration"]>;
type Grant = NonNullable<RecoveryAuthority["liveGrant"]>;
type Reset = {
  operationId: string;
  predecessor: Binding;
  predecessorRevision: number;
  predecessorDigest: string;
  successor: Registration;
};
export type ClientRecoveryTrustSource = {
  exclusiveRegistration?: ExclusiveRegistration;
  binding?: LocalBindingOwner;
  publication?: GrantPublisher;
  resetOwner?: PublicationResetOwner;
  authenticatedAccount(connection: object): string | null;
  approvedRegistration(accountId: string): Registration | null;
  liveGrant(binding: Binding, accountId: string): Grant | null;
  approvedReset(): Reset | null;
  resetInventory?(
    binding: Binding,
    nowMs: number,
  ): {
    hostname: string | null;
    members: number | null;
    ownerDevices: number | null;
    memberDevices: number | null;
    nodes: number | null;
    openInvites: number | null;
    pendingApprovals: number | null;
  } | null;
  publishedReset(operationId: string, binding: Binding, revision: number, digest: string): boolean;
  notifyOwners(clawId: string, notice: ClientTrust["notices"][number]): Promise<boolean>;
};

export function scheduleLineageOfBinding({ clawId, generation }: Binding): GenerationLineage {
  return { v: 2, clawId, generation };
}

export type ResetScheduler = Pick<
  GatewayCronServiceContract,
  | "getLoadedJobs"
  | "prepareStoreKey"
  | "getStoreKey"
  | "openClawIdResetImpact"
  | "suspendOpenClawIdJobs"
>;
type Suspension = Awaited<ReturnType<NonNullable<ResetScheduler["suspendOpenClawIdJobs"]>>>;
type PendingReset = Omit<Reset, "successor"> & {
  requestId?: string;
  lineage: GenerationLineage;
  storeKey: string;
  suspension?: Suspension;
  publication?: Omit<ResetPublication, "evidence">;
};

type Subject = {
  registration: Registration;
  devices: {
    keys: BrowserDeviceKeys;
    peerKey: ClientRecoveryRequest["peerKey"];
    scopeDigest: string;
    operationId: string;
    enrolledAtMs: number;
  }[];
  pending: ClientRecoveryRequest | null;
};
export type ClientTrust = {
  binding: Binding;
  publicBinding: ClawBinding | null;
  delivery?: GrantDelivery;
  revision: number;
  digest: string;
  subjects: Subject[];
  pendingReset?: PendingReset;
  notices: { type: "notify_owners"; event: "kit_used"; ref: string }[];
};

function bindingOf({ clawId, generation, rootPin, bindingDigest }: Binding): Binding {
  return { clawId, generation, rootPin, bindingDigest };
}

function validRegistration(r: Registration) {
  const { accountId, role, grantId, recoveryKey } = r;
  return (
    isDeepStrictEqual(r, { ...bindingOf(r), accountId, role, grantId, recoveryKey }) &&
    (role === "owner" || role === "member") &&
    [r.clawId, r.generation, accountId, grantId].every(
      (s) => typeof s === "string" && s.trim() && s.length <= 256,
    ) &&
    [r.rootPin, r.bindingDigest].every(
      (s) => typeof s === "string" && s.length === 43 && base64urlToBytes(s).length === 32,
    ) &&
    typeof recoveryKey === "string" &&
    recoveryKey.length === 3456 &&
    base64urlToBytes(recoveryKey).length === 2592
  );
}

export async function recoveryMembership(binding: Binding, revision: number, subjects: Subject[]) {
  const membership = subjects.map(({ registration, devices }) => ({ registration, devices }));
  const digest = bytesToBase64url(
    await sha256(
      utf8("openclaw/client-recovery/state/v2\0" + canonicalize({ binding, revision, membership })),
    ),
  );
  return { membership, digest };
}

async function advance(
  previous: ClientTrust | undefined,
  binding: Binding,
  subjects: Subject[],
): Promise<ClientTrust> {
  const revision = (previous?.revision ?? 0) + 1;
  const { membership, digest } = await recoveryMembership(binding, revision, subjects);
  return {
    binding,
    ...(previous?.delivery ? { delivery: previous.delivery } : {}),
    publicBinding:
      previous?.binding.bindingDigest === binding.bindingDigest ? previous.publicBinding : null,
    revision,
    digest,
    subjects: membership.map(({ registration, devices }) => ({
      registration,
      devices,
      pending: null,
    })),
    notices: previous?.notices ?? [],
  };
}

function assertSame(actual: unknown, expected: unknown) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error("OpenClaw ID recovery authority changed");
  }
}

export function createClientRecoveryOperations(owner: {
  serialize: <T>(work: () => Promise<T>) => Promise<T>;
  load: () => Promise<StoredClaw | undefined>;
  current: () => StoredClaw | undefined;
  commit: (record: StoredClaw, guard?: () => void) => Promise<void>;
  source?: ClientRecoveryTrustSource;
  scheduler?: () => ResetScheduler | undefined;
}) {
  const { serialize, load, commit, source } = owner;
  const registrationFor = registrationForRun(source);
  let resetPlan: Awaited<ReturnType<typeof preparePublicationReset>> = null;
  let pendingBinding: Awaited<ReturnType<typeof prepareJointBinding>> = null;
  function assertOwner(cron: ResetScheduler, storeKey: string) {
    if (owner.scheduler?.() !== cron || !storeKey || cron.getStoreKey?.() !== storeKey) {
      throw new Error("OpenClaw ID reset scheduler changed");
    }
  }
  async function suspend(current: StoredClaw) {
    const trust = current.client_trust;
    const intent = trust?.pendingReset;
    if (!trust || !intent || intent.suspension?.stopRequested === 0) {
      return;
    }
    const cron = owner.scheduler?.();
    if (
      !cron?.suspendOpenClawIdJobs ||
      !cron.prepareStoreKey ||
      !intent.lineage ||
      !intent.storeKey
    ) {
      throw new Error(
        "OpenClaw ID reset suspension pending: scheduler or retiring lineage unavailable",
      );
    }
    await cron.prepareStoreKey();
    const guard = () => {
      assertOwner(cron, intent.storeKey);
      if (owner.current()?.client_trust?.pendingReset !== intent) {
        throw new Error("OpenClaw ID reset intent changed");
      }
    };
    guard();
    const suspension = await cron.suspendOpenClawIdJobs(intent.lineage, guard);
    guard();
    await commit(
      { ...current, client_trust: { ...trust, pendingReset: { ...intent, suspension } } },
      guard,
    );
  }
  function readAttempt(trust: ClientTrust, connection: object, subject: Subject) {
    const { binding, revision, digest } = trust;
    const { registration, pending } = subject;
    const authority: RecoveryAuthority = {
      authenticatedAccountId: source?.authenticatedAccount(connection) ?? "",
      binding,
      registration,
      liveGrant: source?.liveGrant(binding, registration.accountId) ?? null,
      predecessorRevision: revision,
      predecessorDigest: digest,
    };
    return { authority, pending };
  }
  function availablePeer(trust: ClientTrust, peerKey: ClientRecoveryRequest["peerKey"]) {
    return (
      isIrohEndpointKey(peerKey) &&
      trust.delivery?.accepted?.serverKey !== peerKey &&
      !trust.subjects.some(({ devices }) => devices.some((device) => device.peerKey === peerKey))
    );
  }
  function available(trust: ClientTrust, mlDsa87: string, ed25519?: string) {
    return (
      trust.publicBinding?.ownerKey !== mlDsa87 &&
      trust.publicBinding?.gatewayKey !== mlDsa87 &&
      !trust.subjects.some(
        ({ registration, devices }) =>
          registration.recoveryKey === mlDsa87 ||
          devices.some(
            (device) => device.keys.ed25519 === ed25519 || device.keys.mlDsa87 === mlDsa87,
          ),
      )
    );
  }
  let publishingReset: ReturnType<typeof publishReset> | undefined;
  async function publishReset(
    resetting: ClientTrust,
    intent: PendingReset,
    trustSource: ClientRecoveryTrustSource,
    signal: AbortSignal,
  ) {
    const cron = owner.scheduler?.();
    if (
      !cron?.prepareStoreKey ||
      (await cron.prepareStoreKey()) !== intent.storeKey ||
      !resetting.publicBinding
    ) {
      throw new Error("OpenClaw ID reset scheduler unavailable");
    }
    const local = trustSource.resetOwner;
    const publisher = trustSource.publication;
    const { accepted, registered } = await reconcileReset(
      resetting,
      trustSource,
      signal,
      registrationFor,
    );
    await serialize(async () => {
      const current = await load();
      const latest = current?.client_trust;
      if (
        !current ||
        !latest ||
        latest.pendingReset !== intent ||
        latest.delivery !== resetting.delivery
      ) {
        throw new Error("OpenClaw ID reset superseded");
      }
      const { pendingReset: _, ...next } = latest;
      await commit(
        { ...current, client_trust: { ...next, delivery: { accepted, pending: null } } },
        () => {
          signal.throwIfAborted();
          assertOwner(cron, intent.storeKey);
          assertSame(registered(), true);
          assertSame(
            trustSource.resetOwner === local && trustSource.publication === publisher,
            true,
          );
        },
      );
    });
    return {
      state: "published" as const,
      ownerAccountId: resetting.publicBinding.accountId,
      snapshotSeq: accepted.checkpoint.membershipRevision,
      snapshotIssuedAt: Math.floor(accepted.checkpoint.issuedAtMs / 1000),
    };
  }
  return {
    status() {
      const trust = owner.current()?.client_trust;
      return (
        trust && {
          ...trust.binding,
          pendingResetOperationId: trust.pendingReset?.operationId,
          suspension: trust.pendingReset?.suspension
            ? { ...trust.pendingReset.suspension }
            : undefined,
          revision: trust.revision,
          digest: trust.digest,
        }
      );
    },
    async publish(signal: AbortSignal) {
      if (!source?.publication) {
        return undefined;
      }
      const resetting = owner.current()?.client_trust;
      if (resetting?.pendingReset && resetting.delivery) {
        return (publishingReset ??= publishReset(
          resetting,
          resetting.pendingReset,
          source,
          signal,
        ).finally(() => {
          publishingReset = undefined;
        }));
      }
      function publicationGuard(binding: Binding, digest: string | null) {
        const registered =
          digest === null ? null : registrationFor({ ...binding, bindingDigest: digest });
        return () => {
          signal.throwIfAborted();
          if (digest !== null) {
            assertSame(registered?.(), true);
          }
        };
      }
      const stage = (replace?: GrantDelivery) =>
        serialize(async () => {
          const current = await load();
          const trust = current?.client_trust;
          if (!current || !trust?.delivery || trust.pendingReset || !trust.publicBinding) {
            return;
          }
          if (replace && trust.delivery !== replace) {
            throw new Error("OpenClaw ID publication superseded");
          }
          const previous = trust.delivery.accepted?.checkpoint.bindingDigest ?? null;
          const guard = publicationGuard(trust.binding, previous);
          if (trust.delivery.pending && !replace) {
            return { trust, guard };
          }
          guard();
          const plan = await planDelivery(
            trust,
            source,
            replace?.pending?.receipt,
            replace?.pending?.request,
          );
          const next = { ...trust, delivery: { ...trust.delivery, pending: plan.pending } };
          await commit({ ...current, client_trust: next }, () => {
            guard();
            plan.guard();
          });
          return { trust: next, guard };
        });
      const original = await stage();
      if (!original) {
        return;
      }
      const result = await deliver(original.trust, source, signal, original.guard);
      const staged = result ? original : await stage(original.trust.delivery);
      if (!staged?.trust.publicBinding) {
        return;
      }
      const accepted = result ?? (await deliver(staged.trust, source, signal, staged.guard));
      if (!accepted) {
        throw new Error("OpenClaw ID publication changed during reconciliation");
      }
      const previous = staged.trust.delivery?.accepted;
      const settle =
        previous && previous.checkpoint.bindingDigest !== staged.trust.binding.bindingDigest
          ? publicationGuard(staged.trust.binding, staged.trust.binding.bindingDigest)
          : staged.guard;
      await serialize(async () => {
        const current = await load();
        const latest = current?.client_trust;
        if (
          !current ||
          !latest ||
          latest.pendingReset ||
          latest.delivery !== staged.trust.delivery
        ) {
          throw new Error("OpenClaw ID publication superseded");
        }
        await commit(
          { ...current, client_trust: { ...latest, delivery: { accepted, pending: null } } },
          settle,
        );
      });
      return {
        state: "published" as const,
        ownerAccountId: staged.trust.publicBinding.accountId,
        snapshotSeq: accepted.checkpoint.membershipRevision,
        snapshotIssuedAt: Math.floor(accepted.checkpoint.issuedAtMs / 1000),
      };
    },
    prepareBinding() {
      return serialize(async () => {
        pendingBinding = null;
        pendingBinding = await prepareJointBinding(await load(), source, registrationFor);
        return pendingBinding ? structuredClone(pendingBinding.approval) : null;
      });
    },
    commitBinding(proof: string) {
      return serialize(async () => {
        const pending = pendingBinding;
        pendingBinding = null;
        const current = await load();
        if (!pending || current !== pending.current || !(await pending.verify(proof))) {
          return false;
        }
        pending.assertApproved();
        const { binding: statement, approval, subjects } = pending;
        const trust = current?.client_trust;
        const binding = bindingOf({ ...statement, bindingDigest: approval.bindingDigest });
        const next = await advance(trust, binding, subjects);
        next.publicBinding = statement;
        const publisher = source?.publication;
        if (trust && (trust.delivery?.pending || Boolean(publisher) !== Boolean(trust.delivery))) {
          return false;
        }
        if (publisher && !trust) {
          next.delivery = { accepted: null, pending: null };
        }
        const plan =
          publisher && source
            ? await planDelivery(
                next,
                source,
                proof,
                approval.request.kind === "setup" ? approval.request : undefined,
              )
            : undefined;
        if (plan && next.delivery) {
          next.delivery = { ...next.delivery, pending: plan.pending };
        }
        await commit(
          {
            ...(current ?? emptyRecord(binding.clawId)),
            hostname: statement.hostname,
            client_trust: next,
          },
          () => {
            if (owner.current() !== current) {
              throw new Error("OpenClaw ID binding predecessor changed");
            }
            pending.assertApproved();
            assertSame(source?.publication === publisher, true);
            plan?.guard();
          },
        );
        return true;
      });
    },
    register(accountId: string) {
      return serialize(async () => {
        const current = await load();
        const trust = current?.client_trust;
        const registration = structuredClone(source?.approvedRegistration(accountId));
        if (
          !current ||
          !trust ||
          trust.pendingReset ||
          !registration ||
          !validRegistration(registration) ||
          registration.accountId !== accountId
        ) {
          return false;
        }
        const registered = registrationFor(trust.binding);
        if (!registered) {
          return false;
        }
        const binding = bindingOf(registration);
        const subjects = trust.subjects;
        const previous = subjects.find((s) => s.registration.accountId === accountId);
        const currentGrant = () => {
          const grant = source?.liveGrant(binding, accountId);
          return (
            grant?.accountId === accountId &&
            grant.role === registration.role &&
            grant.grantId === registration.grantId
          );
        };
        if (
          !isDeepStrictEqual(binding, trust.binding) ||
          registration.role !== "member" ||
          !available(trust, registration.recoveryKey) ||
          (previous &&
            (previous.registration.role !== "member" ||
              previous.registration.grantId === registration.grantId)) ||
          !currentGrant()
        ) {
          return false;
        }
        const next = await advance(trust, binding, [
          ...subjects.filter((s) => s !== previous),
          { registration, devices: [], pending: null },
        ]);
        await commit({ ...current, client_trust: next }, () => {
          assertSame(source?.approvedRegistration(accountId), registration);
          assertSame(currentGrant(), true);
          assertSame(registered(), true);
        });
        return true;
      });
    },
    prepare(
      connection: object,
      pair: BrowserDeviceKeys,
      { peerKey, method }: Pick<ClientRecoveryRequest, "peerKey" | "method">,
    ) {
      const keys = { ed25519: pair.ed25519, mlDsa87: pair.mlDsa87 };
      return serialize(async () => {
        const current = await load();
        const trust = current?.client_trust;
        if (
          !current ||
          !trust ||
          trust.pendingReset ||
          !availablePeer(trust, peerKey) ||
          !available(trust, keys.mlDsa87, keys.ed25519)
        ) {
          return null;
        }
        const registered = registrationFor(trust.binding);
        if (!registered) {
          return null;
        }
        const id = source?.authenticatedAccount(connection);
        const subject = trust.subjects.find((s) => s.registration.accountId === id);
        if (!subject) {
          return null;
        }
        const pending = prepareClientRecovery(
          readAttempt(trust, connection, subject).authority,
          keys,
          { peerKey, method },
        );
        if (!pending) {
          return null;
        }
        const subjects = trust.subjects.map((s) => (s === subject ? { ...subject, pending } : s));
        await commit({ ...current, client_trust: { ...trust, subjects } }, () => {
          assertSame(registered(), true);
          const { authority } = readAttempt(trust, connection, subject);
          assertSame(authority.authenticatedAccountId, pending.accountId);
          assertSame(authority.liveGrant, {
            accountId: pending.accountId,
            role: pending.role,
            grantId: pending.grantId,
            scopeDigest: pending.scopeDigest,
          });
          if (Date.now() >= pending.expiresAtMs) {
            throw new Error("Expired recovery request");
          }
        });
        return structuredClone(pending);
      });
    },
    complete(
      connection: object,
      operationId: string,
      proof: unknown,
      approval?: Parameters<typeof completeClientRecovery>[3],
    ) {
      return serialize(async () => {
        const current = await load();
        const trust = current?.client_trust;
        if (!current || !trust || trust.pendingReset) {
          return false;
        }
        const subject = trust.subjects.find((s) => s.pending?.operationId === operationId);
        if (
          !subject?.pending ||
          !availablePeer(trust, subject.pending.peerKey) ||
          !available(trust, subject.pending.keys.mlDsa87, subject.pending.keys.ed25519)
        ) {
          return false;
        }
        const registered = registrationFor(trust.binding);
        if (!registered) {
          return false;
        }
        const read = () => readAttempt(trust, connection, subject);
        return completeClientRecovery(
          read(),
          proof,
          async (decide) => {
            const request = decide(read());
            if (!request) {
              return false;
            }
            const device = {
              keys: request.keys,
              peerKey: request.peerKey,
              scopeDigest: request.scopeDigest,
              operationId,
              enrolledAtMs: Date.now(),
            };
            const subjects = trust.subjects.map((s) =>
              s === subject ? { ...s, devices: [...s.devices, device] } : s,
            );
            const next = await advance(trust, trust.binding, subjects);
            if (request.method === "kit") {
              next.notices = [
                ...next.notices,
                { type: "notify_owners", event: "kit_used", ref: operationId },
              ];
            }
            await commit({ ...current, client_trust: next }, () => {
              assertSame(registered(), true);
              assertSame(decide(read()), request);
            });
            return true;
          },
          approval,
        );
      });
    },
    async deliverOwnerNotices() {
      const trust = (await load())?.client_trust;
      if (!source || !trust) {
        return;
      }
      for (const notice of trust.notices) {
        if (!(await source.notifyOwners(trust.binding.clawId, { ...notice }))) {
          return;
        }
        await serialize(async () => {
          const current = await load();
          const latest = current?.client_trust;
          if (
            !current ||
            !latest ||
            latest.binding.clawId !== trust.binding.clawId ||
            !latest.notices.includes(notice)
          ) {
            return;
          }
          await commit({
            ...current,
            client_trust: { ...latest, notices: latest.notices.filter((n) => n !== notice) },
          });
        });
      }
    },
    resumeSuspension() {
      return serialize(async () => {
        const current = await load();
        if (current?.client_trust?.pendingReset) {
          await suspend(current);
        }
      });
    },
    async prepareReset(channel: string, signal: AbortSignal = new AbortController().signal) {
      const start = await serialize(async () => {
        resetPlan = null;
        if (
          channel !== "local_operator" ||
          !source?.resetOwner?.directLocalOwner() ||
          !source.publication
        ) {
          return null;
        }
        const trust = (await load())?.client_trust;
        if (!trust?.delivery?.accepted || trust.delivery.pending || trust.pendingReset) {
          return null;
        }
        const registered = registrationFor(trust.binding);
        return registered ? { trust, registered, publisher: source.publication } : null;
      });
      if (!start) {
        return null;
      }
      const remote = await start.publisher.read(start.trust.binding.clawId, signal);
      return serialize(async () => {
        if (
          signal.aborted ||
          !start.registered() ||
          source?.publication !== start.publisher ||
          owner.current()?.client_trust !== start.trust ||
          !isDeepStrictEqual(remote, start.trust.delivery?.accepted)
        ) {
          return null;
        }
        resetPlan = await preparePublicationReset(
          start.trust,
          source,
          owner.scheduler?.(),
          start.registered,
        );
        return resetPlan ? structuredClone(resetPlan.approval) : null;
      });
    },
    cancelReset(operationId: string) {
      if (resetPlan?.approval.request.operationId === operationId) {
        resetPlan = null;
      }
    },
    async commitReset(signed?: { proof: string; signal: AbortSignal; requestId?: string }) {
      const plan = resetPlan;
      if (signed) {
        if (!plan || plan.attempted) {
          return false;
        }
        plan.attempted = true;
      }
      const verified = signed && plan ? await plan.verify(signed.proof, signed.signal) : null;
      if (signed && (!verified || !plan || plan !== resetPlan)) {
        return false;
      }
      return serialize(async () => {
        const current = await load();
        const trust = current?.client_trust;
        if (Boolean(trust?.delivery) !== Boolean(signed)) {
          return false;
        }
        if (
          signed &&
          (!plan || plan !== resetPlan || plan.trust !== trust || plan.cron !== owner.scheduler?.())
        ) {
          return false;
        }
        const reset =
          signed && plan
            ? {
                operationId: plan.approval.request.operationId,
                predecessor: plan.trust.binding,
                predecessorRevision: plan.trust.revision,
                predecessorDigest: plan.trust.digest,
                successor: plan.registration,
              }
            : structuredClone(source?.approvedReset());
        if (
          !current ||
          !trust ||
          trust.pendingReset ||
          !reset ||
          !isDeepStrictEqual(reset.predecessor, trust.binding) ||
          reset.predecessorRevision !== trust.revision ||
          reset.predecessorDigest !== trust.digest
        ) {
          return false;
        }
        const registered = registrationFor(trust.binding);
        if (!registered) {
          return false;
        }
        const { successor, operationId } = reset;
        const binding = bindingOf(successor);
        const previous = trust.subjects.find((s) => s.registration.role === "owner")?.registration;
        if (
          !previous ||
          !validRegistration(successor) ||
          successor.role !== "owner" ||
          successor.accountId !== previous.accountId ||
          binding.clawId !== current.claw_id ||
          binding.generation === trust.binding.generation ||
          binding.rootPin === trust.binding.rootPin ||
          binding.bindingDigest === trust.binding.bindingDigest ||
          successor.grantId === previous.grantId ||
          !available(trust, successor.recoveryKey) ||
          !operationId.trim() ||
          operationId.length > 256
        ) {
          return false;
        }
        const lineage = scheduleLineageOfBinding(trust.binding);
        const cron = owner.scheduler?.();
        const inventory = cron?.openClawIdResetImpact?.(lineage);
        if (
          !cron?.suspendOpenClawIdJobs ||
          !inventory ||
          !cron.getStoreKey ||
          !cron.prepareStoreKey
        ) {
          throw new Error("OpenClaw ID reset requires a current automation inventory");
        }
        const storeKey = cron.getStoreKey();
        const next = await advance(signed ? undefined : trust, binding, [
          { registration: successor, devices: [], pending: null },
        ]);
        if (signed && verified && plan && trust.delivery) {
          next.notices = trust.notices;
          next.publicBinding = plan.binding;
          next.delivery = {
            accepted: trust.delivery.accepted,
            pending: { target: verified.target, evidence: verified.evidence },
          };
        }
        next.pendingReset = {
          ...(verified ? { publication: verified.publication } : {}),
          ...(signed?.requestId ? { requestId: signed.requestId } : {}),
          operationId,
          predecessor: trust.binding,
          predecessorRevision: trust.revision,
          predecessorDigest: trust.digest,
          lineage,
          storeKey,
        };
        await commit({ ...current, client_trust: next }, () => {
          assertOwner(cron, storeKey);
          assertSame(cron.openClawIdResetImpact?.(lineage), inventory);
          if (signed && plan) {
            signed.signal.throwIfAborted();
            assertSame(plan === resetPlan, true);
            plan.guard();
          } else {
            assertSame(source?.approvedReset(), reset);
            assertSame(registered(), true);
          }
        });
        resetPlan = null;
        const committed = owner.current();
        if (!committed || committed.client_trust?.pendingReset !== next.pendingReset) {
          throw new Error("OpenClaw ID reset was not installed");
        }
        await suspend(committed);
        return true;
      });
    },
    confirmPublication() {
      return serialize(async () => {
        const current = await load();
        const trust = current?.client_trust;
        if (
          !current ||
          !trust?.pendingReset ||
          trust.delivery ||
          trust.pendingReset.publication ||
          trust.pendingReset.suspension?.stopRequested !== 0 ||
          !source
        ) {
          return false;
        }
        const { pendingReset, ...next } = trust;
        const cron = owner.scheduler?.();
        if (!cron?.prepareStoreKey || (await cron.prepareStoreKey()) !== pendingReset.storeKey) {
          return false;
        }
        const registered = registrationFor(trust.binding);
        const published = () =>
          registered?.() === true &&
          source.publishedReset(
            pendingReset.operationId,
            trust.binding,
            trust.revision,
            trust.digest,
          );
        if (!published()) {
          return false;
        }
        await commit({ ...current, client_trust: next }, () => {
          assertOwner(cron, pendingReset.storeKey);
          assertSame(published(), true);
        });
        return true;
      });
    },
  };
}
