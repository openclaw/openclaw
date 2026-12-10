import { isDeepStrictEqual } from "node:util";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
// The Gateway's OpenClaw ID membership authority (spec sections 4 and 7). It
// owns the claw record: it loads it once, applies writes with the protocol's
// reference rules, writes through to SQLite and reports the side effects the
// Gateway must perform. Discovery is never consulted for any decision here.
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
  base64urlToBytes,
  hybridIdentityDigest,
  hybridIdentityPlanDigest,
  hybridIdentitySigners,
  canonicalize,
  rawPublicKey,
  utf8,
  isEd25519PublicKey,
  isRandomId,
  type HybridIdentityMembershipBody,
  submitRedemption,
  submitStatement,
  type Channel,
  type Ed25519PublicKey,
  type InactivityWindows,
  type IrohEndpointKey,
  parseStatement,
  registerInvite,
  ROOT_EPOCH,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { isHybridIdentityEvaluationEnabled, verifyMlDsa87 } from "../../infra/ml-dsa-87.js";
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
  captureClawStoreIdentity,
  emptyRecord,
  readStoredClaw,
  writeStoredClaw,
  storedOwnerProfile,
  type InviteReport,
  type OpenClawIdAccount,
  type StoredClaw,
} from "./claw-store.js";
import { nextPeopleExpiry } from "./invite-expiry.js";
import {
  deleteEndedInvitePlaceholders,
  selectInviteProfile,
  type InviteRegistration,
  type InviteRegistrationResult,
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

/** What the local link ceremony signs for: the claw's identity and keys. */
export type LinkPreparation = {
  claw_id: string;
  hostname: string;
  k_srv: IrohEndpointKey;
  k_gw: Ed25519PublicKey;
  binding_seq: 1;
  root_epoch: typeof ROOT_EPOCH;
};

/** The owner-signed result of the local link ceremony. */
export type LinkCommit = {
  root_pub: Ed25519PublicKey;
  /** MembershipChange { op: add_owner_device, cert: OwnerDeviceCert(D1) }, seq 1, signed by R. */
  owner_device: unknown;
  /** ServerBinding(seq 1), signed by R. */
  binding: unknown;
};

/** An already admitted current-owner connection; checked again at the durable write. */
export type IdentityUpgradeAdmission = { connectionId: string; assertCurrent: () => void };
export type IdentityUpgradePreparation = {
  devicePub: Ed25519PublicKey;
  mlDsaPublicKey: string;
  operationId: string;
};

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Who sent a mailbox redemption, as asserted by OpenClaw ID. */
export type RedemptionSender = {
  account_id: string;
  email: string | null;
  display_name?: string | null;
  location_hint?: string | null;
};

/** A tunnel-issued device token and the device key it is bound to. */

/** Creates the authority owner over the persisted claw record. */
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
    captureIdentity?: typeof captureClawStoreIdentity;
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
  const reopenedBindings = new Map<string, string>();
  const captureIdentity = store.captureIdentity ?? captureClawStoreIdentity;
  const admissionDigest = (admission: IdentityUpgradeAdmission) =>
    hybridIdentityDigest(utf8(`openclaw/identity-upgrade-admission/v1\0${admission.connectionId}`));
  const peopleListeners = new Set<() => void>();
  // Writes run one at a time so each sees the state the previous one committed.
  let queue: Promise<unknown> = Promise.resolve();
  const settleRoles = (roles: readonly PreparedMemberRole[], recoveredCommit = false) =>
    Promise.all(
      [...new Map(roles.map((role) => [role.assignment.profileId, role])).values()].map((role) =>
        role.settle(recoveredCommit),
      ),
    );

  // Complete local storage upgrades before publishing the loaded record or token bindings.
  const readInitial = async (): Promise<void> => {
    const stored = await store.read();
    if (!stored) {
      return;
    }
    for (const [device, binding] of Object.entries(stored.authority?.identity_key_sets ?? {})) {
      if (binding) {
        reopenedBindings.set(device, binding.digest);
      }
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

  // Check the live failure cell after awaits instead of retaining a narrowed pre-await value.
  const assertReadable = () => {
    if (writeFailure) {
      throw writeFailure;
    }
  };

  // Loads the record once. Every caller shares the first read, so a second, later
  // read can never replace a change committed after the first one.
  const load = async (): Promise<StoredClaw | undefined> => {
    assertReadable();
    loading ??= readInitial().then(
      () => record,
      (error: unknown) => {
        // A failed read is retried by the next caller.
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
      // Publish only committed People/display facts, before any network side effects.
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
          // The compound writer's native receipt already proved this exact postimage.
          return;
        }
        // A rejected acknowledgement can follow a durable commit. Withdraw cached authority
        // before reconciliation; no synchronous admission or later write may use a stale row.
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
        // One coherent read confirmed this exact postimage. Continue its effects once, no replay.
        writeFailure = undefined;
        recoveredCommit = true;
      }
      install();
    } finally {
      // Admission observes the committed membership before invalidation or Stop can yield.
      try {
        await settleRoles(prepared.roles, recoveredCommit);
      } finally {
        if (committed) {
          await deleteEndedInvitePlaceholders(previous, next, profiles);
        }
      }
    }
  };

  // Who the tunnel device `peerKey` is in the record already loaded, synchronously.
  const currentPeer = (peerKey: string): OpenClawIdTunnelPrincipal | undefined => {
    if (!isIrohEndpointKey(peerKey)) {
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
    /** Loads the record (once); call before reading state synchronously. */
    load,

    /** Current-authority projection; a retained floor alone never grants membership. */
    identityKeySet(devicePub: string) {
      assertReadable();
      return isEd25519PublicKey(devicePub) && record?.authority
        ? {
            clawId: record.claw_id,
            binding: record.authority.identity_key_sets?.[devicePub],
            active: Object.values(record.authority.owner_devices).some(
              (entry) =>
                entry.cert.body.device_pub === devicePub &&
                isOwnerDeviceActive(entry, nowSeconds()),
            ),
          }
        : undefined;
    },

    /** The existing owner prepares canonical bytes for an explicit dual-signed write. */
    prepareIdentityUpgrade(input: IdentityUpgradePreparation, admission: IdentityUpgradeAdmission) {
      return serialize(async () => {
        if (!isHybridIdentityEvaluationEnabled()) {
          throw new Error("hybrid identity evaluation is not enabled");
        }
        admission.assertCurrent();
        const current = await load();
        if (
          !current?.authority ||
          !isEd25519PublicKey(input.devicePub) ||
          !isRandomId(input.operationId) ||
          input.mlDsaPublicKey.length !== 3456
        ) {
          throw new Error("invalid identity upgrade preparation");
        }
        const state = current.authority;
        if (
          !Object.values(state.owner_devices).some(
            (entry) =>
              entry.cert.body.device_pub === input.devicePub &&
              isOwnerDeviceActive(entry, nowSeconds()),
          )
        ) {
          throw new Error("identity is not a current owner device");
        }
        const physical = await captureIdentity();
        const signers = await hybridIdentitySigners(
          rawPublicKey(input.devicePub),
          base64urlToBytes(input.mlDsaPublicKey),
        );
        const prepared = {
          claw_id: state.claw_id,
          root_pub: state.anchor.root_pub,
          seq: state.seq + 1,
          device_pub: input.devicePub,
          operation_id: input.operationId,
          signers,
          store_id: physical.id,
          admission_digest: await admissionDigest(admission),
        };
        const planDigest = await hybridIdentityPlanDigest(prepared);
        admission.assertCurrent();
        physical.assertCurrent();
        const body: HybridIdentityMembershipBody = {
          claw_id: state.claw_id,
          seq: prepared.seq,
          issued_at: nowSeconds(),
          target: {
            op: "bind_identity_key_set",
            operation_id: input.operationId,
            root_pub: state.anchor.root_pub,
            device_pub: input.devicePub,
            plan_digest: planDigest,
            store_id: physical.id,
            admission_digest: prepared.admission_digest,
          },
        };
        return { profile: "ed25519-ml-dsa-87" as const, signers, body };
      });
    },

    async identityUpgradeStatus(devicePub: Ed25519PublicKey, admission: IdentityUpgradeAdmission) {
      await load();
      admission.assertCurrent();
      const physical = await captureIdentity();
      const current = record?.authority;
      physical.assertCurrent();
      admission.assertCurrent();
      return {
        clawId: current?.claw_id ?? null,
        rootPub: current?.anchor.root_pub ?? null,
        seq: current?.seq ?? null,
        storeId: physical.id,
        admissionDigest: await admissionDigest(admission),
        binding: current?.identity_key_sets?.[devicePub] ?? null,
      };
    },

    /** Completes deferred role imports in the same queue as membership writes. */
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

    /** Observes committed membership and account display changes from every writer. */
    onPeopleChanged: (listener: () => void): (() => void) =>
      registerListener(peopleListeners, listener),

    /** Persists only a server-verified sign-in; another subject cannot replace a linked owner. */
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

    /** Prepares key hashing once, then checks the current authority synchronously at disclosure. */
    async prepareOwnerPeerCheck(peerKey: string): Promise<() => boolean> {
      if (!isIrohEndpointKey(peerKey)) {
        return () => false;
      }
      await load();
      return () => {
        const state = record?.authority;
        return Boolean(
          state &&
          activeOwnerDevices(state, nowSeconds()).some((device) =>
            device.cert.body.peer_keys.includes(peerKey),
          ),
        );
      };
    },

    /** Reads member display from the canonical profile owner, never as access authority. */
    memberProfiles: profiles.read,
    memberBrowserRequest: createBrowserRequestHandler({ serialize, load, commit }),
    /** Eligible local profiles for owner-selected invitations; never membership authority. */
    inviteProfiles: profiles.inviteProfiles,

    /** The current record, if loaded. */
    current(): StoredClaw | undefined {
      return record;
    },

    /**
     * Ensures a claw id exists, records the hostname Discovery assigned for the owner's chosen
     * name and returns the values the link ceremony signs.
     */
    prepareLink(params: {
      kSrv: IrohEndpointKey;
      kGw: Ed25519PublicKey;
      hostname: string;
      /** Throws once the caller's ceremony authority is gone; checked at the write. */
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

    /**
     * Pins R for good, admits owner device D1 and stores the ServerBinding.
     * Only on the `local_operator` ceremony channel: relayed traffic never runs a root
     * ceremony. `expected.guard` throws once the caller's live ceremony authority is gone;
     * it is checked at the write, which then rejects.
     */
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
        // The caller's live ceremony authority is checked at the durable write itself.
        // No registration has been sent for this claw yet (unlink-operations.ts).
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

    /** Applies an owner-signed statement that arrived on `channel`. */
    submit(
      input: unknown,
      channel: Channel,
      admission?: IdentityUpgradeAdmission,
    ): Promise<AuthorityAccepted | AuthorityRefusal> {
      return serialize<AuthorityAccepted | AuthorityRefusal>(async () => {
        const stored = await load();
        if (!stored?.authority) {
          return { ok: false, code: "not_linked", detail: "this claw is not linked" };
        }
        const now = nowSeconds();
        // Expired redemptions are consumed first, so a late approval cannot admit anyone.
        const { record: current, events: expiry } = withSweptInvites(
          { ...stored, authority: stored.authority },
          now,
        );
        const physical = admission ? await captureIdentity() : undefined;
        if (
          typeof input === "string" &&
          (!admission || !physical || !isHybridIdentityEvaluationEnabled())
        ) {
          return {
            ok: false,
            code: "not_direct",
            detail: "hybrid identity needs an enabled current-owner admission",
          };
        }
        admission?.assertCurrent();
        const result = await submitStatement(current.authority, input, {
          channel,
          now,
          ...(admission && physical && isHybridIdentityEvaluationEnabled()
            ? {
                hybridIdentity: {
                  verify: verifyMlDsa87,
                  storeId: physical.id,
                  admissionDigest: await admissionDigest(admission),
                },
              }
            : {}),
        });
        if (!result.ok) {
          if (expiry.length > 0) {
            await commit(current);
          }
          return { ok: false, code: result.code, detail: result.detail };
        }
        const roleChange = assertMemberRoleDefined(input);
        await assertSandboxGrantReady(input);
        const resolved = resolvedInvite(input);
        let nextAuthority = result.state;
        // Genuine current-root use after reopening the durable binding, through this same
        // authority and a live owner connection. No client-provided receipt is accepted.
        const parsedRecovery =
          typeof input === "string" ? undefined : parseStatement(input, "MembershipChange");
        if (
          physical &&
          admission &&
          channel !== "mailbox" &&
          parsedRecovery?.ok &&
          parsedRecovery.statement.type === "MembershipChange" &&
          parsedRecovery.statement.signer === current.authority.anchor.root_pub
        ) {
          const statement = parsedRecovery.statement;
          if (statement.body.target.op === "add_owner_device") {
            const device = statement.body.target.cert.body.device_pub;
            const binding = nextAuthority.identity_key_sets?.[device];
            if (
              binding &&
              reopenedBindings.get(device) === binding.digest &&
              binding.store_id === physical.id
            ) {
              const sourceDigest = await hybridIdentityDigest(utf8(canonicalize(statement)));
              nextAuthority = {
                ...nextAuthority,
                identity_key_sets: {
                  ...nextAuthority.identity_key_sets,
                  [device]: {
                    ...binding,
                    recovery: {
                      binding_seq: binding.bound_seq,
                      membership_seq: nextAuthority.seq,
                      observed_at: now,
                      plan_digest: binding.plan_digest,
                      source_digest: sourceDigest,
                      store_id: physical.id,
                    },
                  },
                },
              };
            }
          }
        }
        await commit(
          {
            ...current,
            authority: nextAuthority,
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
          admission && physical
            ? () => {
                admission.assertCurrent();
                physical.assertCurrent();
              }
            : undefined,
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

    /**
     * Registers an owner-signed InviteCap and its proof key, sent directly by an
     * owner device (tunnel or loopback, never the mailbox).
     */
    registerInvite(input: InviteRegistration, channel: Channel): Promise<InviteRegistrationResult> {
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
        const result = await registerInvite(current.authority, input.cap, input.proofKey, {
          channel,
          now,
        });
        if (!result.ok) {
          if (events.length > 0) {
            await commit(current);
          }
          return { ok: false, code: result.code, detail: result.detail };
        }
        await assertSandboxGrantReady(input.cap);
        const inviteId = Object.keys(result.state.invites).find(
          (id) => !Object.hasOwn(current.authority.invites, id),
        )!;
        const existingProfile = await selectInviteProfile(
          input,
          current,
          result.state.invites[inviteId]!,
          profiles,
        );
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
          ...(existingProfile?.placeholder ? { profileId: existingProfile.id } : {}),
        };
      }).catch(refuseMemberRole);
    },

    ...createNodeInviteOperations({ serialize, load, commit }),
    ...createTokenBindingOperations({ serialize, load, commit }),

    ...createRebindOperations({ serialize, load, commit }),
    ...createUnlinkOperations({ serialize, load, commit, emptyRecord }),

    /** Records an invite redemption from the mailbox as pending (it admits nothing). */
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

    /** The device key a tunnel-issued token belongs to (from memory; load first). */
    tokenBinding(deviceId: string, role: string): string | undefined {
      assertReadable();
      return record?.token_bindings?.find(
        (binding) => binding.device_id === deviceId && binding.role === role,
      )?.peer_key;
    },

    /** The tunnel-issued tokens bound to these device keys (from memory; load first). */
    tokensBoundTo(peerKeys: readonly string[]): DeviceTokenRef[] {
      return listBoundMemberTokens(record, peerKeys);
    },

    /**
     * Tokens still bound to a device key that is no longer in the membership:
     * removals whose revocation did not finish. The binding keeps refusing them
     * meanwhile.
     */
    async orphanedTokens(): Promise<DeviceTokenRef[]> {
      return listOrphanedMemberTokens(await load());
    },

    /** Only this member account's devices, without owner, invite or other-account details. */
    async memberView(peerKey: string) {
      const current = await load();
      const view = await readMemberView(current, currentPeer(peerKey), profiles.read);
      return record === current ? view : undefined;
    },

    /**
     * What an owner device reaching the claw over the tunnel may read: the seq to
     * sign the next change at, the binding, every active owner device with who
     * approved it, members and invites. Undefined unless `peerKey` belongs to an
     * active owner device.
     */
    async ownerView(peerKey: string) {
      const current = await load();
      const view = await readOwnerView(current, peerKey, profiles.read);
      return record === current ? view : undefined;
    },

    /**
     * Who the tunnel device `peerKey` is right now: an active owner device, a
     * member with their role, a node-only key, or undefined when not admitted.
     * An owner device that is also listed as a member is the owner.
     */
    async resolvePeer(peerKey: string): Promise<OpenClawIdTunnelPrincipal | undefined> {
      await load();
      return currentPeer(peerKey);
    },

    /** resolvePeer against the record already loaded, synchronously; undefined before a load. */
    currentPeer,

    /**
     * Records that the tunnel admitted `peerKey` now (its inactivity clock restarts).
     * Writes only when `last_seen` moved past the protocol's resolution.
     */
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

    /**
     * Drops owner devices and member browsers unused for longer than the inactivity
     * windows (protocol defaults where unset). Devices a dropped owner device approved
     * stay. Returns the dropped peer keys.
     */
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

    /** Durable pairing provenance compares the original listing, independently of Labs. */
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

    /** Peer keys the tunnel child may admit now (nodes, members and active owner devices). */
    async admittedPeerKeys(): Promise<{ seq: number; admitted: IrohEndpointKey[] }> {
      const state = (await load())?.authority;
      if (!state) {
        return { seq: 0, admitted: [] };
      }
      return { seq: state.seq, admitted: listAdmitted(state, nowSeconds()) };
    },

    /** Next time-derived People change in the loaded record, even with the tunnel offline. */
    nextPeopleExpiry(): number | undefined {
      return nextPeopleExpiry(record, nowSeconds());
    },

    /**
     * When (unix seconds) the next owner device certificate expires or the next key
     * becomes due for the inactivity drop; undefined when neither is pending.
     */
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

    /** Peer keys of inactive owner devices and their bound nodes, for expiry teardown. */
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

    /**
     * Records mirror progress; recovery may require the same committed binding through settlement.
     * With a claw id as `expected`, progress for another claw (one unlinked meanwhile) is dropped.
     */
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
          const owner = next.discovery.owner_account_id;
          // Omit an absent or unrelated profile; explicit undefined is not valid store JSON.
          // A link code for another account must never adopt this sign-in's profile.
          if (!next.owner_profile || (owner && next.owner_profile.sub !== owner)) {
            delete next.owner_profile;
          }
          await commit(next);
        }
      });
    },
  };
}

export type OpenClawIdAuthority = ReturnType<typeof createOpenClawIdAuthority>;

// Inactivity windows with the protocol defaults filled in.
function withDefaults(windows: Partial<InactivityWindows>): InactivityWindows {
  return { ...DEFAULT_INACTIVITY_WINDOWS, ...windows };
}
