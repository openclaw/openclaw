import { isDeepStrictEqual } from "node:util";
import {
  MAX_MEMBER_PEER_KEYS,
  MAX_OWNER_DEVICES,
  base64urlToBytes,
  bytesToBase64url,
  canonicalize,
  sha256,
  utf8,
  type BrowserDeviceKeys,
  type ClientRecoveryRequest,
  isIrohEndpointKey,
  sameGeneration,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { emptyRecord, type StoredClaw } from "./claw-store.js";
import {
  canRequestEnrollment,
  completeClientRecovery,
  prepareClientRecovery,
  type EnrollmentSelection,
  type RecoveryAuthority,
} from "./client-recovery.js";
import type {
  ClientTrust,
  GrantDelivery,
  PendingReset,
  ResetScheduler,
  Subject,
  V2Node,
} from "./client-trust.js";
import { registrationForRun, type ExclusiveRegistration } from "./exclusive-registration.js";
import { deliver, planDelivery, type GrantPublisher } from "./grant-publisher.js";
import { prepareJointBinding, type LocalBindingOwner } from "./joint-binding.js";
import {
  preparePublicationReset,
  reconcileReset,
  type PublicationResetOwner,
} from "./publication-reset.js";
import type { GenerationLineage } from "./schedule-lineage.js";

type Binding = RecoveryAuthority["binding"];
type Registration = NonNullable<RecoveryAuthority["registration"]>;
type Grant = NonNullable<RecoveryAuthority["liveGrant"]>;
export type ClientRecoveryTrustSource = {
  upgradedEndpoint?: boolean;
  exclusiveRegistration?: ExclusiveRegistration;
  binding?: LocalBindingOwner;
  publication?: GrantPublisher;
  resetOwner?: PublicationResetOwner;
  authenticatedAccount(connection: object): string | null;
  approvedRegistration(accountId: string): Registration | null;
  liveGrant(binding: Binding, accountId: string): Grant | null;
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
  notifyOwners(clawId: string, notice: ClientTrust["notices"][number]): Promise<boolean>;
};

export function scheduleLineageOfBinding({ clawId, generation }: Binding): GenerationLineage {
  return { v: 2, clawId, generation };
}

/** Sent to the browser that asked, so none of these describes another account or device. */
export type EnrollmentRefusal =
  | "already_set_up"
  | "device_limit"
  | "no_recovery_kit"
  | "not_available";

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

export function deviceLimitReached(subject: Subject) {
  return (
    subject.devices.length >=
    (subject.registration.role === "member" ? MAX_MEMBER_PEER_KEYS : MAX_OWNER_DEVICES)
  );
}

export async function recoveryMembership(
  binding: Binding,
  revision: number,
  subjects: Subject[],
  nodes: V2Node[] = [],
) {
  const membership = subjects.map(({ registration, devices, member }) =>
    member ? { registration, devices, member } : { registration, devices },
  );
  const digest = bytesToBase64url(
    await sha256(
      utf8(
        "openclaw/client-recovery/state/v2\0" +
          canonicalize({ binding, revision, membership, ...(nodes.length ? { nodes } : {}) }),
      ),
    ),
  );
  return { membership, digest };
}

function unchangedPending(previous: ClientTrust | undefined, next: Omit<Subject, "pending">) {
  const before = previous?.subjects.find(
    (s) => s.registration.accountId === next.registration.accountId,
  );
  return before?.pending &&
    isDeepStrictEqual(before.registration, next.registration) &&
    isDeepStrictEqual(before.member, next.member) &&
    isDeepStrictEqual(before.devices, next.devices)
    ? before.pending
    : null;
}

export async function advance(
  previous: ClientTrust | undefined,
  binding: Binding,
  subjects: Subject[],
  nodes = previous && sameGeneration(previous.binding, binding) ? (previous.nodes ?? []) : [],
): Promise<ClientTrust> {
  const revision = (previous?.revision ?? 0) + 1;
  const { membership, digest } = await recoveryMembership(binding, revision, subjects, nodes);
  const peers = [...subjects.flatMap((s) => s.devices), ...nodes];
  const retained = <T>(entries: Record<string, T> | undefined) =>
    entries && previous && sameGeneration(previous.binding, binding)
      ? Object.fromEntries(
          peers.flatMap(({ peerKey }) => {
            const value = entries[peerKey];
            return value === undefined ? [] : [[peerKey, value]];
          }),
        )
      : undefined;
  const activity = retained(previous?.activity);
  const deviceKinds = retained(previous?.deviceKinds);
  return {
    binding,
    ...(previous?.delivery ? { delivery: previous.delivery } : {}),
    publicBinding:
      previous?.binding.bindingDigest === binding.bindingDigest ? previous.publicBinding : null,
    revision,
    digest,
    ...(nodes.length ? { nodes } : {}),
    ...(activity ? { activity } : {}),
    ...(deviceKinds ? { deviceKinds } : {}),
    ...(previous?.binding.bindingDigest === binding.bindingDigest && previous.invites?.length
      ? { invites: previous.invites }
      : {}),
    ...(previous?.delivery?.accepted
      ? { previousGrantDigest: previous.delivery.accepted.checkpoint.grantDigest }
      : {}),
    ...(previous?.delivery?.pending
      ? { stagedGrantDigest: previous.delivery.pending.target.checkpoint.grantDigest }
      : {}),
    subjects: membership.map((subject) =>
      Object.assign({ pending: unchangedPending(previous, subject) }, subject),
    ),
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
      !trust.nodes?.some((node) => node.peerKey === peerKey) &&
      !trust.subjects.some(({ devices }) => devices.some((device) => device.peerKey === peerKey))
    );
  }
  /**
   * The device that a recovery kit replaces: the same account's entry for the same connection key,
   * whose browser lost its device keys. It keeps its place, so it does not count as another device.
   */
  function replacedDevice(
    subject: Subject,
    { peerKey, method }: Pick<EnrollmentSelection, "peerKey" | "method">,
  ) {
    return method === "kit" ? subject.devices.find((d) => d.peerKey === peerKey) : undefined;
  }
  function hasRoom(trust: ClientTrust, subject: Subject, selection: EnrollmentSelection) {
    return Boolean(
      replacedDevice(subject, selection) ||
      (!deviceLimitReached(subject) && availablePeer(trust, selection.peerKey)),
    );
  }
  function available(trust: ClientTrust, mlDsa87: string, ed25519?: string) {
    return (
      trust.publicBinding?.ownerKey !== mlDsa87 &&
      trust.publicBinding?.gatewayKey !== mlDsa87 &&
      !trust.nodes?.some(
        (node) => node.keys.mlDsa87 === mlDsa87 || node.keys.ed25519 === ed25519,
      ) &&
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
    publish: async function publish(
      signal: AbortSignal,
    ): Promise<Awaited<ReturnType<typeof publishReset>> | undefined> {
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
            return undefined;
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
        return undefined;
      }
      const result = await deliver(original.trust, source, signal, original.guard);
      const staged = result ? original : await stage(original.trust.delivery);
      if (!staged?.trust.publicBinding) {
        return undefined;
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
      const newerMembership = await serialize(async () => {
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
          {
            ...current,
            client_trust: {
              ...latest,
              previousGrantDigest: accepted.checkpoint.grantDigest,
              delivery: { accepted, pending: null },
            },
          },
          settle,
        );
        return latest.revision > accepted.checkpoint.membershipRevision;
      });
      if (newerMembership) {
        return publish(signal);
      }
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
            ...(source?.upgradedEndpoint ? { upgradedEndpoint: true } : {}),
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
    async prepare(connection: object, pair: BrowserDeviceKeys, selection: EnrollmentSelection) {
      const decided = await this.decide(connection, pair, selection);
      return "request" in decided ? decided.request : null;
    },
    /** Prepares a request, or says why not. A null refusal can still pass without a change to access. */
    decide(
      connection: object,
      pair: BrowserDeviceKeys,
      selection: EnrollmentSelection,
    ): Promise<{ request: ClientRecoveryRequest } | { refusal: EnrollmentRefusal | null }> {
      const { peerKey, method } = selection;
      const keys = { ed25519: pair.ed25519, mlDsa87: pair.mlDsa87 };
      return serialize(async () => {
        const current = await load();
        const trust = current?.client_trust;
        const registered = trust && registrationFor(trust.binding);
        if (!current || !trust || trust.pendingReset || !registered) {
          return { refusal: null };
        }
        // Accounts can't be told apart until Discovery confirms this Gateway's first publication.
        const id = source?.authenticatedAccount(connection);
        if (!id) {
          return { refusal: null };
        }
        const subject = trust.subjects.find((s) => s.registration.accountId === id);
        const replaced = subject && replacedDevice(subject, selection);
        if (
          subject?.devices.some(
            (device) =>
              (device.peerKey === peerKey && device !== replaced) ||
              device.keys.ed25519 === keys.ed25519 ||
              device.keys.mlDsa87 === keys.mlDsa87,
          )
        ) {
          return { refusal: "already_set_up" };
        }
        if (!subject || !canRequestEnrollment(subject.registration.role, selection)) {
          return { refusal: "not_available" };
        }
        if (!replaced && deviceLimitReached(subject)) {
          return { refusal: "device_limit" };
        }
        if (method === "kit" && !subject.registration.recoveryKey) {
          return { refusal: "no_recovery_kit" };
        }
        // Checked last, so a blocked account can't learn whether someone else holds these keys.
        if (!hasRoom(trust, subject, selection) || !available(trust, keys.mlDsa87, keys.ed25519)) {
          return { refusal: "not_available" };
        }
        const pending = prepareClientRecovery(
          readAttempt(trust, connection, subject).authority,
          keys,
          selection,
        );
        if (!pending) {
          return { refusal: null };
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
        return { request: structuredClone(pending) };
      });
    },
    deny(request: ClientRecoveryRequest, guard: () => void) {
      return serialize(async () => {
        const current = await load();
        const trust = current?.client_trust;
        if (!current || !trust || trust.pendingReset || request.method !== "approval") {
          return false;
        }
        const registered = registrationFor(trust.binding);
        const index = trust.subjects.findIndex(
          (s) => s.pending?.operationId === request.operationId,
        );
        const subject = trust.subjects[index];
        if (
          !registered ||
          !subject ||
          !isDeepStrictEqual(subject.pending, request) ||
          Date.now() >= request.expiresAtMs
        ) {
          return false;
        }
        const subjects = trust.subjects.with(index, { ...subject, pending: null });
        await commit({ ...current, client_trust: { ...trust, subjects } }, () => {
          guard();
          assertSame(registered(), true);
          assertSame(Date.now() < request.expiresAtMs, true);
        });
        return true;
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
          !hasRoom(trust, subject, subject.pending) ||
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
            const replaced = replacedDevice(subject, request);
            const device = {
              ...(replaced?.label ? { label: replaced.label } : {}),
              keys: request.keys,
              peerKey: request.peerKey,
              scopeDigest: request.scopeDigest,
              operationId,
              enrolledAtMs: Date.now(),
              // Removing the device that approved this browser must still remove it.
              approvedBy: isIrohEndpointKey(replaced?.approvedBy)
                ? replaced.approvedBy
                : (approval?.approvedBy ?? (request.method === "kit" ? "kit" : "owner")),
            };
            const subjects = trust.subjects.map((s) =>
              s === subject
                ? {
                    ...s,
                    devices: replaced
                      ? s.devices.map((d) => (d === replaced ? device : d))
                      : [...s.devices, device],
                  }
                : s,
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
              assertSame(hasRoom(trust, subject, request), true);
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
    async commitReset(signed: { proof: string; signal: AbortSignal; requestId?: string }) {
      const plan = resetPlan;
      if (!plan || plan.attempted) {
        return false;
      }
      plan.attempted = true;
      const verified = await plan.verify(signed.proof, signed.signal);
      if (!verified || plan !== resetPlan) {
        return false;
      }
      return serialize(async () => {
        const current = await load();
        const trust = current?.client_trust;
        if (
          !current ||
          !trust?.delivery ||
          trust.pendingReset ||
          plan !== resetPlan ||
          plan.trust !== trust ||
          plan.cron !== owner.scheduler?.()
        ) {
          return false;
        }
        const registered = registrationFor(trust.binding);
        if (!registered) {
          return false;
        }
        const successor = plan.registration;
        const operationId = plan.approval.request.operationId;
        const binding = bindingOf(successor);
        const previous = trust.subjects.find((s) => s.registration.role === "owner")?.registration;
        if (
          !previous ||
          !validRegistration(successor) ||
          successor.role !== "owner" ||
          successor.accountId !== previous.accountId ||
          binding.clawId !== current.claw_id ||
          sameGeneration(binding, trust.binding) ||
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
        const next = await advance(undefined, binding, [
          { registration: successor, devices: [], pending: null },
        ]);
        next.notices = trust.notices;
        next.publicBinding = plan.binding;
        next.delivery = {
          accepted: trust.delivery.accepted,
          pending: { target: verified.target, evidence: verified.evidence },
        };
        next.pendingReset = {
          publication: verified.publication,
          ...(signed.requestId ? { requestId: signed.requestId } : {}),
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
          signed.signal.throwIfAborted();
          assertSame(plan === resetPlan, true);
          plan.guard();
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
  };
}
