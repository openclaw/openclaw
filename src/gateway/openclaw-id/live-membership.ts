import { z } from "zod";
import {
  bytesToBase64url,
  randomBytes,
  nativeMlDsa87,
  verifyJoin,
  joinCode,
  memberScopeDigest,
  nodeKeyId,
  nodeScopeDigest,
  MAX_INVITES,
  MAX_INVITE_LIFETIME_SECONDS,
  MAX_NODE_INVITE_LIFETIME_SECONDS,
  PENDING_REDEMPTION_TTL_SECONDS,
  isIrohEndpointKey,
  isMemberRole,
  type JoinProof,
  sameGeneration,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { InviteReport, MemberRemoval, StoredClaw } from "./claw-store.js";
import {
  advance,
  deviceLimitReached,
  type ClientRecoveryTrustSource,
} from "./client-recovery-operations.js";
import type { ClientTrust, Subject, V2Invite } from "./client-trust.js";
import { registrationForRun } from "./exclusive-registration.js";
import { ownerScopeDigest, validateLiveTrust } from "./live-authority-inventory.js";
import type { OpenClawIdMemberActivityReader } from "./member-activity.js";
import type { createMemberAutomations } from "./member-automations.js";
import type { OpenClawIdMemberProfiles } from "./member-profiles.js";
import {
  createRoleSandboxReadinessCheck,
  sandboxUnavailableDetail,
} from "./sandbox-availability.js";

const id = z.string().trim().min(1).max(256);
const peer = id.refine(isIrohEndpointKey);
const roleSchema = id.refine(isMemberRole);
const base = { revision: z.number().int().positive(), digest: id };
const change = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("inviteMember"),
    ...base,
    role: roleSchema,
    audience: z.strictObject({ kind: z.enum(["account_id", "email"]), value: id }),
    expiresAtMs: z.number().int(),
    profileId: id.optional(),
    placeholder: z.literal(true).optional(),
  }),
  z.strictObject({
    action: z.literal("inviteNode"),
    ...base,
    label: id,
    expiresAtMs: z.number().int(),
    parentPeerKey: peer.optional(),
  }),
  z.strictObject({ action: z.literal("approve"), ...base, inviteId: id, code: id }),
  z.strictObject({ action: z.enum(["deny", "revokeInvite"]), ...base, inviteId: id }),
  z.strictObject({ action: z.literal("removeMember"), ...base, accountId: id }),
  z.strictObject({ action: z.literal("clearMemberKit"), ...base, accountId: id }),
  z.strictObject({ action: z.literal("setRole"), ...base, accountId: id, role: roleSchema }),
  z.strictObject({ action: z.enum(["removeDevice", "removeNode"]), ...base, peerKey: peer }),
  z.strictObject({
    action: z.literal("setRecoveryKey"),
    ...base,
    recoveryKey: z.string().length(3456).nullable(),
  }),
]);
export type MembershipActor =
  | { kind: "owner"; peerKey?: string }
  | { kind: "member"; peerKey: string; accountId: string };
export type JoinMail = {
  requestId: string;
  join: JoinProof;
  email: string | null;
  expiresAtMs: number;
};
export type JoinResult = { ok: false } | { ok: true; grantId: string; scopeDigest: string };
function check(
  value: unknown,
  detail = "Membership changed. Refresh the list and try again.",
): asserts value {
  if (!value) {
    throw new Error(detail);
  }
}
function deviceRemoval(subject: Subject, peerKey: string, actor: MembershipActor) {
  const removed = new Set([peerKey]);
  for (const parent of removed) {
    for (const device of subject.devices) {
      if (device.approvedBy === parent) {
        removed.add(device.peerKey);
      }
    }
  }
  const refusal =
    actor.peerKey && removed.has(actor.peerKey)
      ? "Use a different device to revoke this approval chain."
      : subject.registration.role === "owner" && removed.size === subject.devices.length
        ? "You cannot remove the last owner device. Approve another device first."
        : undefined;
  return { removed, refusal };
}
function validInvites(trust: ClientTrust) {
  return (trust.invites ?? []).filter((i) => i.expiresAtMs > Date.now());
}
function scopedDevices(subject: Subject, scopeDigest: string) {
  return subject.devices.map((device) =>
    device.scopeDigest === scopeDigest ? device : { ...device, scopeDigest },
  );
}
export async function requireRole(name: string) {
  const cfg = getRuntimeConfigSnapshot() ?? undefined;
  const roles = cfg?.gateway?.roles?.definitions;
  check(roles && Object.hasOwn(roles, name), "Choose a role defined on this claw.");
  const definition = roles[name];
  check(definition);
  if (definition.sandbox === "required") {
    const readiness = await createRoleSandboxReadinessCheck(cfg)(definition.agents);
    if (readiness.ready === false) {
      throw new Error(sandboxUnavailableDetail(name, readiness));
    }
  }
}
export async function freshMemberGrant(
  binding: ClientTrust["binding"],
  accountId: string,
  role: string,
) {
  return {
    registration: {
      ...binding,
      role: "member" as const,
      accountId,
      grantId: crypto.randomUUID(),
      recoveryKey: "",
    },
    member: { role, scopeDigest: await memberScopeDigest(role) },
    devices: [],
    pending: null,
  } satisfies Subject;
}

export function createLiveMembership(owner: {
  serialize: <T>(work: () => Promise<T>) => Promise<T>;
  load: () => Promise<StoredClaw | undefined>;
  current: () => StoredClaw | undefined;
  commit: (
    record: StoredClaw,
    guard: () => void,
    requestedRoles?: ReadonlyMap<string, string>,
    transition?: boolean,
    removal?: MemberRemoval,
  ) => Promise<void>;
  source?: ClientRecoveryTrustSource;
  profiles: OpenClawIdMemberProfiles;
  onReduced?: (profileId: string) => Promise<void>;
  describeRemoval?: ReturnType<typeof createMemberAutomations>["describeRemoval"];
}) {
  const registered = registrationForRun(owner.source);
  async function state(guard: () => void) {
    const record = await owner.load();
    const trust = record?.client_trust;
    const binding = trust?.publicBinding;
    check(
      record && trust && binding && !trust.pendingReset && trust.delivery?.accepted,
      "OpenClaw ID membership is unavailable.",
    );
    const current = registered(trust.binding);
    const assertCurrent = () => {
      guard();
      check(current?.() && owner.current() === record);
    };
    assertCurrent();
    return { record, trust, binding, assertCurrent };
  }
  return {
    async list(
      actor: MembershipActor,
      guard: () => void,
      describeActivity?: OpenClawIdMemberActivityReader["describe"],
    ) {
      const { trust, binding, record, assertCurrent } = await state(guard);
      const subjects = trust.subjects.filter(
        (s) => s.member && (actor.kind === "owner" || s.registration.accountId === actor.accountId),
      );
      const profiles = await owner.profiles.read(subjects.map((s) => s.registration.accountId));
      const removals =
        actor.kind === "owner"
          ? await owner.describeRemoval?.(
              record,
              subjects.map((s) => s.registration.accountId),
            )
          : undefined;
      const existingProfiles = actor.kind === "owner" ? await owner.profiles.inviteProfiles() : [];
      const activity =
        actor.kind === "owner"
          ? describeActivity?.(trust.subjects.flatMap((s) => s.devices.map((d) => d.peerKey)))
          : undefined;
      assertCurrent();
      const devicesOf = (s: Subject) =>
        s.devices.map((d) => ({
          peerKey: d.peerKey,
          label: d.label ?? (s.member ? "Device" : `Device · ${d.peerKey.slice(-8)}`),
          enrolledAtMs: d.enrolledAtMs,
          ...activity?.[d.peerKey],
          lastSeenAt: Math.max(
            activity?.[d.peerKey]?.lastSeenAt ?? 0,
            (trust.activity?.[d.peerKey] ?? Math.floor(d.enrolledAtMs / 1000)) * 1000,
          ),
          ...(d.approvedBy === "kit" || d.approvedBy === "owner" ? { approval: d.approvedBy } : {}),
          ...(isIrohEndpointKey(d.approvedBy) ? { approvedByPeerKey: d.approvedBy } : {}),
          removable: !deviceRemoval(s, d.peerKey, actor).refusal,
        }));
      const ownerSubject =
        actor.kind === "owner"
          ? trust.subjects.find((s) => s.registration.role === "owner")
          : undefined;
      return {
        ...trust.binding,
        hostname: binding.hostname,
        revision: trust.revision,
        digest: trust.digest,
        role: actor.kind,
        accountId: actor.kind === "owner" ? binding.accountId : actor.accountId,
        currentPeerKey: actor.peerKey,
        existingProfiles,
        ...(ownerSubject ? { ownerDevices: devicesOf(ownerSubject) } : {}),
        members: subjects.map((s) => {
          const { accountId, grantId, recoveryKey } = s.registration;
          const profile = profiles[accountId];
          return {
            accountId,
            grantId,
            role: profile?.effectiveRole ?? s.member?.role,
            email: profile?.email ?? null,
            displayName: profile?.displayName ?? null,
            hasKit: Boolean(recoveryKey),
            approvedAt: record.member_approved_at?.[accountId] ?? null,
            removal: removals?.[accountId],
            devices: devicesOf(s),
          };
        }),
        nodes:
          actor.kind === "owner"
            ? (trust.nodes ?? []).map(({ nodeId, peerKey, description, parentPeerKey }) => ({
                nodeId,
                peerKey,
                description,
                parentPeerKey,
              }))
            : [],
        invites:
          actor.kind === "owner"
            ? validInvites(trust).map((i) => ({
                inviteId: i.inviteId,
                kind: i.kind,
                label: i.label,
                expiresAtMs: i.expiresAtMs,
                role: i.kind === "member" ? i.role : undefined,
                profileId: i.kind === "member" ? i.profileId : undefined,
                parentPeerKey: i.kind === "node" ? i.parentPeerKey : undefined,
                pending: i.pending
                  ? {
                      request: i.pending.request,
                      requestedAtMs: i.pending.requestedAtMs,
                      code: i.pending.code,
                    }
                  : undefined,
              }))
            : [],
        recoveryUses: actor.kind === "owner" ? (record.member_recovery_uses ?? []) : [],
      };
    },
    receive(mail: JoinMail, guard: () => void) {
      return owner.serialize(async (): Promise<JoinResult | null> => {
        const { record, trust, assertCurrent } = await state(guard);
        const { requestId, join, email } = mail;
        const request = join.request;
        const previously = trust.subjects.find(
          (s) =>
            s.member &&
            s.devices.some((d) => d.operationId === requestId && d.peerKey === request.peerKey),
        );
        const node = trust.nodes?.find(
          (n) => n.operationId === requestId && n.peerKey === request.peerKey,
        );
        if (previously?.member || node) {
          if (trust.delivery?.accepted?.checkpoint.membershipRevision !== trust.revision) {
            return null;
          }
          if (node) {
            return { ok: true, grantId: node.grantId, scopeDigest: node.scopeDigest };
          }
          check(previously?.member);
          return {
            ok: true,
            grantId: previously.registration.grantId,
            scopeDigest: previously.member.scopeDigest,
          };
        }
        const invites = validInvites(trust);
        const invite = invites.find((i) => i.inviteId === request.inviteId);
        if (
          !invite ||
          request.bindingDigest !== trust.binding.bindingDigest ||
          request.clawId !== trust.binding.clawId ||
          !sameGeneration(request, trust.binding) ||
          request.target.role !== invite.kind
        ) {
          return { ok: false };
        }
        if (invite.pending) {
          return invite.pending.requestId === requestId ? null : { ok: false };
        }
        if (invite.kind === "member") {
          if (
            request.target.role !== "member" ||
            request.target.accountId === trust.publicBinding?.accountId
          ) {
            return { ok: false };
          }
          const { kind, value } = invite.audience;
          if (
            kind === "email"
              ? email?.trim().toLowerCase() !== value.toLowerCase()
              : request.target.accountId !== value
          ) {
            return { ok: false };
          }
        }
        if (!(await verifyJoin(join, nativeMlDsa87, invite.secret))) {
          return { ok: false };
        }
        const code = await joinCode(request);
        const requestedAtMs = Date.now();
        const expiresAtMs = Math.min(
          mail.expiresAtMs,
          requestedAtMs + PENDING_REDEMPTION_TTL_SECONDS * 1000,
        );
        if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= requestedAtMs) {
          return { ok: false };
        }
        const pending = { requestId, code, request, email, requestedAtMs };
        await owner.commit(
          {
            ...record,
            client_trust: {
              ...trust,
              invites: invites.with(invites.indexOf(invite), {
                ...invite,
                pending,
                expiresAtMs,
              }),
            },
          },
          () => {
            assertCurrent();
            check(Date.now() < Math.min(invite.expiresAtMs, expiresAtMs));
          },
        );
        return null;
      });
    },
    async mutate(actor: MembershipActor, input: unknown, guard: () => void) {
      const op = change.parse(input);
      check(
        actor.kind === "owner" || op.action === "removeDevice" || op.action === "setRecoveryKey",
        "Only an owner can manage other people or nodes.",
      );
      const result = await owner.serialize(async () => {
        const { record, trust, binding, assertCurrent } = await state(guard);
        const cfg = getRuntimeConfigSnapshot();
        const checkCommit = () => {
          assertCurrent();
          check(getRuntimeConfigSnapshot() === cfg);
        };
        check(op.revision === trust.revision && op.digest === trust.digest);
        let invites = validInvites(trust);
        let subjects = trust.subjects;
        let nodes = trust.nodes ?? [];
        const changedRoles = new Map<string, string>();
        let removedProfile: string | undefined;
        let profileReport = record.invite_reports;
        let deadline: number | undefined;
        if (op.action === "inviteMember" || op.action === "inviteNode") {
          const { expiresAtMs } = op;
          const now = Date.now();
          const max =
            op.action === "inviteMember"
              ? MAX_INVITE_LIFETIME_SECONDS
              : MAX_NODE_INVITE_LIFETIME_SECONDS;
          check(
            invites.length < MAX_INVITES && expiresAtMs > now && expiresAtMs <= now + max * 1000,
            "Choose a valid invite lifetime.",
          );
          const inviteId = crypto.randomUUID();
          const secret = bytesToBase64url(randomBytes(32));
          const common = { inviteId, secret, expiresAtMs };
          let invite: V2Invite;
          if (op.action === "inviteMember") {
            await requireRole(op.role);
            let profileId = op.profileId;
            if (profileId) {
              check(
                !op.placeholder &&
                  (await owner.profiles.inviteProfiles()).some((p) => p.id === profileId),
                "Choose an available profile.",
              );
            }
            if (op.placeholder) {
              check(op.audience.kind === "email");
              checkCommit();
              profileId = (
                await owner.profiles.ensureInvitePlaceholder({
                  name: op.audience.value,
                  role: op.role,
                  reuseProfileIds: invites.flatMap((i) =>
                    i.kind === "member" &&
                    i.placeholder &&
                    i.profileId &&
                    i.label === op.audience.value
                      ? [i.profileId]
                      : [],
                  ),
                })
              ).id;
            }
            invite = {
              ...common,
              kind: "member",
              role: op.role,
              label: op.audience.value,
              audience: op.audience,
              ...(profileId ? { profileId } : {}),
              ...(op.placeholder ? { placeholder: true } : {}),
            };
          } else {
            if (op.parentPeerKey) {
              check(actor.kind === "owner" && actor.peerKey === op.parentPeerKey);
            }
            invite = {
              ...common,
              kind: "node",
              label: op.label,
              ...(op.parentPeerKey ? { parentPeerKey: op.parentPeerKey } : {}),
            };
          }
          const url = new URL(
            `${invite.kind === "node" ? "openclaw-node" : "https"}://${binding.hostname}/join`,
          );
          url.hash = new URLSearchParams({
            v: "2",
            clawId: binding.clawId,
            generation: binding.generation,
            bindingDigest: trust.binding.bindingDigest,
            inviteId,
            secret,
          }).toString();
          await owner.commit(
            { ...record, client_trust: { ...trust, invites: [...invites, invite] } },
            checkCommit,
          );
          return {
            url: url.href,
            inviteId,
            ...(invite.kind === "member" && invite.profileId
              ? { profileId: invite.profileId }
              : {}),
          };
        }
        if ("inviteId" in op) {
          const invite = invites.find((i) => i.inviteId === op.inviteId);
          check(invite);
          invites = invites.filter((i) => i !== invite);
          if (op.action !== "approve") {
            await owner.commit({ ...record, client_trust: { ...trust, invites } }, checkCommit);
            return { ok: true };
          }
          deadline = invite.expiresAtMs;
          const pending = invite.pending;
          check(
            pending && pending.code === op.code.toUpperCase(),
            "Confirm the matching code on both devices.",
          );
          const { target, keys, peerKey } = pending.request;
          const operationId = pending.requestId;
          const enrolledAtMs = Date.now();
          if (target.role === "member" && invite.kind === "member") {
            const { accountId, label } = target;
            const { role } = invite;
            await requireRole(role);
            const existing = subjects.find((s) => s.registration.accountId === accountId);
            check(!existing || existing.member);
            check(
              !existing || !deviceLimitReached(existing),
              "Remove a member device before adding another.",
            );
            const grant = existing
              ? {
                  registration: existing.registration,
                  member: { role, scopeDigest: await memberScopeDigest(role) },
                }
              : await freshMemberGrant(trust.binding, accountId, role);
            const { scopeDigest } = grant.member;
            const member: Subject = {
              ...grant,
              devices: [
                ...(existing ? scopedDevices(existing, scopeDigest) : []),
                {
                  keys,
                  peerKey,
                  scopeDigest,
                  operationId,
                  enrolledAtMs,
                  label,
                  approvedBy: "owner",
                },
              ],
              pending: null,
            };
            if (existing) {
              changedRoles.set(accountId, role);
              subjects = subjects.with(subjects.indexOf(existing), member);
            } else {
              subjects = [...subjects, member];
            }
            let profile: InviteReport["existingProfile"];
            if (invite.profileId) {
              profile = invite.placeholder
                ? { id: invite.profileId, displayName: invite.label, placeholder: true }
                : (await owner.profiles.inviteProfiles()).find((p) => p.id === invite.profileId);
            }
            profileReport = {
              ...profileReport,
              [invite.inviteId]: {
                account_id: accountId,
                resolution: "approved",
                resolved_at: Math.floor(enrolledAtMs / 1000),
                display_name: null,
                email: pending.email,
                location_hint: null,
                ...(profile ? { existingProfile: profile } : {}),
              },
            };
          } else if (target.role === "node" && invite.kind === "node") {
            const { description } = target;
            const parent = invite.parentPeerKey;
            if (parent) {
              check(
                subjects.some(
                  (s) =>
                    s.registration.role === "owner" && s.devices.some((d) => d.peerKey === parent),
                ),
              );
              nodes = nodes.filter((n) => n.parentPeerKey !== parent);
            }
            nodes = [
              ...nodes,
              {
                nodeId: crypto.randomUUID(),
                grantId: crypto.randomUUID(),
                keys,
                peerKey,
                description,
                operationId,
                enrolledAtMs,
                keyId: await nodeKeyId(keys),
                scopeDigest: await nodeScopeDigest(description),
                ...(parent ? { parentPeerKey: parent } : {}),
              },
            ];
          } else {
            throw new Error("Invitation type changed.");
          }
        } else if (op.action === "removeNode") {
          check(nodes.some((n) => n.peerKey === op.peerKey));
          nodes = nodes.filter((n) => n.peerKey !== op.peerKey);
        } else if (op.action === "removeDevice") {
          const subject = subjects.find((s) => s.devices.some((d) => d.peerKey === op.peerKey));
          check(
            subject &&
              (actor.kind === "owner" ||
                (subject.member && actor.accountId === subject.registration.accountId)),
          );
          const { removed, refusal } = deviceRemoval(subject, op.peerKey, actor);
          check(!refusal, refusal);
          if (subject.registration.role === "owner") {
            nodes = nodes.filter((n) => !n.parentPeerKey || !removed.has(n.parentPeerKey));
            invites = invites.filter(
              (i) => i.kind !== "node" || !i.parentPeerKey || !removed.has(i.parentPeerKey),
            );
          }
          subjects = subjects.map((s) =>
            s === subject ? { ...s, devices: s.devices.filter((d) => !removed.has(d.peerKey)) } : s,
          );
        } else if (op.action === "setRecoveryKey" || op.action === "clearMemberKit") {
          const accountId =
            op.action === "clearMemberKit"
              ? op.accountId
              : actor.kind === "member"
                ? actor.accountId
                : undefined;
          const recoveryKey = op.action === "clearMemberKit" ? "" : (op.recoveryKey ?? "");
          const subject = subjects.find((s) => s.member && s.registration.accountId === accountId);
          check(subject && (op.action !== "clearMemberKit" || subject.registration.recoveryKey));
          subjects = subjects.map((s) =>
            s === subject ? { ...s, registration: { ...s.registration, recoveryKey } } : s,
          );
        } else if (op.action === "setRole" || op.action === "removeMember") {
          const subject = subjects.find(
            (s) => s.member && s.registration.accountId === op.accountId,
          );
          check(subject);
          if (op.action === "removeMember") {
            removedProfile = (await owner.profiles.read([op.accountId]))[op.accountId]?.id;
            subjects = subjects.filter((s) => s !== subject);
            invites = invites.filter((invite) => {
              const target = invite.pending?.request.target;
              return target?.role !== "member" || target.accountId !== op.accountId;
            });
          } else {
            await requireRole(op.role);
            const scopeDigest = await memberScopeDigest(op.role);
            changedRoles.set(op.accountId, op.role);
            subjects = subjects.map((s) =>
              s === subject
                ? {
                    ...s,
                    member: { role: op.role, scopeDigest },
                    devices: scopedDevices(s, scopeDigest),
                  }
                : s,
            );
          }
        } else {
          throw new Error("Unsupported membership action");
        }
        const next = await advance(trust, trust.binding, subjects, nodes);
        next.invites = invites;
        await validateLiveTrust(next, await ownerScopeDigest());
        const removal: MemberRemoval | undefined =
          op.action === "removeMember" ? { accountId: op.accountId } : undefined;
        await owner.commit(
          {
            ...record,
            client_trust: next,
            ...(profileReport ? { invite_reports: profileReport } : {}),
          },
          () => {
            checkCommit();
            check(!deadline || Date.now() < deadline);
          },
          changedRoles,
          false,
          removal,
        );
        if (removedProfile) {
          await owner.onReduced?.(removedProfile);
        }
        return { ok: true, unconfirmedStops: removal?.unconfirmedStops };
      });
      if (!("unconfirmedStops" in result)) {
        return result;
      }
      const automationsUnconfirmed = await result.unconfirmedStops;
      return { ok: true, ...(automationsUnconfirmed ? { automationsUnconfirmed } : {}) };
    },
  };
}
