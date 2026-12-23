import { expect, onTestFinished, test, vi } from "vitest";
import {
  MAX_MEMBER_PEER_KEYS,
  bytesToBase64url,
  clientRecoveryPublicKey,
  createBrowserDevice,
  formatIrohEndpointKey,
  gatewayKeyId,
  issueOwnerKit,
  joinCode,
  memberScopeDigest,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  prepareClawBinding,
  prepareGrantSnapshot,
  proveJoin,
  randomBytes,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { loseFirstCronMutationReply } from "../../../test/helpers/cron/runtime-mutation.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { ChannelAccountReadiness } from "../../channels/account-readiness.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  addSessionMember,
  readSessionMembersInWorker,
} from "../../config/sessions/session-sharing-store.js";
import { CronService } from "../../cron/service.js";
import type { CronSchedule } from "../../cron/types.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import {
  changeCanonicalUserChannelIdentity,
  prepareUserProfileRoleAuthority,
} from "../../state/user-channel-identity-operations.js";
import { readOpenClawIdLinkedProfile } from "../../state/user-profile-openclaw-id.js";
import {
  ensureCanonicalUserProfileForEmail,
  ensureCanonicalUserProfileForOpenClawIdIdentity,
} from "../../state/user-profile-writes.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { registerChannelAccountReadiness } from "../channel-account-readiness.js";
import { mentionRoles, SESSION_KEY, withMentionInbox } from "../mention-inbox.test-support.js";
import { identifiedClient } from "../server-methods/sessions-sharing.test-support.js";
import { projectSessionMemberProfiles } from "../session-member-profile.js";
import { createOpenClawIdAuthority } from "./authority.js";
import { emptyRecord, readStoredClaw, writeStoredClaw } from "./claw-store.js";
import { advance, type ClientRecoveryTrustSource } from "./client-recovery-operations.js";
import { ownerScopeDigest } from "./live-authority-inventory.js";
import type { MembershipActor } from "./live-membership.js";
import { setOpenClawIdMemberAccountLookup } from "./tunnel-principal.js";

const it = stateTest("openclaw-id-reinvite");
const peer = () => formatIrohEndpointKey(randomBytes(32));
const randomDigest = () => bytesToBase64url(randomBytes(32));
const accountId = "repeat-member";
const owner = { kind: "owner" } as const;
const guard = () => {};

async function setup(config?: ReturnType<typeof mentionRoles>, cron?: CronService) {
  const previous = getRuntimeConfigSnapshot();
  onTestFinished(() =>
    previous ? setRuntimeConfigSnapshot(previous) : clearRuntimeConfigSnapshot(),
  );
  const policy = (scopes: Array<"operator.read" | "operator.write">) => ({
    scopes,
    agents: "*" as const,
    sessions: { others: "none" as const },
  });
  setRuntimeConfigSnapshot(
    config ?? {
      gateway: {
        roles: {
          default: "reader",
          definitions: {
            writer: policy(["operator.read", "operator.write"]),
            reader: policy(["operator.read"]),
          },
        },
      },
    },
  );
  const gatewayKey = bytesToBase64url((await nativeMlDsa87.generate()).publicKey);
  const { context, kit, publicKey } = await issueOwnerKit(
    { accountId: "owner", clawId: "claw", generation: "g1" },
    await gatewayKeyId(gatewayKey),
    nativeRecoveryMlDsa87,
  );
  const registration = {
    ...context,
    grantId: "owner-grant",
    recoveryKey: await clientRecoveryPublicKey(kit, context, nativeRecoveryMlDsa87),
  };
  const grant = {
    role: context.role,
    accountId: context.accountId,
    grantId: registration.grantId,
    scopeDigest: await ownerScopeDigest(),
  };
  const { grantDigest } = await prepareGrantSnapshot(
    { ...context, bindingDigest: null },
    {
      subjects: [{ grant, registration: { ...registration, bindingDigest: null }, devices: [] }],
      nodes: [],
    },
  );
  const { binding, bindingDigest } = await prepareClawBinding({
    kind: "setup",
    initial: { ...context, hostname: "claw.example.test" },
    gatewayKey,
    ownerKey: publicKey,
    grantDigest,
    challenge: randomDigest(),
    audience: "discovery.example.test",
  });
  const { clawId, generation, rootPin } = binding;
  const trust = await advance(undefined, { clawId, generation, rootPin, bindingDigest }, [
    { registration: { ...registration, bindingDigest }, devices: [], pending: null },
  ]);
  trust.publicBinding = binding;
  trust.delivery = {
    pending: null,
    accepted: {
      serverKey: peer(),
      route: { bindingDigest, revision: 1, routeDigest: randomDigest() },
      checkpoint: {
        bindingDigest,
        membershipRevision: trust.revision,
        grantDigest,
        issuedAtMs: Date.now(),
        publicationDigest: randomDigest(),
        projectionDigest: randomDigest(),
      },
    },
  };
  await writeStoredClaw({
    ...emptyRecord(clawId),
    hostname: binding.hostname,
    client_trust: trust,
  });
  const run = Symbol("run");
  const instance = Symbol("registration");
  const clientRecovery: ClientRecoveryTrustSource = {
    exclusiveRegistration: { run, current: () => ({ run, instance, bindingDigest, clawId }) },
    authenticatedAccount: () => null,
    approvedRegistration: () => null,
    liveGrant: () => null,
    notifyOwners: async () => false,
  };
  const reduced = vi.fn(async (_profileId: string) => {});
  const open = () =>
    createOpenClawIdAuthority(
      { read: readStoredClaw, write: writeStoredClaw, clientRecovery },
      () => true,
      reduced,
      cron && (() => cron),
    );
  const authority = open();
  const api = authority.liveMembership;
  const list = () => api.list(owner, guard);
  const change = async (op: Record<string, unknown>, actor: MembershipActor = owner) => {
    const { revision, digest } = (await authority.load())!.client_trust!;
    return api.mutate(actor, { ...op, revision, digest }, guard);
  };
  const invite = async (
    role: string,
    {
      profileId,
      peerKey = peer(),
      email,
    }: { profileId?: string; peerKey?: ReturnType<typeof peer>; email?: string } = {},
  ) => {
    const created = await change({
      action: "inviteMember",
      role,
      audience: email ? { kind: "email", value: email } : { kind: "account_id", value: accountId },
      placeholder: email ? true : undefined,
      expiresAtMs: Date.now() + 60_000,
      profileId,
    });
    if (!("url" in created)) {
      throw new Error("Expected an invitation");
    }
    const { inviteId } = created;
    const secret = new URLSearchParams(new URL(created.url).hash.slice(1)).get("secret")!;
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const request = {
      clawId,
      generation,
      bindingDigest,
      inviteId,
      peerKey,
      keys: signer.keys,
      target: { role: "member" as const, accountId, label: "Laptop" },
    };
    const join = await proveJoin(request, secret, signer.sign.bind(signer));
    expect(
      await api.receive(
        {
          requestId: crypto.randomUUID(),
          join,
          email: email ?? null,
          expiresAtMs: Date.now() + 300_000,
        },
        guard,
      ),
    ).toBeNull();
    const code = await joinCode(request);
    return {
      inviteId,
      peerKey,
      profileId: created.profileId,
      approve: () => change({ action: "approve", inviteId, code }),
    };
  };
  const subject = () => authority.current()!.client_trust!.subjects.find((s) => s.member)!;
  return { api, list, invite, subject, change, open, reduced };
}

for (const existing of [false, true]) {
  test(`preserves session access and the Inbox mention when a v2 invitation ${existing ? "merges into an existing profile" : "is claimed by a new account"}`, async () => {
    const config = mentionRoles({
      writer: {
        agents: "*",
        scopes: ["operator.read", "operator.write"],
        sessions: { others: "invited", maxInvitedAccess: "send" },
      },
    });
    await withMentionInbox(async (f) => {
      const { invite } = await setup(config);
      const holder = existing
        ? await ensureCanonicalUserProfileForOpenClawIdIdentity({ accountId })
        : undefined;
      const invitation = await invite("writer", { email: "invited@example.test" });
      const identityId = invitation.profileId!;
      const scope = { agentId: "main", sessionKey: SESSION_KEY };
      await addSessionMember(scope, { identityId, addedBy: f.alice.id, access: "send" });
      await f.post("invitation", { recipientProfileIds: [identityId] });
      await invitation.approve();
      const linked = (await readOpenClawIdLinkedProfile(accountId))!;
      expect.soft(linked.profileId).toBe(holder?.id ?? identityId);
      const { members } = await readSessionMembersInWorker(scope);
      expect
        .soft(projectSessionMemberProfiles(members))
        .toMatchObject([{ identityId: linked.profileId, access: "send" }]);
      expect(await f.items(identifiedClient(linked.profileId))).toMatchObject([
        { messageId: "message-invitation" },
      ]);
    }, config);
  });
}

it("deletes a removed person's automations with their membership, and nothing sooner", async ({
  state,
}) => {
  state.applyEnv();
  setOpenClawIdMemberAccountLookup((id) => id === accountId);
  onTestFinished(() => setOpenClawIdMemberAccountLookup(undefined));
  const started = createDeferred();
  const stopped = createDeferred();
  const cron = new CronService({
    scheduler: createTestGatewayScheduler(),
    storePath: state.statePath("cron", "jobs.json"),
    cronEnabled: true,
    defaultAgentId: "main",
    log: { debug() {}, info() {}, warn() {}, error() {} },
    enqueueSystemEvent() {},
    runIsolatedAgentJob: async ({ abortSignal }) => {
      abortSignal!.addEventListener("abort", () => stopped.resolve(), { once: true });
      started.resolve();
      await stopped.promise;
      return { status: "error", error: "stopped" };
    },
  });
  onTestFinished(async () => {
    cron.stop();
    await cron.waitForIdle();
  });
  const { invite, change, list } = await setup(undefined, cron);
  const add = (
    name: string,
    ownerProfileId: string,
    schedule: CronSchedule = { kind: "every", everyMs: 3_600_000 },
  ) =>
    cron.add(
      {
        name,
        enabled: true,
        ownerProfileId,
        schedule,
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: name },
        delivery: { mode: "none" },
      } as Parameters<CronService["add"]>[0],
      { createdActor: { type: "human", source: "profile", id: ownerProfileId } },
    );
  const names = async () => (await cron.list({ includeDisabled: true })).map((job) => job.name);
  const members = async () => (await list()).members.map((member) => member.accountId);

  const first = await invite("writer");
  await first.approve();
  const spare = await invite("writer");
  await spare.approve();
  const { profileId } = (await readOpenClawIdLinkedProfile(accountId))!;
  const other = await ensureCanonicalUserProfileForEmail("other@example.test");
  const running = await add("running", profileId);
  await add("idle", profileId);
  await add("watched", profileId, { kind: "on-exit", command: "true" });
  await add("someone else's", other.id);
  expect((await list()).members[0]).toMatchObject({
    removal: { automations: 3, keepsAccess: false },
  });

  await change({ action: "setRole", accountId, role: "reader" });
  await change({ action: "removeDevice", peerKey: spare.peerKey });
  expect(await names()).toHaveLength(4);

  const run = cron.run(running.id, "force");
  await started.promise;
  const { db } = openOpenClawStateDatabase();
  db.exec(
    "CREATE TRIGGER refuse_delete BEFORE DELETE ON cron_jobs BEGIN SELECT RAISE(ABORT, 'refused'); END",
  );
  await expect(change({ action: "removeMember", accountId })).rejects.toThrow();
  expect(await members()).toEqual([accountId]);
  expect(await names()).toHaveLength(4);
  db.exec("DROP TRIGGER refuse_delete");

  const removeOwnedJobs = cron.removeOwnedJobs.bind(cron);
  const telegram = { channelId: "telegram", accountId: "default", senderId: "42" };
  const removal = vi.spyOn(cron, "removeOwnedJobs").mockImplementationOnce(async (...args) => {
    await changeCanonicalUserChannelIdentity("link", profileId, telegram);
    await removeOwnedJobs(...args);
  });
  await expect(change({ action: "removeMember", accountId })).rejects.toThrow(/sign-in options/);
  removal.mockRestore();
  expect(await members()).toEqual([accountId]);
  expect(await names()).toHaveLength(4);
  await changeCanonicalUserChannelIdentity("unlink", profileId, telegram);

  const reply = loseFirstCronMutationReply("cron.mutateJobs");
  vi.spyOn(cron, "removeOwnedJobs").mockImplementationOnce((ids, coreState, options) =>
    removeOwnedJobs(ids, coreState, {
      ...options,
      onWatchedRemoved: (jobIds) => options.onStopping?.(Promise.resolve(jobIds.length)),
    }),
  );
  try {
    expect(await change({ action: "removeMember", accountId })).toEqual({
      ok: true,
      automationsUnconfirmed: 1,
    });
    expect(reply.wasDropped()).toBe(true);
  } finally {
    await reply.close();
  }
  await stopped.promise;
  await run;
  expect([await names(), await members()]).toEqual([["someone else's"], []]);
  expect((await readStoredClaw())?.client_trust?.subjects).toHaveLength(1);
});

it("keeps the automations of a removed person who can still sign in another way", async ({
  state,
}) => {
  state.applyEnv();
  const cron = { getLoadedJobs: () => [], removeOwnedJobs: vi.fn() };
  const { invite, change, list } = await setup(undefined, cron as unknown as CronService);
  const profile = await ensureCanonicalUserProfileForEmail("chosen@example.test");
  await (await invite("writer", { profileId: profile.id })).approve();
  expect((await list()).members[0]).toMatchObject({ removal: { keepsAccess: true } });
  await change({ action: "removeMember", accountId });
  expect((await list()).members).toEqual([]);
  expect(cron.removeOwnedJobs).not.toHaveBeenCalled();
});

it.for(["not-linked", "unknown"] as const)(
  "keeps a removed person's automations while their chat account is %s",
  async (link, { state }) => {
    state.applyEnv();
    const cron = { getLoadedJobs: () => [], removeOwnedJobs: vi.fn() };
    const { invite, change, list } = await setup(undefined, cron as unknown as CronService);
    await (await invite("writer")).approve();
    const { profileId } = (await readOpenClawIdLinkedProfile(accountId))!;
    const chat = { channelId: "whatsapp", accountId: "default", senderId: "42" };
    await changeCanonicalUserChannelIdentity("link", profileId, chat);
    const plugin = {
      ...createChannelTestPluginBase({ id: "whatsapp" }),
      gateway: { startAccount: async () => {} },
    };
    onTestFinished(
      registerChannelAccountReadiness({
        read: () => ({
          cfg: {},
          readiness: { state: "unlinked", linked: link === "not-linked" ? false : undefined },
        }),
      }),
    );
    setActivePluginRegistry(createTestRegistry([{ pluginId: "whatsapp", plugin, source: "test" }]));
    onTestFinished(() => setActivePluginRegistry(createTestRegistry()));
    expect((await list()).members[0]).toMatchObject({ removal: { keepsAccess: true } });
    await change({ action: "removeMember", accountId });
    expect(cron.removeOwnedJobs).not.toHaveBeenCalled();
  },
);

it("refuses to delete automations when a chat account starts working during the removal", async ({
  state,
}) => {
  state.applyEnv();
  const plugin = {
    ...createChannelTestPluginBase({ id: "whatsapp" }),
    gateway: { startAccount: async () => {} },
  };
  setActivePluginRegistry(createTestRegistry([{ pluginId: "whatsapp", plugin, source: "test" }]));
  onTestFinished(() => setActivePluginRegistry(createTestRegistry()));
  let readiness: ChannelAccountReadiness = { state: "unconfigured", credentialUnresolved: false };
  onTestFinished(registerChannelAccountReadiness({ read: () => ({ cfg: {}, readiness }) }));
  const removeOwnedJobs = vi.fn<CronService["removeOwnedJobs"]>(async (_ids, _state, options) => {
    options.assertCurrent?.();
    readiness = { state: "ready", linked: true };
    options.assertCurrent?.();
  });
  const cron = { getLoadedJobs: () => [], removeOwnedJobs };
  const { invite, change, list } = await setup(undefined, cron as unknown as CronService);
  await (await invite("writer")).approve();
  const { profileId } = (await readOpenClawIdLinkedProfile(accountId))!;
  const chat = { channelId: "whatsapp", accountId: "default", senderId: "42" };
  await changeCanonicalUserChannelIdentity("link", profileId, chat);
  await expect(change({ action: "removeMember", accountId })).rejects.toThrow(/sign-in options/);
  expect(removeOwnedJobs).toHaveBeenCalledOnce();
  expect((await list()).members).toHaveLength(1);
});

it("shows the selected profile only to the owner and keeps it when a re-invite reduces access", async ({
  state,
}) => {
  state.applyEnv();
  const { invite, subject, change, api, list, open, reduced } = await setup();
  const profile = await ensureCanonicalUserProfileForEmail("chosen@example.test");
  const first = await invite("writer", { profileId: profile.id });
  expect((await list()).invites).toMatchObject([
    { inviteId: first.inviteId, profileId: profile.id },
  ]);
  await first.approve();
  expect(await readOpenClawIdLinkedProfile(accountId)).toMatchObject({ profileId: profile.id });
  const member = { kind: "member" as const, peerKey: first.peerKey, accountId };
  const recoveryKey = bytesToBase64url((await nativeMlDsa87.generate()).publicKey);
  await change({ action: "setRecoveryKey", recoveryKey }, member);
  const before = subject();
  const other = await ensureCanonicalUserProfileForEmail("other@example.test");
  const second = await invite("reader", { profileId: other.id });
  expect((await list()).invites[0]).not.toHaveProperty("secret");
  expect(await api.list(member, guard)).toMatchObject({ invites: [], existingProfiles: [] });
  expect((await prepareUserProfileRoleAuthority(profile.id))?.role).toBe("writer");
  await second.approve();
  expect(reduced.mock.calls).toEqual([[profile.id]]);
  expect((await prepareUserProfileRoleAuthority(profile.id))?.role).toBe("reader");
  expect(await readOpenClawIdLinkedProfile(accountId)).toMatchObject({ profileId: profile.id });
  const scopeDigest = await memberScopeDigest("reader");
  expect(subject().registration).toEqual(before.registration);
  expect(subject().devices).toEqual([
    { ...before.devices[0], scopeDigest },
    expect.objectContaining({ peerKey: second.peerKey, scopeDigest, approvedBy: "owner" }),
  ]);
  expect(await open().liveMembership.list(owner, guard)).toMatchObject({
    invites: [],
    members: [
      {
        accountId,
        grantId: before.registration.grantId,
        role: "reader",
        hasKit: true,
        devices: [{ peerKey: first.peerKey }, { peerKey: second.peerKey }],
      },
    ],
  });
});

it("preserves same-scope peers and refuses a duplicate endpoint or eleventh device without a role change", async ({
  state,
}) => {
  state.applyEnv();
  const { invite, subject, reduced } = await setup();
  const first = await invite("writer");
  await first.approve();
  const original = subject().devices[0];
  const duplicate = await invite("reader", { peerKey: first.peerKey });
  await expect(duplicate.approve()).rejects.toThrow(/already enrolled/);
  for (let i = 1; i < MAX_MEMBER_PEER_KEYS; i++) {
    await (await invite("writer")).approve();
  }
  expect(subject().devices[0]).toBe(original);
  expect(subject().devices).toHaveLength(MAX_MEMBER_PEER_KEYS);
  const extra = await invite("reader");
  const full = await readStoredClaw();
  await expect(extra.approve()).rejects.toThrow(/device/i);
  expect(await readStoredClaw()).toEqual(full);
  expect(reduced).not.toHaveBeenCalled();
});

it("reuses a device-less membership but not a retired grant or its pending approval", async ({
  state,
}) => {
  state.applyEnv();
  const { invite, subject, change } = await setup();
  const first = await invite("reader");
  await first.approve();
  const { grantId } = subject().registration;
  await change({ action: "removeDevice", peerKey: first.peerKey });
  await (await invite("reader")).approve();
  expect(subject().registration.grantId).toBe(grantId);
  const stale = await invite("writer");
  await change({ action: "removeMember", accountId });
  await (await invite("reader")).approve();
  expect(subject().registration.grantId).not.toBe(grantId);
  await expect(stale.approve()).rejects.toThrow();
  expect(subject().devices).toHaveLength(1);
  expect(subject().member?.role).toBe("reader");
});
