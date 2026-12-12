// Canonical-profile integration, through real invitation approval, sweep and database reopen.
import { expect, vi } from "vitest";
import type { UsersListResult } from "../../../packages/gateway-protocol/src/schema/users.js";
import {
  bytesToBase64url,
  generateEd25519Signer,
  formatIrohEndpointKey,
  randomBytes,
  signStatement,
  type MembershipTarget,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import {
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { withEngineStoreAdmission } from "../../infra/database-engine/admission-scope.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { createCorePluginStateKeyedStore } from "../../plugin-state/plugin-state-store.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
} from "../../state/openclaw-state-db-cache.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import * as stateWriter from "../../state/openclaw-state-worker-store.js";
import {
  changeCanonicalUserChannelIdentity,
  prepareUserProfileRoleAuthority,
} from "../../state/user-channel-identity-operations.js";
import {
  readOpenClawIdLinkedProfile,
  readOpenClawIdLinksOfProfile,
  linkCanonicalOpenClawIdUserProfile,
} from "../../state/user-profile-openclaw-id.js";
import {
  ensureCanonicalGatewayOwnerProfile,
  ensureCanonicalUserProfileForEmail,
  linkCanonicalUserProfileEmail,
  mergeCanonicalUserProfiles,
  setCanonicalUserProfileDisplayName,
  setCanonicalUserProfileRole,
  ensureCanonicalUserProfileForOpenClawIdIdentity,
  type UserProfileRoleChange,
} from "../../state/user-profile-writes.js";
import { onOperatorRolePolicyChanged } from "../operator-role-policy.js";
import { openclawIdHandlers } from "../server-methods/openclaw-id.js";
import type { GatewayRequestHandlerOptions } from "../server-methods/types.js";
import { usersHandlers } from "../server-methods/users.js";
import { createOpenClawIdAuthority } from "./authority.js";
import { clawStoreRows, readStoredClaw, writeStoredClaw } from "./claw-store.js";
import { fullClaw } from "./claw-store.test-support.js";
import { createDiscoveryClient } from "./discovery-client.js";
import { MEMBER_ROLE_PRESETS } from "./member-role-presets.test-support.js";
import {
  acknowledgedInviteIssuer,
  linkedClaw,
  ownerInvite,
  redemptionMail,
  serviceFor,
} from "./openclaw-id.test-support.js";
import { publishClaw } from "./publisher.js";

const it = stateTest("openclaw-id-member-profile-persistence");

it("retains approved member display in canonical profiles after invite sweep and restart", async ({
  state,
}) => {
  state.applyEnv();
  const store = { read: readStoredClaw, write: writeStoredClaw };
  const claw = await linkedClaw(store);
  const { service } = serviceFor(claw.authority);
  const invite = await ownerInvite(claw, { email: "bob@example.test", expiresIn: 60 });
  expect(
    await claw.authority.registerInvite({ cap: invite.cap, proofKey: invite.proofKey }, "tunnel"),
  ).toMatchObject({ ok: true });
  const mail = await redemptionMail({
    clawId: claw.clawId,
    inviteId: invite.inviteId,
    proofKey: invite.proofKey,
    accountId: "acct-bob",
    email: "bob@example.test",
  });
  expect(
    await claw.authority.redeem(
      mail.message.payload.kind === "invite_redemption" ? mail.message.payload.redemption : null,
      mail.message.from,
    ),
  ).toMatchObject({ ok: true });
  const approvedAt = Math.floor(Date.now() / 1000);
  expect(
    await claw.authority.submit(
      await claw.sign({
        op: "add",
        account_id: "acct-bob",
        role: "operator",
        peer_keys: [mail.peerKey],
        invite_id: invite.inviteId,
      }),
      "tunnel",
    ),
  ).toMatchObject({ ok: true });
  try {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 361_000);
    const next = await ownerInvite(claw, { email: "carol@example.test" });
    expect(
      await claw.authority.registerInvite({ cap: next.cap, proofKey: next.proofKey }, "tunnel"),
    ).toMatchObject({ ok: true });
    expect(claw.authority.current()?.invite_reports?.[invite.inviteId]).toBeUndefined();
    expect((await service.linkStatus()).members).toMatchObject([
      { accountId: "acct-bob", email: "bob@example.test", displayName: "Bob", approvedAt },
    ]);
  } finally {
    vi.useRealTimers();
  }
  await closeOpenClawStateDatabaseAsync();
  const restored = createOpenClawIdAuthority(store);
  await restored.load();
  expect(await restored.memberProfiles(["acct-bob"])).toMatchObject({
    "acct-bob": { email: "bob@example.test", displayName: "Bob" },
  });
  expect(restored.current()?.member_approved_at?.["acct-bob"]).toBe(approvedAt);
});

it("migrates prior approved reports into OCID profiles before dropping their source", async ({
  state,
}) => {
  state.applyEnv();
  const record = fullClaw();
  const member = Object.values(record.authority!.members)[0]!;
  record.authority!.members = { "acct-existing": member };
  record.authority!.invites = {};
  record.invite_reports = {
    old: {
      account_id: "acct-existing",
      email: "existing@example.test",
      display_name: "Existing Member",
      location_hint: null,
      resolution: "approved",
      resolved_at: 1234,
    },
  };
  record.token_bindings = [];
  delete record.member_approved_at;
  delete record.member_browser_requests;
  const legacy = createCorePluginStateKeyedStore<unknown>({
    ownerId: "core:openclaw-id",
    namespace: "claw",
    retention: "retained",
  });
  await legacy.register("current", record);
  const authority = createOpenClawIdAuthority();
  await authority.load();
  expect(await authority.memberProfiles(["acct-existing"])).toMatchObject({
    "acct-existing": { email: "existing@example.test", displayName: "Existing Member" },
  });
  expect(authority.current()?.member_approved_at).toEqual({ "acct-existing": 1234 });
  expect(authority.current()?.invite_reports).toEqual({});
  await closeOpenClawStateDatabaseAsync();
  expect((await readStoredClaw())?.member_approved_at).toEqual({ "acct-existing": 1234 });
});

it("keeps canonical email and assigns a new approval time on direct member re-add", async ({
  state,
}) => {
  state.applyEnv();
  const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
  const invite = await ownerInvite(claw, { email: "bob@example.test" });
  await claw.authority.registerInvite({ cap: invite.cap, proofKey: invite.proofKey }, "tunnel");
  const mail = await redemptionMail({
    clawId: claw.clawId,
    inviteId: invite.inviteId,
    proofKey: invite.proofKey,
    accountId: "acct-bob",
    email: "bob@example.test",
  });
  await claw.authority.redeem(
    mail.message.payload.kind === "invite_redemption" ? mail.message.payload.redemption : null,
    mail.message.from,
  );
  expect(
    await claw.authority.submit(
      await claw.sign({
        op: "add",
        account_id: "acct-bob",
        role: "operator",
        peer_keys: [mail.peerKey],
        invite_id: invite.inviteId,
      }),
      "tunnel",
    ),
  ).toMatchObject({ ok: true });
  const { service } = serviceFor(claw.authority);
  expect(
    await claw.authority.submit(
      await claw.sign({ op: "remove", account_id: "acct-bob" }),
      "tunnel",
    ),
  ).toMatchObject({ ok: true });
  await service.stop();
  try {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    expect(
      await claw.authority.submit(
        await claw.sign({
          op: "add",
          account_id: "acct-bob",
          role: "operator",
          peer_keys: [mail.peerKey],
          invite_id: null,
        }),
        "tunnel",
      ),
    ).toMatchObject({ ok: true });
    expect(claw.authority.current()?.member_approved_at?.["acct-bob"]).toBe(
      Math.floor(Date.now() / 1000),
    );
    expect(await claw.authority.memberProfiles(["acct-bob"])).toMatchObject({
      "acct-bob": { email: "bob@example.test", displayName: "Bob" },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("registers only eligible local profiles through RPC, retains selection across restart, and binds only on signed approval", async ({
  state,
}) => {
  state.applyEnv();
  const person = await ensureCanonicalUserProfileForEmail("existing@example.test");
  await setCanonicalUserProfileDisplayName(person.id, "Existing Person");
  const owner = await ensureCanonicalGatewayOwnerProfile("Owner");
  const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
  const { service } = serviceFor(claw.authority, acknowledgedInviteIssuer());
  const invite = await ownerInvite(claw, { email: "bob@example.test", expiresIn: 60 });
  const register = async (existingProfileId: unknown) => {
    const respond = vi.fn();
    await openclawIdHandlers["openclawId.authority"]!({
      params: {
        action: "register_invite",
        cap: invite.cap,
        proofKey: bytesToBase64url(invite.proofKey),
        existingProfileId,
      },
      client: { internal: { isLocalClient: true } },
      context: {
        openclawIdService: service,
        getRuntimeConfig: () => ({ gateway: { openclawId: { enabled: true } } }),
      },
      respond,
    } as unknown as GatewayRequestHandlerOptions);
    return respond.mock.calls[0];
  };
  try {
    expect((await service.linkStatus()).existingProfiles).toEqual([
      { id: person.id, displayName: "Existing Person" },
    ]);
    expect((await register(42))?.[0]).toBe(false);
    for (const id of [owner.id, "missing-profile"]) {
      expect((await register(id))?.[2]).toMatchObject({ details: { code: "profile_unavailable" } });
    }
    expect(claw.authority.current()?.authority?.invites).toEqual({});
    expect((await register(person.id))?.[0]).toBe(true);
    expect((await register(owner.id))?.[2]).toMatchObject({ details: { code: "invite_used" } });
  } finally {
    await service.stop();
  }
  await closeOpenClawStateDatabaseAsync();
  const restored = createOpenClawIdAuthority();
  await restored.load();
  const { service: restarted } = serviceFor(restored);
  const mail = await redemptionMail({
    clawId: claw.clawId,
    inviteId: invite.inviteId,
    proofKey: invite.proofKey,
    accountId: "acct-bob",
    email: "bob@example.test",
  });
  try {
    expect((await restarted.linkStatus()).invites?.[0]?.existingProfile).toEqual({
      id: person.id,
      displayName: "Existing Person",
    });
    expect(await restored.redeem(mail.message.payload.redemption, mail.message.from)).toMatchObject(
      { ok: true },
    );
    expect(await readOpenClawIdLinkedProfile("acct-bob")).toBeNull();
    expect(await restored.resolvePeer(mail.peerKey)).toBeUndefined();
    const approval = await claw.sign({
      op: "add",
      account_id: "acct-bob",
      role: "operator",
      peer_keys: [mail.peerKey],
      invite_id: invite.inviteId,
    });
    expect(
      await restored.submit({ ...approval, sig: bytesToBase64url(new Uint8Array(64)) }, "tunnel"),
    ).toMatchObject({
      ok: false,
      code: "bad_signature",
    });
    expect(await readOpenClawIdLinkedProfile("acct-bob")).toBeNull();
    expect(await restored.submit(approval, "tunnel")).toMatchObject({ ok: true });
    expect(await readOpenClawIdLinkedProfile("acct-bob")).toMatchObject({ profileId: person.id });
    expect((await prepareUserProfileRoleAuthority(person.id))?.role).toBe("operator");
    await setCanonicalUserProfileRole(person.id, "viewer");
    expect(await restored.resolvePeer(mail.peerKey)).toMatchObject({
      kind: "member",
      accountId: "acct-bob",
    });
    expect((await restarted.linkStatus()).members).toMatchObject([
      { displayName: "Existing Person", email: "bob@example.test", role: "viewer" },
    ]);
    expect(JSON.stringify(restored.current()?.authority)).not.toContain(person.id);
    expect(JSON.stringify(invite.cap)).not.toContain(person.id);
    const requests: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      requests.push(await new Response(init?.body).text());
      return Response.json({ owner_account_id: "owner" });
    });
    const signer = await generateEd25519Signer();
    expect(
      await publishClaw({
        record: restored.current()!,
        relayUrl: "https://relay.example.test",
        client: createDiscoveryClient({
          baseUrl: "https://discovery.example.test",
          signer,
          fetchImpl: fetcher,
        }),
        signer,
        enrollmentCode: "synthetic-code",
      }),
    ).toMatchObject({ state: "published" });
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.join("\n")).not.toContain(person.id);
    expect(requests.join("\n")).not.toContain("Existing Person");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 361_000);
    const next = await ownerInvite(claw, { email: "next@example.test" });
    expect(
      await restored.registerInvite({ cap: next.cap, proofKey: next.proofKey }, "tunnel"),
    ).toMatchObject({ ok: true });
    expect(restored.current()?.invite_reports?.[invite.inviteId]).toBeUndefined();
  } finally {
    vi.useRealTimers();
    await restarted.stop();
  }
  await closeOpenClawStateDatabaseAsync();
  expect(await readOpenClawIdLinkedProfile("acct-bob")).toMatchObject({ profileId: person.id });
});

for (const change of ["merged", "deleted", "taken", "account-linked", "same-account"] as const) {
  it(`approves safely when the selected profile is ${change} before approval`, async ({
    state,
  }) => {
    state.applyEnv();
    const person = await ensureCanonicalUserProfileForEmail("existing@example.test");
    const other = await ensureCanonicalUserProfileForEmail("other@example.test");
    const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
    const invite = await ownerInvite(claw, { email: "bob@example.test" });
    expect(
      await claw.authority.registerInvite(
        { cap: invite.cap, proofKey: invite.proofKey, existingProfileId: person.id },
        "tunnel",
      ),
    ).toMatchObject({ ok: true });
    const mail = await redemptionMail({
      clawId: claw.clawId,
      inviteId: invite.inviteId,
      proofKey: invite.proofKey,
      accountId: "acct-bob",
      email: "bob@example.test",
    });
    expect(
      await claw.authority.redeem(mail.message.payload.redemption, mail.message.from),
    ).toMatchObject({ ok: true });
    if (change === "merged") {
      await mergeCanonicalUserProfiles(person.id, other.id);
    } else if (change === "deleted") {
      // Offline fixture removal models a profile deleted after the invitation was issued.
      await closeOpenClawStateDatabaseAsync();
      const { db } = openOpenClawStateDatabase();
      withEngineStoreAdmission(() =>
        db.prepare("DELETE FROM user_profiles WHERE id = ?").run(person.id),
      );
      await closeOpenClawStateDatabaseAsync();
    } else {
      await linkCanonicalOpenClawIdUserProfile({
        profileId: change === "account-linked" ? other.id : person.id,
        accountId: change === "taken" ? "acct-other" : "acct-bob",
        email: null,
      });
    }
    expect(await claw.authority.resolvePeer(mail.peerKey)).toBeUndefined();
    expect(
      await claw.authority.submit(
        await claw.sign({
          op: "add",
          account_id: "acct-bob",
          role: "operator",
          peer_keys: [mail.peerKey],
          invite_id: invite.inviteId,
        }),
        "tunnel",
      ),
    ).toMatchObject({ ok: true });
    expect(await claw.authority.resolvePeer(mail.peerKey)).toMatchObject({ kind: "member" });
    const linked = await readOpenClawIdLinkedProfile("acct-bob");
    const outcome = claw.authority.current()?.invite_reports?.[invite.inviteId]?.existingProfile;
    if (change === "same-account") {
      expect(linked?.profileId).toBe(person.id);
      expect(outcome?.fallbackReason).toBeUndefined();
    } else {
      expect(linked?.profileId).not.toBe(person.id);
      expect(outcome?.fallbackReason).toMatch(/instead/);
      if (change === "account-linked") {
        expect(linked?.profileId).toBe(other.id);
      }
      if (change === "merged") {
        expect(linked?.profileId).not.toBe(other.id);
      }
      if (change === "taken") {
        expect(await readOpenClawIdLinkedProfile("acct-other")).toMatchObject({
          profileId: person.id,
        });
      }
    }
    await closeOpenClawStateDatabaseAsync();
    expect((await readStoredClaw())?.invite_reports?.[invite.inviteId]?.existingProfile).toEqual(
      outcome,
    );
  });
}

it("creates a role-holding placeholder for an email invite, reuses it, and links it on approval", async ({
  state,
}) => {
  state.applyEnv();
  const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
  const { service } = serviceFor(claw.authority, acknowledgedInviteIssuer());
  const register = async (
    invite: Awaited<ReturnType<typeof ownerInvite>>,
    placeholder: unknown,
  ) => {
    const respond = vi.fn();
    await openclawIdHandlers["openclawId.authority"]!({
      params: {
        action: "register_invite",
        cap: invite.cap,
        proofKey: bytesToBase64url(invite.proofKey),
        placeholder,
      },
      client: { internal: { isLocalClient: true } },
      context: {
        openclawIdService: service,
        getRuntimeConfig: () => ({ gateway: { openclawId: { enabled: true } } }),
      },
      respond,
    } as unknown as GatewayRequestHandlerOptions);
    return respond.mock.calls[0];
  };
  const first = await ownerInvite(claw, { email: "bob@example.test" });
  const second = await ownerInvite(claw, { email: "bob@example.test" });
  try {
    expect((await register(first, "yes"))?.[0]).toBe(false);
    const created = await register(first, true);
    expect(created?.[0]).toBe(true);
    const profileId = created?.[1]?.profileId as string;
    expect(profileId).toEqual(expect.any(String));
    expect((await prepareUserProfileRoleAuthority(profileId))?.role).toBe("operator");
    // A placeholder is never offered as an existing person to bind another invite to.
    expect((await service.linkStatus()).existingProfiles).toEqual([]);
    const listed = async (caps: string[]) => {
      const respond = vi.fn();
      await usersHandlers["users.list"]!({
        params: {},
        client: { connect: { caps } },
        context: { getRuntimeConfig: () => ({}) },
        respond,
      } as unknown as GatewayRequestHandlerOptions);
      return (respond.mock.lastCall![1] as UsersListResult).profiles.find(
        ({ id }) => id === profileId,
      );
    };
    expect(await listed(["invite-pending-profiles"])).toMatchObject({ invitePending: true });
    expect(await listed([])).not.toHaveProperty("invitePending");
    expect((await register(second, true))?.[1]?.profileId).toBe(profileId);
    // Only approval may attach a sign-in: manual email, channel and merge links are refused.
    const other = await ensureCanonicalUserProfileForEmail("other@example.test");
    await expect(mergeCanonicalUserProfiles(other.id, profileId)).rejects.toThrow(/invited/);
    await expect(linkCanonicalUserProfileEmail("bob@example.test", profileId)).rejects.toThrow(
      /invited/,
    );
    await expect(
      changeCanonicalUserChannelIdentity("link", profileId, {
        channelId: "discord",
        accountId: "team-bot",
        senderId: "100000000000000001",
      }),
    ).rejects.toThrow(/invited/);
    expect(claw.authority.current()?.invite_reports?.[first.inviteId]?.existingProfile).toEqual({
      id: profileId,
      displayName: "bob@example.test",
      placeholder: true,
    });
    const mail = await redemptionMail({
      clawId: claw.clawId,
      inviteId: first.inviteId,
      proofKey: first.proofKey,
      accountId: "acct-bob",
      email: "bob@example.test",
    });
    expect(
      await claw.authority.redeem(mail.message.payload.redemption, mail.message.from),
    ).toMatchObject({ ok: true });
    expect(await readOpenClawIdLinkedProfile("acct-bob")).toBeNull();
    expect(
      await claw.authority.submit(
        await claw.sign({
          op: "add",
          account_id: "acct-bob",
          role: "operator",
          peer_keys: [mail.peerKey],
          invite_id: first.inviteId,
        }),
        "tunnel",
      ),
    ).toMatchObject({ ok: true });
    expect(await readOpenClawIdLinkedProfile("acct-bob")).toMatchObject({ profileId });
  } finally {
    await service.stop();
  }
});

it("folds an invite placeholder into its existing holder and settles reduced access", async ({
  state,
}) => {
  state.applyEnv();
  const previous = getRuntimeConfigSnapshot();
  setRuntimeConfigSnapshot({ gateway: { roles: { definitions: MEMBER_ROLE_PRESETS } } });
  let release: (() => void) | undefined;
  try {
    const holder = await ensureCanonicalUserProfileForOpenClawIdIdentity({ accountId: "acct-bob" });
    await setCanonicalUserProfileRole(holder.id, "viewer");
    const store = { read: readStoredClaw, write: writeStoredClaw };
    const claw = await linkedClaw(store);
    const stopped: string[] = [];
    const authority = createOpenClawIdAuthority(
      store,
      () => true,
      async (id) => {
        expect(authority.current()?.authority?.members["acct-bob"]?.role).toBe("viewer");
        expect((await prepareUserProfileRoleAuthority(id))?.role).toBe("viewer");
        stopped.push(id);
      },
    );
    await authority.load();
    const invite = await ownerInvite(claw, { email: "bob@example.test", role: "viewer" });
    const registered = await authority.registerInvite(
      { cap: invite.cap, proofKey: invite.proofKey, placeholder: true },
      "tunnel",
    );
    const profileId = registered.ok ? registered.profileId : undefined;
    expect(profileId).toEqual(expect.any(String));
    const mail = await redemptionMail({
      clawId: claw.clawId,
      inviteId: invite.inviteId,
      proofKey: invite.proofKey,
      accountId: "acct-bob",
      email: "bob@example.test",
    });
    expect(
      await authority.redeem(mail.message.payload.redemption, mail.message.from),
    ).toMatchObject({
      ok: true,
    });
    const invalidated: string[] = [];
    release = onOperatorRolePolicyChanged((change) => {
      if (change.kind === "assignment" && change.profileId === holder.id) {
        expect(authority.current()?.authority?.members["acct-bob"]?.role).toBe("viewer");
        invalidated.push(change.profileId);
      }
    });
    expect(
      await authority.submit(
        await signStatement(
          "MembershipChange",
          {
            claw_id: claw.clawId,
            seq: authority.current()!.authority!.seq + 1,
            target: {
              op: "add",
              account_id: "acct-bob",
              role: "viewer",
              peer_keys: [mail.peerKey],
              invite_id: invite.inviteId,
            },
            issued_at: Math.floor(Date.now() / 1000),
          },
          claw.device,
        ),
        "tunnel",
      ),
    ).toMatchObject({ ok: true });
    expect(stopped).toEqual([holder.id]);
    expect(invalidated).toEqual([holder.id]);
    expect(await readOpenClawIdLinkedProfile("acct-bob")).toMatchObject({ profileId: holder.id });
    expect((await prepareUserProfileRoleAuthority(profileId!))?.profileId).toBe(holder.id);
    // The person survives placeholder cleanup and accepts later links without a pending label.
    await linkCanonicalUserProfileEmail("bob@example.test", holder.id);
    const other = await ensureCanonicalUserProfileForEmail("other@example.test");
    await mergeCanonicalUserProfiles(other.id, holder.id);
    expect(
      authority.current()?.invite_reports?.[invite.inviteId]?.existingProfile?.fallbackReason,
    ).toBeUndefined();
  } finally {
    release?.();
    setRuntimeConfigSnapshot(previous ?? {});
  }
});

it("deletes a placeholder once its last invite is denied or swept", async ({ state }) => {
  state.applyEnv();
  const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
  const register = async (invite: Awaited<ReturnType<typeof ownerInvite>>) => {
    const result = await claw.authority.registerInvite(
      { cap: invite.cap, proofKey: invite.proofKey, placeholder: true },
      "tunnel",
    );
    return result.ok ? result.profileId! : "";
  };
  const denied = await ownerInvite(claw, { email: "dana@example.test" });
  const deniedProfile = await register(denied);
  const mail = await redemptionMail({
    clawId: claw.clawId,
    inviteId: denied.inviteId,
    proofKey: denied.proofKey,
    accountId: "acct-dana",
    email: "dana@example.test",
  });
  await claw.authority.redeem(mail.message.payload.redemption, mail.message.from);
  expect(await prepareUserProfileRoleAuthority(deniedProfile)).toBeDefined();
  expect(
    await claw.authority.submit(
      await claw.sign({ op: "deny_invite", invite_id: denied.inviteId }),
      "tunnel",
    ),
  ).toMatchObject({ ok: true });
  expect(await prepareUserProfileRoleAuthority(deniedProfile)).toBeUndefined();

  const lapsed = await ownerInvite(claw, { email: "eve@example.test", expiresIn: 60 });
  const lapsedProfile = await register(lapsed);
  try {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 361_000);
    expect(await prepareUserProfileRoleAuthority(lapsedProfile)).toBeDefined();
    // The next authority write sweeps the expired invite and its placeholder.
    await register(await ownerInvite(claw, { email: "next@example.test" }));
    expect(await prepareUserProfileRoleAuthority(lapsedProfile)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("cleans up a swept placeholder when a committed membership's Stop fails", async ({ state }) => {
  state.applyEnv();
  const previous = getRuntimeConfigSnapshot();
  setRuntimeConfigSnapshot({ gateway: { roles: { definitions: MEMBER_ROLE_PRESETS } } });
  try {
    const store = { read: readStoredClaw, write: writeStoredClaw };
    const claw = await linkedClaw(store);
    const lapsed = await ownerInvite(claw, { email: "expired@example.test", expiresIn: 60 });
    const registered = await claw.authority.registerInvite(
      { cap: lapsed.cap, proofKey: lapsed.proofKey, placeholder: true },
      "tunnel",
    );
    const placeholderId = registered.ok ? registered.profileId : undefined;
    expect(placeholderId).toEqual(expect.any(String));
    const accountId = "stop-failed-member";
    const holder = await ensureCanonicalUserProfileForOpenClawIdIdentity({ accountId });
    await setCanonicalUserProfileRole(holder.id, "viewer");
    const stopped: string[] = [];
    const authority = createOpenClawIdAuthority(
      store,
      () => true,
      async (id) => {
        expect(authority.current()?.authority?.members[accountId]?.role).toBe("viewer");
        stopped.push(id);
        throw new Error("Stop unavailable");
      },
    );
    await authority.load();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 361_000);
    const statement = await signStatement(
      "MembershipChange",
      {
        claw_id: claw.clawId,
        seq: authority.current()!.authority!.seq + 1,
        target: {
          op: "add",
          account_id: accountId,
          role: "viewer",
          peer_keys: [formatIrohEndpointKey(randomBytes(32))],
          invite_id: null,
        },
        issued_at: Math.floor(Date.now() / 1000),
      },
      claw.device,
    );
    await expect(authority.submit(statement, "local_operator")).rejects.toThrow("Stop unavailable");
    expect(stopped).toEqual([holder.id]);
    expect((await readStoredClaw())?.authority?.members[accountId]?.role).toBe("viewer");
    expect(await prepareUserProfileRoleAuthority(placeholderId!)).toBeUndefined();
    expect((await prepareUserProfileRoleAuthority(holder.id))?.role).toBe("viewer");
  } finally {
    vi.useRealTimers();
    setRuntimeConfigSnapshot(previous ?? {});
  }
});

// A personal profile without an OpenClaw ID subject row is never linked by a matching email:
// not by member sign-in, another profile's link, invite approval or tunnel admission.
it("never binds an unlinked profile to an account that reports its email", async ({ state }) => {
  state.applyEnv();
  const email = "person@example.test";
  const profile = await ensureCanonicalUserProfileForEmail(email);
  const staysUnlinked = async (accountId: string) => {
    expect(await readOpenClawIdLinksOfProfile(profile.id)).toEqual([]);
    expect((await readOpenClawIdLinkedProfile(accountId))?.profileId).not.toBe(profile.id);
    expect((await ensureCanonicalUserProfileForEmail(email)).id).toBe(profile.id);
  };
  await ensureCanonicalUserProfileForOpenClawIdIdentity({
    accountId: "acct-direct",
    email: "PERSON@example.test",
  });
  await staysUnlinked("acct-direct");
  const caller = await ensureCanonicalUserProfileForEmail("caller@example.test");
  await linkCanonicalOpenClawIdUserProfile({
    profileId: caller.id,
    accountId: "acct-linked",
    email,
  });
  await staysUnlinked("acct-linked");
  // The invite audience is the profile's address, and the redeemer reports exactly that.
  const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
  const invite = await ownerInvite(claw, { email });
  await claw.authority.registerInvite({ cap: invite.cap, proofKey: invite.proofKey }, "tunnel");
  const { clawId } = claw;
  const mail = await redemptionMail({ clawId, ...invite, accountId: "ocid-other", email });
  await claw.authority.redeem(mail.message.payload.redemption, mail.message.from);
  const add = {
    op: "add" as const,
    account_id: "ocid-other",
    role: "operator",
    peer_keys: [mail.peerKey],
    invite_id: invite.inviteId,
  };
  expect(await claw.authority.submit(await claw.sign(add), "tunnel")).toMatchObject({ ok: true });
  expect(await claw.authority.resolvePeer(mail.peerKey)).toMatchObject({ kind: "member" });
  await ensureCanonicalUserProfileForOpenClawIdIdentity({ accountId: "ocid-other" });
  await closeOpenClawStateDatabaseAsync();
  await staysUnlinked("ocid-other");
});

it("imports legacy member roles once, preserves assignments, and does not undo suspension", async ({
  state,
}) => {
  state.applyEnv();
  const record = fullClaw();
  const member = Object.values(record.authority!.members)[0]!;
  record.authority!.members = {
    legacy: { ...member, role: "operator" },
    assigned: { ...member, role: "viewer" },
  };
  record.authority!.invites = {};
  record.invite_reports = {};
  record.member_approved_at = { legacy: 1, assigned: 1 };
  const explicit = await ensureCanonicalUserProfileForOpenClawIdIdentity({ accountId: "assigned" });
  await setCanonicalUserProfileRole(explicit.id, "guest");
  await writeStoredClaw(record);
  const owner = createOpenClawIdAuthority();
  await owner.load();
  const linked = await readOpenClawIdLinkedProfile("legacy");
  expect((await prepareUserProfileRoleAuthority(linked!.profileId))?.role).toBe("operator");
  expect((await prepareUserProfileRoleAuthority(explicit.id))?.role).toBe("guest");
  expect(owner.current()?.member_profile_roles).toEqual({ legacy: true, assigned: true });
  await setCanonicalUserProfileRole(linked!.profileId, null);
  await closeOpenClawStateDatabaseAsync();
  const restarted = createOpenClawIdAuthority();
  await restarted.load();
  expect((await prepareUserProfileRoleAuthority(linked!.profileId))?.role).toBeNull();
  expect((await prepareUserProfileRoleAuthority(explicit.id))?.role).toBe("guest");
});

it("does not overwrite an intervening assignment during legacy migration", async ({ state }) => {
  state.applyEnv();
  const profile = await ensureCanonicalUserProfileForOpenClawIdIdentity({
    accountId: "migration-race",
  });
  const profileWrites = await import("../../state/user-profile-writes.js");
  const record = fullClaw();
  record.authority!.members = {
    "migration-race": { ...Object.values(record.authority!.members)[0]!, role: "administrator" },
  };
  record.authority!.invites = {};
  record.invite_reports = {};
  record.member_approved_at = { "migration-race": 1 };
  delete record.member_profile_roles;
  await writeStoredClaw(record);
  const commit = profileWrites.setCanonicalUserProfileRolesWithCoreState;
  using write = vi
    .spyOn(profileWrites, "setCanonicalUserProfileRolesWithCoreState")
    .mockImplementationOnce(async (...args) => {
      await profileWrites.setCanonicalUserProfileRole(profile.id, "viewer");
      return commit(...args);
    });
  const owner = createOpenClawIdAuthority();
  await expect(owner.load()).rejects.toThrow("Member profile changed");
  expect(write).toHaveBeenCalledTimes(1);
  expect((await prepareUserProfileRoleAuthority(profile.id))?.role).toBe("viewer");
  await owner.load();
  expect((await prepareUserProfileRoleAuthority(profile.id))?.role).toBe("viewer");
});

it("assigns a new invitation's role when an existing member approves another device", async ({
  state,
}) => {
  state.applyEnv();
  const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
  const profile = await ensureCanonicalUserProfileForOpenClawIdIdentity({
    accountId: "repeat-member",
  });
  for (const role of ["operator", "viewer"] as const) {
    const invite = await ownerInvite(claw, { email: "repeat@example.test", role, expiresIn: 60 });
    expect(
      await claw.authority.registerInvite({ cap: invite.cap, proofKey: invite.proofKey }, "tunnel"),
    ).toMatchObject({ ok: true });
    const mail = await redemptionMail({
      clawId: claw.clawId,
      inviteId: invite.inviteId,
      proofKey: invite.proofKey,
      accountId: "repeat-member",
      email: "repeat@example.test",
    });
    expect(
      await claw.authority.redeem(mail.message.payload.redemption, mail.message.from),
    ).toMatchObject({ ok: true });
    expect(
      await claw.authority.submit(
        await claw.sign({
          op: "add",
          account_id: "repeat-member",
          role,
          peer_keys: [mail.peerKey],
          invite_id: invite.inviteId,
        }),
        "tunnel",
      ),
    ).toMatchObject({ ok: true });
    expect((await prepareUserProfileRoleAuthority(profile.id))?.role).toBe(role);
  }
});

it("settles named-person work after a signed member role reduction", async ({ state }) => {
  state.applyEnv();
  const previous = getRuntimeConfigSnapshot();
  const role = (scopes: Array<"operator.read" | "operator.write">) => ({
    scopes,
    agents: "*" as const,
    sessions: { others: "none" as const },
  });
  setRuntimeConfigSnapshot({
    gateway: {
      roles: {
        default: "reader",
        definitions: {
          writer: role(["operator.read", "operator.write"]),
          reader: role(["operator.read"]),
        },
      },
    },
  });
  try {
    const store = { read: readStoredClaw, write: writeStoredClaw };
    const claw = await linkedClaw(store);
    const stopped: string[] = [];
    const authority = createOpenClawIdAuthority(
      store,
      () => true,
      async (id) => {
        expect((await prepareUserProfileRoleAuthority(id))?.role).toBe("reader");
        await Promise.resolve();
        stopped.push(id);
      },
    );
    await authority.load();
    const submit = async (target: MembershipTarget) => {
      const statement = await signStatement(
        "MembershipChange",
        {
          claw_id: claw.clawId,
          seq: authority.current()!.authority!.seq + 1,
          target,
          issued_at: Math.floor(Date.now() / 1000),
        },
        claw.device,
      );
      expect(await authority.submit(statement, "local_operator")).toMatchObject({ ok: true });
    };
    for (const account_id of ["selected", "unrelated"]) {
      await submit({
        op: "add",
        account_id,
        role: "writer",
        peer_keys: [formatIrohEndpointKey(randomBytes(32))],
        invite_id: null,
      });
    }
    expect(stopped).toEqual([]);
    const selected = (await authority.memberProfiles(["selected"])).selected!.id;
    await submit({ op: "set_role", account_id: "selected", role: "reader" });
    expect(stopped).toEqual([selected]);
    await submit({ op: "set_role", account_id: "selected", role: "writer" });
    expect(stopped).toEqual([selected]);
    expect((await authority.memberProfiles(["unrelated"])).unrelated?.effectiveRole).toBe("writer");
  } finally {
    setRuntimeConfigSnapshot(previous ?? {});
  }
});

it("settles first-membership reductions even when the existing role name is unchanged", async ({
  state,
}) => {
  state.applyEnv();
  const previous = getRuntimeConfigSnapshot();
  setRuntimeConfigSnapshot({ gateway: { roles: { definitions: MEMBER_ROLE_PRESETS } } });
  const store = { read: readStoredClaw, write: writeStoredClaw };
  const claw = await linkedClaw(store);
  const stopped: string[] = [];
  const authority = createOpenClawIdAuthority(
    store,
    () => true,
    async (id) => {
      expect((await readStoredClaw())?.authority?.members).toBeDefined();
      stopped.push(id);
    },
  );
  const invalidated: string[] = [];
  let approvingAccount: string | undefined;
  const release = onOperatorRolePolicyChanged((change) => {
    if (change.kind === "assignment") {
      expect(authority.current()?.authority?.members[approvingAccount!]).toBeDefined();
      invalidated.push(change.profileId);
    }
  });
  try {
    await authority.load();
    for (const [accountId, initialRole, assignedRole, shouldStop] of [
      ["new-reader", null, "viewer", true],
      ["same-reader", "viewer", "viewer", true],
      ["full-access", "admin", "admin", false],
    ] as const) {
      const profile = await ensureCanonicalUserProfileForEmail(`${accountId}@example.test`);
      if (initialRole) {
        await setCanonicalUserProfileRole(profile.id, initialRole);
      }
      expect(
        await linkCanonicalOpenClawIdUserProfile({ profileId: profile.id, accountId, email: null }),
      ).toMatchObject({ ok: true });
      approvingAccount = accountId;
      const statement = await signStatement(
        "MembershipChange",
        {
          claw_id: claw.clawId,
          seq: authority.current()!.authority!.seq + 1,
          target: {
            op: "add",
            account_id: accountId,
            role: assignedRole,
            peer_keys: [formatIrohEndpointKey(randomBytes(32))],
            invite_id: null,
          },
          issued_at: Math.floor(Date.now() / 1000),
        },
        claw.device,
      );
      expect(await authority.submit(statement, "local_operator")).toMatchObject({ ok: true });
      expect((await prepareUserProfileRoleAuthority(profile.id))?.role).toBe(assignedRole);
      expect(stopped.includes(profile.id)).toBe(shouldStop);
      expect(invalidated.filter((id) => id === profile.id)).toHaveLength(1);
    }
    const existing = (await authority.memberProfiles(["same-reader"]))["same-reader"]!;
    const secondAccount = await ensureCanonicalUserProfileForOpenClawIdIdentity({
      accountId: "second-reader-account",
    });
    await mergeCanonicalUserProfiles(secondAccount.id, existing.id);
    approvingAccount = "second-reader-account";
    expect(
      await authority.submit(
        await signStatement(
          "MembershipChange",
          {
            claw_id: claw.clawId,
            seq: authority.current()!.authority!.seq + 1,
            target: {
              op: "add",
              account_id: approvingAccount,
              role: "viewer",
              peer_keys: [formatIrohEndpointKey(randomBytes(32))],
              invite_id: null,
            },
            issued_at: Math.floor(Date.now() / 1000),
          },
          claw.device,
        ),
        "local_operator",
      ),
    ).toMatchObject({ ok: true });
    expect(invalidated.filter((id) => id === existing.id)).toHaveLength(1);
    expect(stopped).toHaveLength(2);
  } finally {
    release();
    setRuntimeConfigSnapshot(previous ?? {});
  }
});

it("settles a first-membership reduction after durable store publication is lost", async ({
  state,
}) => {
  state.applyEnv();
  const previous = getRuntimeConfigSnapshot();
  setRuntimeConfigSnapshot({ gateway: { roles: { definitions: MEMBER_ROLE_PRESETS } } });
  const accountId = "receiptless-first-member";
  const databasePath = resolveOpenClawStateSqlitePath(state.env);
  let armed = false;
  let nativeCommits = 0;
  const roleCommits: UserProfileRoleChange[] = [];
  let reconciledPostimage = false;
  let expectedPostimage: Parameters<typeof writeStoredClaw>[0] | undefined;
  let authority: ReturnType<typeof createOpenClawIdAuthority> | undefined;
  let releaseInvalidations: (() => void) | undefined;
  const store = {
    read: async () => {
      const stored = await readStoredClaw();
      if (expectedPostimage) {
        expect(stored && clawStoreRows(stored)).toEqual(clawStoreRows(expectedPostimage));
        reconciledPostimage = true;
      }
      return stored;
    },
    write: async (
      ...[record, assertCurrent, roles = [], onCommitted]: Parameters<typeof writeStoredClaw>
    ) => {
      if (!armed) {
        return writeStoredClaw(record, assertCurrent, roles, onCommitted);
      }
      expect(record.authority?.members[accountId]?.role).toBe("viewer");
      await writeStoredClaw(
        record,
        assertCurrent,
        roles.map((role) => ({
          assignment: role.assignment,
          assertCurrent: role.assertCurrent,
          settle: role.settle,
          onRoleCommitted(change: UserProfileRoleChange) {
            // The real writer published its native receipt, but this store adapter loses
            // its delivery to the authority's prepared-role owner.
            roleCommits.push(change);
          },
        })),
        () => {
          nativeCommits++;
        },
      );
      expect(authority?.current()?.authority?.members[accountId]).toBeUndefined();
      expectedPostimage = record;
      throw new Error("store publication lost after durable commit");
    },
  };
  try {
    const claw = await linkedClaw(store);
    const profile = await ensureCanonicalUserProfileForEmail(`${accountId}@example.test`);
    await setCanonicalUserProfileRole(profile.id, "viewer");
    expect(
      await linkCanonicalOpenClawIdUserProfile({
        profileId: profile.id,
        accountId,
        email: null,
      }),
    ).toMatchObject({ ok: true });
    const stopped: string[] = [];
    authority = createOpenClawIdAuthority(
      store,
      () => true,
      async (id) => {
        expect(reconciledPostimage).toBe(true);
        expect(nativeCommits).toBe(1);
        expect(roleCommits).toEqual([{ profileId: id, previousRole: "viewer", role: "viewer" }]);
        expect(authority?.current()?.authority?.members[accountId]?.role).toBe("viewer");
        expect((await prepareUserProfileRoleAuthority(id))?.role).toBe("viewer");
        stopped.push(id);
      },
    );
    await authority.load();
    const invalidated: string[] = [];
    releaseInvalidations = onOperatorRolePolicyChanged((change) => {
      if (armed && change.kind === "assignment") {
        expect(reconciledPostimage).toBe(true);
        expect(authority?.current()?.authority?.members[accountId]?.role).toBe("viewer");
        invalidated.push(change.profileId);
      }
    });
    const statement = await signStatement(
      "MembershipChange",
      {
        claw_id: claw.clawId,
        seq: authority.current()!.authority!.seq + 1,
        target: {
          op: "add",
          account_id: accountId,
          role: "viewer",
          peer_keys: [formatIrohEndpointKey(randomBytes(32))],
          invite_id: null,
        },
        issued_at: Math.floor(Date.now() / 1000),
      },
      claw.device,
    );
    armed = true;
    expect(await authority.submit(statement, "local_operator")).toMatchObject({
      ok: true,
      status: "applied",
    });
    expect(nativeCommits).toBe(1);
    expect(roleCommits).toEqual([
      { profileId: profile.id, previousRole: "viewer", role: "viewer" },
    ]);
    expect(reconciledPostimage).toBe(true);
    expect(invalidated).toEqual([profile.id]);
    expect(stopped).toEqual([profile.id]);
    expect((await readStoredClaw())?.authority?.members[accountId]?.role).toBe("viewer");
    armed = false;
    expectedPostimage = undefined;
    await closeOpenClawStateDatabaseByPathAsync(databasePath);
    const reopened = createOpenClawIdAuthority(
      store,
      () => true,
      async (id) => {
        stopped.push(id);
      },
    );
    await reopened.load();
    expect(reopened.current()?.authority?.members[accountId]?.role).toBe("viewer");
    expect((await prepareUserProfileRoleAuthority(profile.id))?.role).toBe("viewer");
    expect(stopped).toEqual([profile.id]);
  } finally {
    releaseInvalidations?.();
    setRuntimeConfigSnapshot(previous ?? {});
  }
});

it("commits signed roles and membership together across rejection, restart, and lost acknowledgement", async ({
  state,
}) => {
  state.applyEnv();
  const previous = getRuntimeConfigSnapshot();
  setRuntimeConfigSnapshot({ gateway: { roles: { definitions: MEMBER_ROLE_PRESETS } } });
  const store = { read: readStoredClaw, write: writeStoredClaw };
  const stopped: string[] = [];
  const claw = await linkedClaw(store);
  let authority = createOpenClawIdAuthority(
    store,
    () => true,
    async (id) => {
      stopped.push(id);
    },
  );
  let service = serviceFor(authority, { enabled: true }, claw.stateDir).service;
  const peer = formatIrohEndpointKey(new Uint8Array(32).fill(42));
  const sign = async (target: MembershipTarget) =>
    signStatement(
      "MembershipChange",
      {
        claw_id: claw.clawId,
        seq: (await authority.load())!.authority!.seq + 1,
        target,
        issued_at: Math.floor(Date.now() / 1000),
      },
      claw.device,
    );
  const roles = async () => {
    const linked = await readOpenClawIdLinkedProfile("member");
    return {
      profile: (await prepareUserProfileRoleAuthority(linked!.profileId))?.role,
      stored: (await readStoredClaw())?.authority?.members.member?.role,
      resident: authority.current()?.authority?.members.member?.role,
    };
  };
  try {
    expect(
      await service.submitStatement(
        "tunnel",
        await sign({
          op: "add",
          account_id: "member",
          role: "operator",
          peer_keys: [peer],
          invite_id: null,
        }),
      ),
    ).toMatchObject({ ok: true });
    stopped.length = 0;
    for (const [before, after] of [
      ["operator", "viewer"],
      ["viewer", "operator"],
    ] as const) {
      const statement = await sign({ op: "set_role", account_id: "member", role: after });
      runOpenClawStateWriteTransaction(({ db }) =>
        db.exec(`CREATE TRIGGER refuse_claw_members BEFORE INSERT ON plugin_state_entries
        WHEN NEW.plugin_id = 'core:openclaw-id' AND NEW.entry_key = 'members'
        BEGIN SELECT RAISE(ABORT, 'claw partition write refused'); END;`),
      );
      try {
        await expect(service.submitStatement("tunnel", statement)).rejects.toThrow();
      } finally {
        runOpenClawStateWriteTransaction(({ db }) => db.exec("DROP TRIGGER refuse_claw_members"));
      }
      expect(await roles()).toEqual({ profile: before, stored: before, resident: before });
      expect(stopped).toHaveLength(before === "operator" ? 0 : 1);
      await service.stop();
      await closeOpenClawStateDatabaseAsync();
      authority = createOpenClawIdAuthority(
        store,
        () => true,
        async (id) => {
          stopped.push(id);
        },
      );
      await authority.load();
      await authority.initializeMemberProfileRoles();
      expect(await roles()).toEqual({ profile: before, stored: before, resident: before });
      service = serviceFor(authority, { enabled: true }, claw.stateDir).service;
      const dispatch = sqliteWorkerOwnerProbe.command(stateWriter, async (command, args, scope) => {
        const result = await scope.execute(command, args);
        if (command.type === "userProfiles.setOpenClawIdRolesAndReplaceCoreState") {
          throw new Error("acknowledgement lost after durable commit");
        }
        return result;
      });
      const read = store.read;
      store.read = async () => {
        throw new Error("reconciliation read unavailable");
      };
      try {
        expect(await service.submitStatement("tunnel", statement)).toMatchObject({
          ok: true,
          status: "applied",
        });
      } finally {
        store.read = read;
        dispatch.mockRestore();
      }
      expect(await roles()).toEqual({ profile: after, stored: after, resident: after });
      expect(stopped).toEqual([(await readOpenClawIdLinkedProfile("member"))!.profileId]);
    }
  } finally {
    await service.stop();
    setRuntimeConfigSnapshot(previous ?? {});
  }
});
