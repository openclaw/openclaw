import { isDeepStrictEqual } from "node:util";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  activeOwnerDevices,
  DEFAULT_INACTIVITY_WINDOWS,
  dropInactive,
  isAdmitted,
  isIrohEndpointKey,
  isOwnerDeviceActive,
  linkClaw,
  nextInactivityDrop,
  nextOwnerExpiry,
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
import type { ScheduledWorkImpact } from "../../cron/service/openclaw-id-impact.js";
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
  remotePaused,
  writeStoredClaw,
  storedOwnerProfile,
  type InviteReport,
  type OpenClawIdAccount,
  type StoredClaw,
} from "./claw-store.js";
import {
  createClientRecoveryOperations,
  type ClientRecoveryTrustSource,
} from "./client-recovery-operations.js";
import type { ClientTrust, ResetScheduler } from "./client-trust.js";
import { registrationForRun } from "./exclusive-registration.js";
import { nextPeopleExpiry } from "./invite-expiry.js";
import {
  deleteEndedInvitePlaceholders,
  selectInviteProfile,
  type InviteRegistration,
  type InviteRegistrationResult,
} from "./invite-profile.js";
import { withSweptInvites, resolveReport, resolvedInvite } from "./invite-sweep.js";
import { recordLiveActivity, expireLivePeers, nextLiveExpiry } from "./live-activity.js";
import { createLiveMembership } from "./live-membership.js";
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
import { ownerAttentionBaseline } from "./owner-attention.js";
import { createRebindOperations } from "./rebind-operations.js";
import { clientResetImpact, resetImpact } from "./remote-access-inventory.js";
import { createTokenBindingOperations, type DeviceTokenRef } from "./token-binding-operations.js";
import { sameAuthority } from "./tunnel-principal.js";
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

export function createOpenClawIdAuthority(
  store: {
    read: () => Promise<StoredClaw | undefined>;
    clear?: (assertCurrent: () => void) => Promise<void>;
    write: (
      record: StoredClaw,
      assertCurrent?: () => void,
      roles?: readonly PreparedMemberRole[],
      onCommitted?: () => void,
    ) => Promise<void>;
    profiles?: OpenClawIdMemberProfiles;
    clientRecovery?: ClientRecoveryTrustSource;
  } = {
    read: readStoredClaw,
    write: writeStoredClaw,
  },
  memberRolesEnabled: () => boolean = () => true,
  onMemberAccessReduced?: (
    profileId: string,
    activeGrantIds?: ReadonlySet<string>,
  ) => Promise<void>,
  resetScheduler?: () => ResetScheduler | undefined,
  readStartup?: () => Promise<StoredClaw | undefined>,
) {
  const held = registrationForRun(store.clientRecovery);
  const profiles = store.profiles ?? createCanonicalMemberProfiles(onMemberAccessReduced);
  let record: StoredClaw | undefined;
  let loading: Promise<StoredClaw | undefined> | undefined;
  let writeFailure: Error | undefined;
  const peopleListeners = new Set<() => void>();
  let beforeTrustChange: ((previous: ClientTrust, next: ClientTrust) => Promise<void>) | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const settleRoles = (roles: readonly PreparedMemberRole[], recoveredCommit = false) =>
    Promise.all(
      [...new Map(roles.map((role) => [role.assignment.profileId, role])).values()].map((role) =>
        role.settle(recoveredCommit),
      ),
    );

  let initialRead = readStartup;
  const readInitial = async (): Promise<void> => {
    const read = initialRead ?? store.read;
    initialRead = undefined;
    const stored = await read();
    if (!stored) {
      return;
    }
    let current = needsAllowlistUpgrade(stored)
      ? await upgradeToAllowlist(stored, nowSeconds())
      : stored;
    current = retainBrowserRequests(upgradeNodeCollections(current), nowSeconds());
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

  const reconcileRejectedWrite = async (
    error: unknown,
    previous: StoredClaw | undefined,
    next: StoredClaw | undefined,
  ) => {
    const failure = new Error(
      "OpenClaw ID storage outcome is uncertain; restart to reload authority",
      {
        cause: error,
      },
    );
    writeFailure = failure;
    const withdraw = () => {
      record = undefined;
      notifyListeners(peopleListeners, undefined);
    };
    if (next) {
      withdraw();
    }
    try {
      const stored = await store.read();
      const rows = stored && clawStoreRows(stored);
      if (isDeepStrictEqual(rows, next && clawStoreRows(next))) {
        writeFailure = undefined;
        return;
      }
      if (isDeepStrictEqual(rows, previous && clawStoreRows(previous))) {
        record = previous;
        writeFailure = undefined;
      }
    } catch {
      throw failure;
    } finally {
      if (writeFailure && record) {
        withdraw();
      }
    }
    throw error;
  };

  let detached = false;
  const operatorsPaused = () => record?.upgrade?.state === "confirmed" || remotePaused(record);
  const commit = async (
    candidate: StoredClaw,
    assertCurrent?: () => void,
    requestedRoles?: ReadonlyMap<string, string>,
    transition = false,
  ) => {
    if (detached || (operatorsPaused() && !transition)) {
      throw new Error("OpenClaw ID protocol switch in progress");
    }
    const retained = retainBrowserRequests(candidate, nowSeconds(), record);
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
        previous?.upgrade !== next.upgrade ||
        previous?.formerPeople !== next.formerPeople ||
        previous?.authority !== next.authority ||
        previous?.client_trust !== next.client_trust ||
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
    const trust = previous?.client_trust;
    if (trust && next.client_trust && trust.digest !== next.client_trust.digest) {
      await beforeTrustChange?.(trust, next.client_trust);
    }
    try {
      try {
        await store.write(next, assertCommitCurrent, prepared.roles, install);
      } catch (error) {
        if (committed) {
          return;
        }
        await reconcileRejectedWrite(error, previous, next);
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

  function currentV2Peer(peerKey: string): OpenClawIdTunnelPrincipal | undefined {
    const trust = record?.client_trust;
    if (!trust || trust.pendingReset) {
      return undefined;
    }
    const { clawId, generation } = trust.binding;
    const lineage = (grantId: string) => ({ v: 2 as const, clawId, generation, grantId });
    const node = trust.nodes?.find((n) => n.peerKey === peerKey);
    if (node) {
      return { kind: "node", peerKey, authority: lineage(node.grantId) };
    }
    const subject = trust.subjects.find((s) => s.devices.some((d) => d.peerKey === peerKey));
    if (!subject) {
      return undefined;
    }
    const { accountId, grantId } = subject.registration;
    return subject.member
      ? {
          kind: "member",
          peerKey,
          accountId,
          role: subject.member.role,
          authority: lineage(grantId),
        }
      : { kind: "owner", peerKey, authority: lineage(grantId) };
  }
  function currentV2Person(recorded: OpenClawIdTunnelPrincipal) {
    const trust = record?.client_trust;
    const saved = recorded.authority;
    if (!trust || trust.pendingReset || !saved || !("v" in saved) || recorded.kind === "node") {
      return undefined;
    }
    const subject = trust.subjects.find((s) => s.registration.grantId === saved.grantId);
    if (
      !subject ||
      (recorded.kind === "member") !== Boolean(subject.member) ||
      (recorded.kind === "member" && subject.registration.accountId !== recorded.accountId)
    ) {
      return undefined;
    }
    const { clawId, generation } = trust.binding;
    return { v: 2 as const, clawId, generation, grantId: saved.grantId };
  }
  const currentPeer = (peerKey: string): OpenClawIdTunnelPrincipal | undefined => {
    if (remotePaused(record) || detached || !isIrohEndpointKey(peerKey)) {
      return undefined;
    }
    const state = record?.authority;
    const now = nowSeconds();
    if (!state || !isAdmitted(state, peerKey, now)) {
      return undefined;
    }
    const owner = Object.entries(state.owner_devices).find(
      ([, device]) =>
        isOwnerDeviceActive(device, now) && device.cert.body.peer_keys.includes(peerKey),
    );
    const source = { clawId: state.claw_id, rootPub: state.anchor.root_pub };
    const node = state.nodes[peerKey];
    if (node) {
      return {
        kind: "node",
        peerKey,
        authority: { ...source, listedSeq: node.listed_seq },
      };
    }
    if (operatorsPaused()) {
      return undefined;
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

    transitionPreparation(
      action: "prepare" | "confirm" | "cancel",
      attemptId: string,
      guard: () => void,
    ) {
      return serialize(async () => {
        const current = await load();
        if (!current?.authority) {
          return false;
        }
        const { upgrade, ...rest } = current;
        if (action === "prepare") {
          const attention = ownerAttentionBaseline(current);
          await commit(
            {
              ...rest,
              upgrade: { state: "preparing", attemptId, ...(attention ? { attention } : {}) },
            },
            guard,
          );
        } else {
          if (!upgrade || "change" in upgrade || upgrade.attemptId !== attemptId) {
            return false;
          }
          if (action === "confirm") {
            if (upgrade.state !== "preparing") {
              return false;
            }
            await commit({ ...rest, upgrade: { ...upgrade, state: "confirmed" } }, guard);
          } else {
            await commit(rest, guard, undefined, true);
          }
        }
        return true;
      });
    },
    transitionUpgrade(expected: StoredClaw, next: StoredClaw, guard: () => void) {
      return serialize(async () => {
        if ((await load()) !== expected) {
          throw new Error("OpenClaw ID link changed during upgrade");
        }
        await commit(next, guard, undefined, true);
        if (next.client_trust && !expected.client_trust) {
          detached = true;
        }
      });
    },
    dismissFormerPeople(guard: () => void) {
      return serialize(async () => {
        const current = await load();
        if (current?.client_trust && current.formerPeople) {
          const { formerPeople: _snapshot, ...next } = current;
          await commit(next, guard);
        }
      });
    },
    retireClientTrust(clawId: string, assertRetired: () => void) {
      return serialize(async () => {
        const current = await load();
        if (!store.clear || !current?.client_trust || current.claw_id !== clawId) {
          return false;
        }
        const guard = () => {
          assertRetired();
          if (record !== current) {
            throw new Error("The OpenClaw ID installation changed");
          }
        };
        guard();
        try {
          await store.clear(guard);
        } catch (error) {
          await reconcileRejectedWrite(error, current, undefined);
        }
        record = undefined;
        notifyListeners(peopleListeners, undefined);
        await deleteEndedInvitePlaceholders(current, undefined, profiles);
        return true;
      });
    },

    liveMembership: createLiveMembership({
      serialize,
      load,
      commit,
      profiles,
      current: () => record,
      source: store.clientRecovery,
      onReduced: onMemberAccessReduced,
    }),
    clientRecovery: createClientRecoveryOperations({
      serialize,
      load,
      commit,
      current: () => record,
      source: store.clientRecovery,
      scheduler: resetScheduler,
    }),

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

    async prepareOwnerPeerCheck(peerKey: string): Promise<() => boolean> {
      if (!isIrohEndpointKey(peerKey)) {
        return () => false;
      }
      await load();
      return () => {
        const state = record?.authority;
        return Boolean(
          !operatorsPaused() &&
          !detached &&
          state &&
          activeOwnerDevices(state, nowSeconds()).some((device) =>
            device.cert.body.peer_keys.includes(peerKey),
          ),
        );
      };
    },

    currentV2Peer,
    currentV2Person,
    setBeforeTrustChange(next: typeof beforeTrustChange) {
      beforeTrustChange = next;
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
        if (current?.authority || current?.client_trust) {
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
        if (current.authority || current.client_trust) {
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

    async registerInvite(
      input: InviteRegistration,
      channel: Channel,
    ): Promise<InviteRegistrationResult> {
      const check = async (authority: AuthorityState, now: number) => {
        const result = await registerInvite(authority, input.cap, input.proofKey, { channel, now });
        if (!result.ok) {
          return result;
        }
        const id = Object.keys(result.state.invites).find(
          (key) => !Object.hasOwn(authority.invites, key),
        )!;
        return { ...result, invite: result.state.invites[id]! };
      };

      let token: string | null = null;
      if (input.issueToken) {
        const stored = await load();
        if (!stored?.authority) {
          return { ok: false, code: "not_linked", detail: "this claw is not linked" };
        }
        const preview = await check(stored.authority, nowSeconds());
        if (!preview.ok) {
          return { ok: false, code: preview.code, detail: preview.detail };
        }
        const { audience, expires_at } = preview.invite.cap;
        if (audience.kind !== "email") {
          return { ok: false, code: "malformed", detail: "An email invitation is required." };
        }
        token = await input.issueToken(audience.value, expires_at);
        if (!token) {
          return {
            ok: false,
            code: "invite_signin_unavailable",
            detail: "OpenClaw ID is unavailable.",
          };
        }
      }

      return serialize<InviteRegistrationResult>(async () => {
        const stored = await load();
        if (!stored?.authority) {
          return { ok: false, code: "not_linked", detail: "this claw is not linked" };
        }
        const now = nowSeconds();
        const { record: current, events } = withSweptInvites(
          { ...stored, authority: stored.authority },
          now,
        );
        const result = await check(current.authority, now);
        if (!result.ok) {
          if (events.length > 0) {
            await commit(current);
          }
          return { ok: false, code: result.code, detail: result.detail };
        }
        await assertSandboxGrantReady(input.cap);
        const { invite } = result;
        const inviteId = invite.cap.invite_id;
        const existingProfile = await selectInviteProfile(input, current, invite, profiles);
        if (existingProfile && "ok" in existingProfile) {
          return existingProfile;
        }
        const next = { ...current, authority: result.state };
        if (existingProfile) {
          next.invite_reports = {
            ...current.invite_reports,
            [inviteId]: { email: null, display_name: null, location_hint: null, existingProfile },
          };
        }
        await commit(next);
        return {
          ok: true,
          status: result.status,
          events: [...events, ...result.events],
          ...(token ? { token } : {}),
          ...(existingProfile?.placeholder ? { profileId: existingProfile.id } : {}),
        };
      }).catch(refuseMemberRole);
    },

    ...createNodeInviteOperations({ serialize, load, commit }),
    ...createTokenBindingOperations({ serialize, load, commit }),

    ...createRebindOperations({ serialize, load, commit }),
    resetImpact(scheduledWorkImpact?: ScheduledWorkImpact) {
      return serialize(async () => {
        if (!loading) {
          return {
            ok: false,
            code: "not_ready",
            detail: "OpenClaw ID has not loaded yet",
          } satisfies AuthorityRefusal;
        }
        await loading;
        assertReadable();
        if (record?.client_trust) {
          return clientResetImpact(record.client_trust, store.clientRecovery, resetScheduler?.());
        }
        return resetImpact(record, nowSeconds(), scheduledWorkImpact);
      });
    },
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
        if (
          current?.client_trust &&
          !current.client_trust.pendingReset &&
          isIrohEndpointKey(peerKey)
        ) {
          const trust = current.client_trust;
          const live = held(trust.binding);
          if (!live) {
            return;
          }
          const updated = recordLiveActivity(trust, peerKey, nowSeconds());
          if (updated) {
            await commit({ ...current, client_trust: updated }, () => {
              if (!live()) {
                throw new Error("OpenClaw ID registration changed");
              }
            });
          }
          return;
        }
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
        if (current?.client_trust && !current.client_trust.pendingReset) {
          const trust = current.client_trust;
          const live = held(trust.binding);
          if (!live) {
            return [];
          }
          const updated = await expireLivePeers(trust, withDefaults(windows), nowSeconds());
          if (updated) {
            await commit({ ...current, client_trust: updated }, () => {
              if (!live()) {
                throw new Error("OpenClaw ID registration changed");
              }
            });
          }
          return [];
        }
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
      authority: NonNullable<Extract<OpenClawIdTunnelPrincipal, { kind: "node" }>["authority"]>;
    }): boolean {
      const current = record?.client_trust
        ? currentV2Peer(source.peerKey)
        : currentPeer(source.peerKey);
      return (
        current?.kind === "node" &&
        current.authority !== undefined &&
        sameAuthority(current.authority, source.authority)
      );
    },

    async admittedPeerKeys(): Promise<{ seq: number; admitted: IrohEndpointKey[] }> {
      const state = (await load())?.authority;
      if (!state) {
        return { seq: 0, admitted: [] };
      }
      return { seq: state.seq, admitted: listAdmitted(state, nowSeconds()) };
    },

    nextPeopleExpiry(): number | undefined {
      return nextPeopleExpiry(record, nowSeconds());
    },

    async nextOwnerExpiry(windows: Partial<InactivityWindows> = {}): Promise<number | undefined> {
      const current = await load();
      const trust = current?.client_trust;
      if (trust) {
        return !trust.pendingReset && held(trust.binding)
          ? nextLiveExpiry(trust, withDefaults(windows))
          : undefined;
      }
      const state = current?.authority;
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
