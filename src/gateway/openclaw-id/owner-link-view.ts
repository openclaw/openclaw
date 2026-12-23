import {
  isAdmitted,
  type IrohEndpointKey,
  type MemberRecord,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawIdAuthority } from "./authority.js";
import type { StoredClaw } from "./claw-store.js";
import { listInviteViews } from "./invites-view.js";
import { listMemberBrowserRequests } from "./member-browser-requests.js";
import { describeMemberDevices } from "./membership-views.js";
import { listNodeInviteViews } from "./node-invites.js";
import { deferOwnerAttention } from "./owner-attention.js";
import type { createPublicationRetry } from "./publication-retry.js";
import type { PublishOutcome } from "./publisher.js";
import type { OpenClawIdEffects } from "./service.js";

export async function readOwnerLinkStatus(params: {
  enabled: boolean;
  includeRoleReadiness?: true;
  getAuthority: () => Promise<OpenClawIdAuthority>;
  getEffects: () => Promise<OpenClawIdEffects> | undefined;
  lastPublish: PublishOutcome | undefined;
  publicationRetry: Pick<
    ReturnType<typeof createPublicationRetry>,
    "nextRetryAt" | "nextRefreshAt"
  >;
}) {
  const { enabled, getAuthority, getEffects, lastPublish, publicationRetry } = params;
  const describeMembers = async (
    members: Record<string, MemberRecord>,
    approvedAt: StoredClaw["member_approved_at"],
  ) => {
    const effects = await getEffects();
    const authority = await getAuthority();
    const profiles = await authority.memberProfiles(Object.keys(members));
    const removals = await authority.describeMemberRemoval(
      authority.current(),
      Object.keys(members),
    );
    const keys = Object.values(members).flatMap((member) => member.peer_keys);
    const activity = effects?.describeActivity?.(keys) ?? {};
    return Promise.all(
      Object.entries(members).map(async ([accountId, member]) => {
        const profile = profiles[accountId];
        return {
          accountId,
          role: profile?.effectiveRole ?? "unassigned",
          recoveryKit: Boolean(member.recovery_kit),
          peerKeys: member.peer_keys,
          email: profile?.email ?? null,
          displayName: profile?.displayName ?? null,
          approvedAt: approvedAt?.[accountId] ?? null,
          removal: removals[accountId],
          devices: (await describeMemberDevices(member)).map((device) =>
            Object.assign(
              {
                peerKey: device.peer_key,
                deviceFp: device.device_fp,
                label: device.label,
                approvedBy: device.approved_by,
                lastSeen: device.last_seen,
              },
              activity[device.peer_key] ?? { connections: 0, lastSeenAt: null, runs: [] },
            ),
          ),
        };
      }),
    );
  };

  if (!enabled) {
    return { linked: false as const, publication: undefined };
  }
  const record = await (await getAuthority()).load();
  const state = record?.authority;
  const defer = deferOwnerAttention(record);
  const { describeOwnerDevices } = await import("./owner-devices-view.js");

  const members = state ? await describeMembers(state.members, record?.member_approved_at) : [];
  const cfg = getRuntimeConfigSnapshot() ?? undefined;
  const definitions = cfg?.gateway?.roles?.definitions ?? {};
  const sandboxReadiness = params.includeRoleReadiness
    ? (await import("./sandbox-availability.js")).createRoleSandboxReadinessCheck(cfg)
    : undefined;
  const codeModeReadiness = params.includeRoleReadiness
    ? (await import("./participant-code-mode.js")).readRoleCodeModeReadiness
    : undefined;
  const defined = (name: string) => Object.hasOwn(definitions, name);
  return {
    roles: await Promise.all(
      [...new Set([...Object.keys(definitions), ...members.map((member) => member.role)])]
        .toSorted()
        .map(async (name) => {
          const definition = defined(name) ? definitions[name] : undefined;
          if (!definition) {
            return { name, defined: false as const, requiresSandbox: false };
          }
          const requiresSandbox = definition.sandbox === "required";
          const sandbox =
            requiresSandbox && sandboxReadiness
              ? await sandboxReadiness(definition.agents)
              : undefined;
          const codeMode =
            definition.sessions.maxInvitedAccess === "send" && codeModeReadiness
              ? codeModeReadiness(cfg, definition.agents)
              : undefined;
          const role: {
            name: string;
            defined: true;
            sessions: typeof definition.sessions.others;
            maxInvitedAccess?: typeof definition.sessions.maxInvitedAccess;
            invitedPermission?: typeof definition.sessions.invitedPermission;
            requiresSandbox: boolean;
            sandbox: typeof sandbox;
            codeMode: typeof codeMode;
            admin: boolean;
          } = {
            name,
            defined: true,
            sessions: definition.sessions.others,
            requiresSandbox,
            sandbox,
            codeMode,
            admin: definition.scopes.includes("operator.admin"),
          };
          if (definition.sessions.maxInvitedAccess !== undefined) {
            role.maxInvitedAccess = definition.sessions.maxInvitedAccess;
            role.invitedPermission = definition.sessions.invitedPermission ?? "workspace";
          }
          return role;
        }),
    ),
    linked: Boolean(state),
    clawId: record?.claw_id,
    hostname: record?.hostname ?? undefined,
    rootPub: state?.anchor.root_pub,
    seq: state?.seq,
    binding: record?.binding
      ? {
          bindingSeq: record.binding.body.binding_seq,
          kSrv: record.binding.body.k_srv,
          kGw: record.binding.body.k_gw,
          publishedBindingSeq: record.discovery.published_binding_seq,
        }
      : undefined,
    ownerDevices: state ? describeOwnerDevices(state, Math.floor(Date.now() / 1000)) : [],
    members: members.map((member) => Object.assign(member, { roleDefined: defined(member.role) })),
    browserRequests: defer
      ? []
      : listMemberBrowserRequests(record, members, Math.floor(Date.now() / 1000)),
    recoveryUses: defer ? [] : (record?.member_recovery_uses ?? []),
    existingProfiles: await (await getAuthority()).inviteProfiles(),
    invites: listInviteViews(record, Math.floor(Date.now() / 1000)).filter(
      (i) => !defer || i.status !== "pending",
    ),
    nodes: Object.entries(state?.nodes ?? {})
      .filter(
        ([key]) =>
          // SAFETY: nodes is keyed by IrohEndpointKey; Object.entries widens keys to string.
          state && isAdmitted(state, key as IrohEndpointKey, Math.floor(Date.now() / 1000)),
      )
      .map(([peerKey, node]) => ({
        peerKey,
        label: node.label,
        description: node.description,
        listedSeq: node.listed_seq,
        addedBy: node.added_by,
        lastSeen: node.last_seen,
        inviteId: node.invite_id,
        ownerDevice: node.owner_device,
      })),
    nodeInvites: (await listNodeInviteViews(record, Math.floor(Date.now() / 1000))).filter(
      (i) => !defer || i.status !== "pending",
    ),
    publication:
      (lastPublish?.state === "failed"
        ? { ...lastPublish, retryAt: publicationRetry.nextRetryAt() }
        : lastPublish?.state === "published"
          ? { ...lastPublish, refreshAt: publicationRetry.nextRefreshAt() }
          : lastPublish) ??
      (record?.discovery.owner_account_id
        ? {
            state: "published" as const,
            ownerAccountId: record.discovery.owner_account_id,
            snapshotSeq: record.discovery.published_snapshot_seq,
            snapshotIssuedAt: record.discovery.published_snapshot_at ?? 0,
          }
        : undefined),
  };
}
