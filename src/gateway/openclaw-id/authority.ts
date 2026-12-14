import { isDeepStrictEqual } from "node:util";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  DEFAULT_INACTIVITY_WINDOWS,
  dropInactive,
  isAdmitted,
  isIrohEndpointKey,
  isKeyFingerprint,
  isOwnerDeviceActive,
  linkClaw,
  nextInactivityDrop,
  nextOwnerExpiry,
  ownerDeviceListedSeq,
  ownerPeerListedSeq,
  recordSeen,
  randomBytes,
  bytesToHex,
  submitRedemption,
  submitStatement,
  type AuthorityState,
  type Channel,
  type Ed25519PublicKey,
  type InactivityWindows,
  type IrohEndpointKey,
  parseStatement,
  registerInvite,
  ROOT_EPOCH,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { notifyListeners, registerListener } from "../../shared/listeners.js";
import type { AuthorityAccepted, AuthorityRefusal } from "./authority-result.js";
import { verifyBinding } from "./binding-check.js";
import {
  needsAllowlistUpgrade,
  upgradeNodeCollections,
  upgradeToAllowlist,
} from "./claw-migration.js";
import {
  assertSameClawIdentity,
  assertStoredClawText,
  clawStoreRows,
  emptyRecord,
  readStoredClaw,
  writeStoredClaw,
  storedOwnerProfile,
  type InviteReport,
  type OpenClawIdAccount,
  type StoredClaw,
} from "./claw-store.js";
import { nextPeopleExpiry, retainOpenInviteSubmitters } from "./invite-expiry.js";
import {
  deleteEndedInvitePlaceholders,
  selectInviteProfile,
  type InvitePublicationTarget,
  type InviteRegistration,
} from "./invite-profile.js";
import { withSweptInvites, resolveReport, resolvedInvite } from "./invite-sweep.js";
import { createBrowserRequestHandler, retainBrowserRequests } from "./member-browser-requests.js";
import type { PreparedMemberRole } from "./member-profile-role-contract.js";
import { createCanonicalMemberProfiles, type OpenClawIdMemberProfiles } from "./member-profiles.js";
import { retainMemberRecoveryUses } from "./member-recovery-uses.js";
import {
  assertMemberRoleDefined,
  assertSandboxGrantReady,
  roleChangeDisconnects,
  refuseMemberRole,
} from "./member-role-change.js";
import {
  listAdmitted,
  listBoundMemberTokens,
  listOrphanedMemberTokens,
  readMemberView,
  readOwnerView,
} from "./membership-views.js";
import { createNodeInviteOperations } from "./node-invites.js";
import { createRebindOperations } from "./rebind-operations.js";
import { createTokenBindingOperations, type DeviceTokenRef } from "./token-binding-operations.js";
import type { OpenClawIdTunnelPrincipal } from "./tunnel-principal.js";
import { createUnlinkOperations } from "./unlink-operations.js";

export type LinkPreparation = {
  claw_id: string;
  hostname: string;
  k_srv: IrohEndpointKey;
  k_gw: Ed25519PublicKey;
  binding_seq: 1;
  root_epoch: typeof ROOT_EPOCH;
};

export type LinkCommit = {
  root_pub: Ed25519PublicKey;
  owner_device: unknown;
  binding: unknown;
};

const nowSeconds = () => Math.floor(Date.now() / 1000);

export type RedemptionSender = {
  account_id: string;
  email: string | null;
  display_name?: string | null;
  location_hint?: string | null;
};

class TunnelOwnerLost extends Error {}

export type TunnelInviteOwner = {
  peerKey: IrohEndpointKey;
  submitter: NonNullable<InviteReport["tunnelSubmitter"]>;
  isCurrent: () => boolean;
};

function ownerForPeer(state: AuthorityState, peerKey: IrohEndpointKey, now: number) {
  return Object.entries(state.owner_devices).find(
    ([, device]) =>
      isOwnerDeviceActive(device, now) && device.cert.body.peer_keys.includes(peerKey),
  );
}

function savedTunnelInviteTarget(
  current: StoredClaw,
  input: InviteRegistration,
  caller: TunnelInviteOwner,
): InvitePublicationTarget | undefined {
  const parsed = parseStatement(input.cap, "InviteCap");
  if (!parsed.ok) {
    return undefined;
  }
  const { body: cap, signer } = parsed.statement;
  const invite = current.authority?.invites[cap.invite_id];
  const report = current.invite_reports?.[cap.invite_id];
  const profile = report?.existingProfile;
  if (
    invite?.status !== "open" ||
    !invite.created_by ||
    !isDeepStrictEqual(invite.cap, cap) ||
    invite.proof_key !== bytesToHex(input.proofKey) ||
    profile?.placeholder ||
    profile?.id !== input.existingProfileId
  ) {
    return undefined;
  }
  const creator =
    invite.created_by === "root"
      ? undefined
      : current.authority?.owner_devices[invite.created_by]?.cert.body;
  const matchesCaller = report?.tunnelSubmitter
    ? isDeepStrictEqual(report.tunnelSubmitter, caller.submitter)
    : creator?.peer_keys.includes(caller.peerKey);
  const signingKey =
    invite.created_by === "root" ? current.authority?.anchor.root_pub : creator?.device_pub;
  return matchesCaller && signingKey === signer
    ? { clawId: cap.claw_id, inviteId: cap.invite_id, secretHash: cap.secret_hash }
    : undefined;
}

export function createOpenClawIdAuthority(
  store: {
    read: () => Promise<StoredClaw | undefined>;
    write: (
      record: StoredClaw,
      assertCurrent?: () => void,
      roles?: readonly PreparedMemberRole[],
      onCommitted?: () => void,
    ) => Promise<void>;
    profiles?: OpenClawIdMemberProfiles;
  } = {
    read: readStoredClaw,
    write: writeStoredClaw,
  },
  memberRolesEnabled: () => boolean = () => true,
  onMemberAccessReduced?: (profileId: string) => Promise<void>,
) {
  const profiles = store.profiles ?? createCanonicalMemberProfiles(onMemberAccessReduced);
  let record: StoredClaw | undefined;
  let loading: Promise<StoredClaw | undefined> | undefined;
  let writeFailure: Error | undefined;
  const peopleListeners = new Set<() => void>();
  let queue: Promise<unknown> = Promise.resolve();
  const settleRoles = (roles: readonly PreparedMemberRole[], recoveredCommit = false) =>
    Promise.all(
      [...new Map(roles.map((role) => [role.assignment.profileId, role])).values()].map((role) =>
        role.settle(recoveredCommit),
      ),
    );

  const readInitial = async (): Promise<void> => {
    const stored = await store.read();
    if (!stored) {
      return;
    }
    let current = needsAllowlistUpgrade(stored)
      ? await upgradeToAllowlist(stored, nowSeconds())
      : stored;
    current = retainBrowserRequests(upgradeNodeCollections(current), nowSeconds());
    current = retainOpenInviteSubmitters(current, nowSeconds());
    const retained = await retainMemberRecoveryUses(stored, current, profiles, memberRolesEnabled);
    let committed = false;
    try {
      if (retained.record !== stored) {
        try {
          await store.write(retained.record, retained.assertCurrent, retained.roles, () => {
            record = retained.record;
            committed = true;
          });
        } catch (error) {
          if (!committed) {
            throw error;
          }
        }
      }
      record = retained.record;
    } finally {
      await settleRoles(retained.roles);
    }
  };

  const assertReadable = () => {
    if (writeFailure) {
      throw writeFailure;
    }
  };

  const load = async (): Promise<StoredClaw | undefined> => {
    assertReadable();
    loading ??= readInitial().then(
      () => record,
      (error: unknown) => {
        loading = undefined;
        throw error;
      },
    );
    await loading;
    assertReadable();
    return record;
  };

  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => {});
    return next;
  };

  const commit = async (
    candidate: StoredClaw,
    assertCurrent?: () => void,
    requestedRoles?: ReadonlyMap<string, string>,
  ) => {
    const now = nowSeconds();
    const retained = retainBrowserRequests(retainOpenInviteSubmitters(candidate, now), now, record);
    const prepared = await retainMemberRecoveryUses(
      record,
      retained,
      profiles,
      memberRolesEnabled,
      requestedRoles,
    );
    const next = prepared.record;
    const previous = record;
    let committed = false;
    let recoveredCommit = false;
    const install = () => {
      if (committed) {
        return;
      }
      record = next;
      committed = true;
      if (
        previous?.authority !== next.authority ||
        previous?.invite_reports !== next.invite_reports ||
        previous?.member_browser_requests !== next.member_browser_requests ||
        previous?.owner_profile !== next.owner_profile ||
        previous?.discovery.owner_account_id !== next.discovery.owner_account_id
      ) {
        notifyListeners(peopleListeners, undefined);
      }
    };
    const assertCommitCurrent = () => {
      prepared.assertCurrent();
      assertCurrent?.();
    };
    assertCommitCurrent();
    try {
      try {
        await store.write(next, assertCommitCurrent, prepared.roles, install);
      } catch (error) {
        if (committed) {
          return;
        }
        writeFailure = new Error(
          "OpenClaw ID storage outcome is uncertain; restart to reload authority",
          { cause: error },
        );
        record = undefined;
        notifyListeners(peopleListeners, undefined);
        let stored: StoredClaw | undefined;
        try {
          stored = await store.read();
        } catch {
          throw writeFailure;
        }
        if (!stored || !isDeepStrictEqual(clawStoreRows(stored), clawStoreRows(next))) {
          if (
            isDeepStrictEqual(stored && clawStoreRows(stored), previous && clawStoreRows(previous))
          ) {
            record = previous;
            writeFailure = undefined;
          }
          throw error;
        }
        writeFailure = undefined;
        recoveredCommit = true;
      }
      install();
    } finally {
      try {
        await settleRoles(prepared.roles, recoveredCommit);
      } finally {
        if (committed) {
          await deleteEndedInvitePlaceholders(previous, next, profiles);
        }
      }
    }
  };

  const currentPeer = (peerKey: string): OpenClawIdTunnelPrincipal | undefined => {
    if (!isIrohEndpointKey(peerKey)) {
      return undefined;
    }
    const state = record?.authority;
    const now = nowSeconds();
    if (!state || !isAdmitted(state, peerKey, now)) {
      return undefined;
    }
    const owner = ownerForPeer(state, peerKey, now);
    const source = { clawId: state.claw_id, rootPub: state.anchor.root_pub };
    const node = state.nodes[peerKey];
    if (node) {
      return {
        kind: "node",
        peerKey,
        authority: { ...source, listedSeq: node.listed_seq },
      };
    }
    if (owner) {
      return {
        kind: "owner",
        peerKey,
        authority: {
          ...source,
          ownerDevice: owner[0],
          listedSeq: owner[1].peer_listed_seq?.[owner[1].cert.body.peer_keys.indexOf(peerKey)] ?? 0,
        },
      };
    }
    const member = Object.entries(state.members).find(([, entry]) =>
      entry.peer_keys.includes(peerKey),
    );
    return member
      ? {
          kind: "member",
          peerKey,
          accountId: member[0],
          role: member[1].role,
          authority: {
            ...source,
            listedSeq: member[1].listed_seq?.[member[1].peer_keys.indexOf(peerKey)] ?? 0,
          },
        }
      : undefined;
  };

  return {
    load,

    async waitForWrites(): Promise<void> {
      await queue;
      assertReadable();
    },

    initializeMemberProfileRoles(): Promise<void> {
      return serialize(async () => {
        const current = await load();
        if (
          memberRolesEnabled() &&
          current &&
          Object.keys(current.authority?.members ?? {}).some(
            (id) => !current.member_profile_roles?.[id],
          )
        ) {
          await commit(current);
        }
      });
    },

    onPeopleChanged: (listener: () => void): (() => void) =>
      registerListener(peopleListeners, listener),

    recordVerifiedAccount(account: OpenClawIdAccount): Promise<void> {
      return serialize(async () => {
        const current = (await load()) ?? emptyRecord(bytesToHex(randomBytes(16)));
        const owner = current.discovery.owner_account_id;
        if (owner && owner !== account.sub) {
          return;
        }
        await commit({ ...current, owner_profile: storedOwnerProfile(account) });
      });
    },

    captureTunnelOwner(peerKey: string, enabled: () => boolean): TunnelInviteOwner | undefined {
      if (!isIrohEndpointKey(peerKey) || !record?.authority) {
        return undefined;
      }
      const owner = ownerForPeer(record.authority, peerKey, nowSeconds());
      const ownerDevice = owner?.[0];
      if (!owner || !isKeyFingerprint(ownerDevice)) {
        return undefined;
      }
      const listedSeq = ownerDeviceListedSeq(owner[1]);
      const peerSeq = ownerPeerListedSeq(owner[1], peerKey);
      const { binding } = record;
      return {
        peerKey,
        submitter: { ownerDevice, listedSeq },
        isCurrent: () => {
          const live = record?.authority?.owner_devices[ownerDevice];
          return Boolean(
            live &&
            enabled() &&
            record?.binding === binding &&
            isOwnerDeviceActive(live, nowSeconds()) &&
            ownerDeviceListedSeq(live) === listedSeq &&
            ownerPeerListedSeq(live, peerKey) === peerSeq,
          );
        },
      };
    },

    async prepareOwnerPeerCheck(peerKey: string): Promise<() => boolean> {
      if (!isIrohEndpointKey(peerKey)) {
        return () => false;
      }
      await load();
      return () => {
        const state = record?.authority;
        return Boolean(state && ownerForPeer(state, peerKey, nowSeconds()));
      };
    },

    memberProfiles: profiles.read,
    memberBrowserRequest: createBrowserRequestHandler({ serialize, load, commit }),
    inviteProfiles: profiles.inviteProfiles,

    current(): StoredClaw | undefined {
      return record;
    },

    prepareLink(params: {
      kSrv: IrohEndpointKey;
      kGw: Ed25519PublicKey;
      hostname: string;
      guard?: () => void;
    }): Promise<LinkPreparation | AuthorityRefusal> {
      return serialize(async () => {
        const current = await load();
        if (current?.authority) {
          return { ok: false, code: "already_linked", detail: "this claw is already linked" };
        }
        const next = current ?? emptyRecord(bytesToHex(randomBytes(16)));
        const hostname = params.hostname;
        if (next !== current || next.hostname !== hostname) {
          await commit({ ...next, hostname }, params.guard);
        }
        return {
          claw_id: next.claw_id,
          hostname,
          k_srv: params.kSrv,
          k_gw: params.kGw,
          binding_seq: 1,
          root_epoch: ROOT_EPOCH,
        };
      });
    },

    commitLink(
      input: LinkCommit,
      channel: Channel | undefined,
      expected: { kSrv: IrohEndpointKey; kGw: Ed25519PublicKey; guard?: () => void },
    ): Promise<AuthorityAccepted | AuthorityRefusal> {
      return serialize(async () => {
        if (channel !== "local_operator") {
          return { ok: false, code: "not_local_operator", detail: "linking needs direct loopback" };
        }
        const current = await load();
        if (!current?.hostname) {
          return { ok: false, code: "not_prepared", detail: "prepare the link first" };
        }
        if (current.authority) {
          return { ok: false, code: "already_linked", detail: "this claw is already linked" };
        }
        const linked = linkClaw({ claw_id: current.claw_id, root_pub: input.root_pub }, channel);
        if (!linked.ok) {
          return { ok: false, code: linked.code, detail: "linking needs direct loopback" };
        }
        const now = nowSeconds();
        const added = await submitStatement(linked.state, input.owner_device, { channel, now });
        if (!added.ok) {
          return { ok: false, code: added.code, detail: added.detail };
        }
        const binding = await verifyBinding(
          added.state,
          input.binding,
          current,
          { ...expected, bindingSeq: 1 },
          now,
        );
        if (!binding.ok) {
          return binding;
        }
        const discovery = { ...current.discovery, registration_unsent: true };
        await commit(
          { ...current, authority: added.state, binding: binding.statement, discovery },
          expected.guard,
        );
        return {
          ok: true,
          status: "applied",
          events: [...added.events, { type: "publish_snapshot" }],
        };
      });
    },

    submit(input: unknown, channel: Channel): Promise<AuthorityAccepted | AuthorityRefusal> {
      return serialize<AuthorityAccepted | AuthorityRefusal>(async () => {
        const stored = await load();
        if (!stored?.authority) {
          return { ok: false, code: "not_linked", detail: "this claw is not linked" };
        }
        const now = nowSeconds();
        const { record: current, events: expiry } = withSweptInvites(
          { ...stored, authority: stored.authority },
          now,
        );
        const result = await submitStatement(current.authority, input, { channel, now });
        if (!result.ok) {
          if (expiry.length > 0) {
            await commit(current);
          }
          return { ok: false, code: result.code, detail: result.detail };
        }
        const roleChange = assertMemberRoleDefined(input);
        await assertSandboxGrantReady(input);
        const resolved = resolvedInvite(input);
        await commit(
          {
            ...current,
            authority: result.state,
            ...(resolved
              ? {
                  invite_reports: resolveReport(
                    current.invite_reports,
                    resolved.inviteId,
                    resolved.resolution,
                    now,
                  ),
                }
              : {}),
          },
          undefined,
          roleChange && result.status === "applied"
            ? new Map([[roleChange.account_id, roleChange.role]])
            : undefined,
        );
        const reconnect = roleChangeDisconnects(current.authority, result.state);
        return {
          ok: true,
          status: result.status,
          events: [...expiry, ...result.events, ...reconnect],
        };
      }).catch(refuseMemberRole);
    },

    registerInvite(input: InviteRegistration, channel: Channel, caller?: TunnelInviteOwner) {
      type SavedInvite =
        | AuthorityRefusal
        | (AuthorityAccepted & { profileId?: string; target: InvitePublicationTarget });
      const assertCurrent = () => {
        if (caller && !caller.isCurrent()) {
          throw new TunnelOwnerLost();
        }
      };
      return serialize<SavedInvite>(async () => {
        const stored = await load();
        if (!stored?.authority) {
          return { ok: false, code: "not_linked", detail: "this claw is not linked" };
        }
        const now = nowSeconds();
        const { record: current, events } = withSweptInvites(
          { ...stored, authority: stored.authority },
          now,
        );
        const result = await registerInvite(current.authority, input.cap, input.proofKey, {
          channel,
          now,
        });
        assertCurrent();
        if (!result.ok) {
          const target =
            result.code === "invite_used" && caller
              ? savedTunnelInviteTarget(current, input, caller)
              : undefined;
          if (events.length > 0) {
            await commit(current, assertCurrent);
          }
          return target
            ? { ok: true, status: "applied", events, target }
            : { ok: false, code: result.code, detail: result.detail };
        }
        await assertSandboxGrantReady(input.cap);
        const inviteId = Object.keys(result.state.invites).find(
          (id) => !Object.hasOwn(current.authority.invites, id),
        )!;
        const invite = result.state.invites[inviteId]!;
        const existingProfile = await selectInviteProfile(input, current, invite, profiles);
        if (existingProfile && "ok" in existingProfile) {
          return existingProfile;
        }
        const next = { ...current, authority: result.state };
        if (existingProfile || caller) {
          next.invite_reports = {
            ...current.invite_reports,
            [inviteId]: {
              email: null,
              display_name: null,
              location_hint: null,
              ...(existingProfile ? { existingProfile } : {}),
              ...(caller ? { tunnelSubmitter: caller.submitter } : {}),
            },
          };
        }
        await commit(next, assertCurrent);
        return {
          ok: true,
          status: result.status,
          events: [...events, ...result.events],
          target: { clawId: invite.cap.claw_id, inviteId, secretHash: invite.cap.secret_hash },
          ...(existingProfile?.placeholder ? { profileId: existingProfile.id } : {}),
        };
      }).catch((error: unknown): AuthorityRefusal => {
        if (
          error instanceof TunnelOwnerLost ||
          (error instanceof Error && error.cause instanceof TunnelOwnerLost)
        ) {
          return {
            ok: false,
            code: "not_owner_device",
            detail: "only owner devices register invites",
          };
        }
        return refuseMemberRole(error);
      });
    },

    ...createNodeInviteOperations({ serialize, load, commit }),
    ...createTokenBindingOperations({ serialize, load, commit }),

    ...createRebindOperations({ serialize, load, commit }),
    ...createUnlinkOperations({ serialize, load, commit, emptyRecord }),

    redeem(
      input: unknown,
      sender: RedemptionSender,
    ): Promise<AuthorityAccepted | AuthorityRefusal> {
      return serialize(async () => {
        const stored = await load();
        if (!stored?.authority) {
          return { ok: false, code: "not_linked", detail: "this claw is not linked" };
        }
        const now = nowSeconds();
        const { record: current, events } = withSweptInvites(
          { ...stored, authority: stored.authority },
          now,
        );
        const result = await submitRedemption(current.authority, input, sender, now);
        if (!result.ok || result.state === current.authority) {
          if (events.length > 0) {
            await commit(current);
          }
          return result.ok
            ? { ok: true, status: result.status, events }
            : { ok: false, code: result.code, detail: result.detail };
        }
        const inviteId = parseStatement(input, "InviteRedemption");
        const display = (value: string | null | undefined) =>
          value ? truncateUtf16Safe(value.trim(), 256) : null;
        const report: InviteReport = {
          ...(inviteId.ok ? current.invite_reports?.[inviteId.statement.body.invite_id] : {}),
          account_id: sender.account_id,
          email: display(sender.email),
          display_name: display(sender.display_name),
          location_hint: display(sender.location_hint),
        };
        await commit({
          ...current,
          authority: result.state,
          invite_reports: inviteId.ok
            ? { ...current.invite_reports, [inviteId.statement.body.invite_id]: report }
            : current.invite_reports,
        });
        return { ok: true, status: result.status, events: [...events, ...result.events] };
      });
    },

    tokenBinding(deviceId: string, role: string): string | undefined {
      assertReadable();
      return record?.token_bindings?.find(
        (binding) => binding.device_id === deviceId && binding.role === role,
      )?.peer_key;
    },

    tokensBoundTo(peerKeys: readonly string[]): DeviceTokenRef[] {
      return listBoundMemberTokens(record, peerKeys);
    },

    async orphanedTokens(): Promise<DeviceTokenRef[]> {
      return listOrphanedMemberTokens(await load());
    },

    async memberView(peerKey: string) {
      const current = await load();
      const view = await readMemberView(current, currentPeer(peerKey), profiles.read);
      return record === current ? view : undefined;
    },

    async ownerView(peerKey: string) {
      const current = await load();
      const view = await readOwnerView(current, peerKey, profiles.read);
      return record === current ? view : undefined;
    },

    async resolvePeer(peerKey: string): Promise<OpenClawIdTunnelPrincipal | undefined> {
      await load();
      return currentPeer(peerKey);
    },

    currentPeer,

    recordSeen(peerKey: string): Promise<void> {
      return serialize(async () => {
        const current = await load();
        if (!current?.authority || !isIrohEndpointKey(peerKey)) {
          return;
        }
        const next = recordSeen(current.authority, peerKey, nowSeconds());
        if (next) {
          await commit({ ...current, authority: next });
        }
      });
    },

    dropInactive(windows: Partial<InactivityWindows> = {}): Promise<IrohEndpointKey[]> {
      return serialize(async () => {
        const current = await load();
        const dropped = current?.authority
          ? dropInactive(current.authority, nowSeconds(), withDefaults(windows))
          : null;
        if (!current || !dropped) {
          return [];
        }
        await commit({ ...current, authority: dropped.state });
        return dropped.peers;
      });
    },

    isCurrentNodeListing(source: {
      peerKey: string;
      authority: NonNullable<OpenClawIdTunnelPrincipal["authority"]>;
    }): boolean {
      const current = currentPeer(source.peerKey);
      return (
        current?.kind === "node" &&
        current.authority?.clawId === source.authority.clawId &&
        current.authority.rootPub === source.authority.rootPub &&
        current.authority.listedSeq === source.authority.listedSeq
      );
    },

    async admittedPeerKeys(): Promise<{ seq: number; admitted: IrohEndpointKey[] }> {
      const state = (await load())?.authority;
      if (!state) {
        return { seq: 0, admitted: [] };
      }
      return { seq: state.seq, admitted: listAdmitted(state, nowSeconds()) };
    },

    expireInviteSubmitters(): Promise<boolean> {
      return serialize(async () => {
        const current = await load();
        if (!current) {
          return false;
        }
        const retained = retainOpenInviteSubmitters(current, nowSeconds());
        if (retained === current) {
          return false;
        }
        await commit(retained);
        return true;
      });
    },

    nextPeopleExpiry(): number | undefined {
      return nextPeopleExpiry(record, nowSeconds());
    },

    async nextOwnerExpiry(windows: Partial<InactivityWindows> = {}): Promise<number | undefined> {
      const state = (await load())?.authority;
      if (!state) {
        return undefined;
      }
      const due = [
        nextOwnerExpiry(state, nowSeconds()),
        nextInactivityDrop(state, withDefaults(windows)),
      ].filter((at): at is number => at !== null);
      return due.length > 0 ? Math.min(...due) : undefined;
    },

    async expiredOwnerPeers(): Promise<IrohEndpointKey[]> {
      const state = (await load())?.authority;
      if (!state) {
        return [];
      }
      const now = nowSeconds();
      // SAFETY: nodes is keyed by IrohEndpointKey; the admission filter below removes active nodes.
      const expired = new Set(Object.keys(state.nodes) as IrohEndpointKey[]);
      for (const device of Object.values(state.owner_devices)) {
        if (!isOwnerDeviceActive(device, now)) {
          device.cert.body.peer_keys.forEach((key) => expired.add(key));
        }
      }
      return [...expired].filter((key) => !isAdmitted(state, key, now)).toSorted();
    },

    recordDiscovery(update: Partial<StoredClaw["discovery"]>, expected?: StoredClaw | string) {
      return serialize(async () => {
        for (const field of ["owner_account_id", "mailbox_cursor"] as const) {
          if (Object.hasOwn(update, field)) {
            assertStoredClawText(update[field], field);
          }
        }
        const current = await load();
        if (typeof expected === "string" ? current?.claw_id !== expected : false) {
          return;
        }
        if (expected && typeof expected !== "string") {
          assertSameClawIdentity(current, expected);
        }
        if (current) {
          const next = { ...current, discovery: { ...current.discovery, ...update } };
          const discoveredOwnerId = next.discovery.owner_account_id;
          if (
            !next.owner_profile ||
            (discoveredOwnerId && next.owner_profile.sub !== discoveredOwnerId)
          ) {
            delete next.owner_profile;
          }
          await commit(next);
        }
      });
    },
  };
}

export type OpenClawIdAuthority = ReturnType<typeof createOpenClawIdAuthority>;

function withDefaults(windows: Partial<InactivityWindows>): InactivityWindows {
  return { ...DEFAULT_INACTIVITY_WINDOWS, ...windows };
}
