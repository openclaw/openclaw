import { expect, onTestFinished, vi } from "vitest";
import vector from "../../../packages/openclaw-id-protocol/fixtures/v2/grant-publication.json" with { type: "json" };
import {
  bytesToBase64url,
  canonicalize,
  clientRecoveryPublicKey,
  createBrowserDevice,
  formatIrohEndpointKey,
  issueClientRecoveryKit,
  memberScopeDigest,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  prepareClawBinding,
  prepareGrantSnapshot,
  randomBytes,
  utf8,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { openclawIdHandlers } from "../server-methods/openclaw-id.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { createOpenClawIdAuthority } from "./authority.js";
import { emptyRecord, readStoredClaw, writeStoredClaw } from "./claw-store.js";
import { advance } from "./client-recovery-operations.js";
import { ownerScopeDigest, publicationListing } from "./live-authority-inventory.js";
import { MEMBER_ROLE_PRESETS } from "./member-role-presets.test-support.js";
import { createMembershipApprovals } from "./membership-approval.js";
import type { OpenClawIdService } from "./service.js";
import { guardBrowserChannel } from "./tunnel-principal.js";

const it = stateTest("openclaw-id-member-self-service");
const method = "openclawId.membership";
type Role = keyof typeof MEMBER_ROLE_PRESETS;

async function fixture(role: Role) {
  const config = {
    gateway: { openclawId: { enabled: true }, roles: { definitions: MEMBER_ROLE_PRESETS } },
  };
  setRuntimeConfigSnapshot(config);
  onTestFinished(() => clearRuntimeConfigSnapshot());
  const initial = { ...vector.request.initial, role: "owner" as const };
  const { clawId, generation, rootPin, accountId } = initial;
  const ownerScope = await ownerScopeDigest();
  const memberScope = await memberScopeDigest(role);
  const register = async (kind: "owner" | "member", account: string) => {
    const identity = { role: kind, accountId: account, clawId, generation, rootPin };
    const kit = await issueClientRecoveryKit(identity);
    return {
      ...identity,
      grantId: `${account}-grant`,
      recoveryKey: await clientRecoveryPublicKey(kit, identity, nativeRecoveryMlDsa87),
    };
  };
  const device = async (label: string, scopeDigest: string) => {
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const peerKey = formatIrohEndpointKey(randomBytes(32));
    return {
      signer,
      saved: {
        label,
        peerKey,
        scopeDigest,
        keys: signer.keys,
        operationId: label,
        enrolledAtMs: 1000,
        approvedBy: "owner",
      },
    };
  };
  const owner = await register("owner", accountId);
  const { grantDigest } = await prepareGrantSnapshot(
    { ...initial, bindingDigest: null },
    {
      subjects: [
        {
          grant: { role: "owner", accountId, grantId: owner.grantId, scopeDigest: ownerScope },
          registration: { ...owner, bindingDigest: null },
          devices: [],
        },
      ],
      nodes: [],
    },
  );
  const { binding: publicBinding, bindingDigest } = await prepareClawBinding({
    ...vector.request,
    kind: "setup",
    initial,
    grantDigest,
  });
  const binding = { clawId, generation, rootPin, bindingDigest };
  const ownerDevice = await device("Owner laptop", ownerScope);
  const people = {
    alice: {
      phone: await device("Alice phone", memberScope),
      tablet: await device("Alice tablet", memberScope),
    },
    bob: {
      phone: await device("Bob phone", memberScope),
      tablet: await device("Bob tablet", memberScope),
    },
  };
  const members = await Promise.all(
    Object.entries(people).map(async ([name, { phone, tablet }]) => ({
      member: { role, scopeDigest: memberScope },
      registration: { ...(await register("member", name)), bindingDigest },
      devices: [phone.saved, tablet.saved],
      pending: null,
    })),
  );
  const trust = await advance(undefined, binding, [
    { registration: { ...owner, bindingDigest }, devices: [ownerDevice.saved], pending: null },
    ...members,
  ]);
  trust.publicBinding = publicBinding;
  trust.invites = [
    {
      kind: "member",
      inviteId: "carol-invite",
      label: "carol@example.test",
      role,
      audience: { kind: "email", value: "carol@example.test" },
      expiresAtMs: Date.now() + 60_000,
      secret: "secret",
    },
  ];
  const serverKey = formatIrohEndpointKey(randomBytes(32));
  const current = await prepareGrantSnapshot(
    { ...publicBinding, bindingDigest },
    publicationListing(trust.subjects, [], ownerScope, trust.revision, serverKey).inventory,
  );
  trust.delivery = {
    accepted: {
      serverKey,
      checkpoint: {
        ...vector.checkpoint,
        bindingDigest,
        grantDigest: current.grantDigest,
        projectionDigest: "projection",
      },
      route: { revision: 1, bindingDigest, routeDigest: "route" },
    },
    pending: null,
  };
  await writeStoredClaw({
    ...emptyRecord(clawId),
    hostname: initial.hostname,
    client_trust: trust,
  });
  const run = Symbol("run");
  const instance = Symbol("instance");
  const authority = createOpenClawIdAuthority(
    {
      read: readStoredClaw,
      write: writeStoredClaw,
      clientRecovery: {
        exclusiveRegistration: { run, current: () => ({ run, instance, clawId, bindingDigest }) },
        authenticatedAccount: () => null,
        approvedRegistration: () => null,
        liveGrant: () => null,
        notifyOwners: async () => false,
      },
    },
    () => true,
  );
  await authority.load();
  const live = {
    reset: { available: () => true },
    membership: authority.liveMembership,
    approvals: createMembershipApprovals(() => authority.current()?.client_trust),
  };
  const context = {
    ...createContext([], () => config),
    openclawIdService: {
      liveAuthority: async () => live,
      describeMemberActivity: () => {
        throw new Error("Members must not trigger an activity read");
      },
    } as unknown as OpenClawIdService,
  };
  const { peerKey } = people.alice.phone.saved;
  const principal = authority.currentV2Peer(peerKey)!;
  guardBrowserChannel(principal, () => true);
  const scopes = [...MEMBER_ROLE_PRESETS[role].scopes];
  const call = async (params: Record<string, unknown>) => {
    expect(authorizeOperatorScopesForMethod(method, scopes, params).allowed).toBe(true);
    const respond = vi.fn();
    await openclawIdHandlers[method]!({
      req: { id: "request", type: "req", method, params },
      params,
      client: {
        connect: gatewayConnect(scopes),
        internal: { openclawIdPeerKey: peerKey, openclawIdPrincipal: principal },
      },
      isWebchatConnect: () => false,
      respond,
      context,
    });
    const [ok, payload] = respond.mock.calls[0]!;
    return { ok, payload };
  };
  /** Signs the change on Alice's phone, as the page does. */
  const change = async (op: Record<string, unknown>) => {
    const { revision, digest } = authority.current()!.client_trust!;
    const params = { ...op, revision, digest };
    const prepared = await call({ action: "prepare", method, params });
    if (!prepared.ok) {
      return prepared;
    }
    const { statement } = prepared.payload;
    const proof = await people.alice.phone.signer.sign({
      clawId,
      generation,
      role: "member",
      purpose: "statement",
      payload: utf8("openclaw/membership-mutation/v2\0" + canonicalize(statement)),
    });
    return call({
      ...params,
      authorization: { operationId: statement.operationId, device: proof },
    });
  };
  const subject = (name: string) =>
    authority.current()!.client_trust!.subjects.find((s) => s.registration.accountId === name);
  return { call, change, people, subject, trust: () => authority.current()!.client_trust! };
}

for (const role of Object.keys(MEMBER_ROLE_PRESETS) as Role[]) {
  it(`lets a member with the ${role} role manage only their own devices and kit`, async ({
    state,
  }) => {
    state.applyEnv();
    const { call, change, people, subject, trust } = await fixture(role);
    const { ok, payload } = await call({ action: "list" });
    expect(ok).toBe(true);
    expect(payload).toMatchObject({
      role: "member",
      accountId: "alice",
      members: [
        { accountId: "alice", devices: [{ label: "Alice phone" }, { label: "Alice tablet" }] },
      ],
      nodes: [],
      invites: [],
      existingProfiles: [],
      recoveryUses: [],
    });
    expect(payload.members).toHaveLength(1);
    expect(payload).not.toHaveProperty("ownerDevices");
    expect(payload.roles).toBeUndefined();
    for (const hidden of ["bob", "Bob", "carol", "Owner laptop", people.bob.phone.saved.peerKey]) {
      expect(JSON.stringify(payload)).not.toContain(hidden);
    }

    const before = trust();
    const bobsPhone = people.bob.phone.saved.peerKey;
    for (const op of [
      { action: "removeDevice", peerKey: bobsPhone },
      { action: "removeMember", accountId: "bob" },
      { action: "removeMember", accountId: "alice" },
      { action: "clearMemberKit", accountId: "bob" },
      { action: "setRole", accountId: "alice", role: "admin" },
      { action: "revokeInvite", inviteId: "carol-invite" },
      { action: "inviteNode", label: "Builder", expiresAtMs: Date.now() + 60_000 },
    ]) {
      expect((await change(op)).ok, op.action).toBe(false);
    }
    expect(trust()).toBe(before);

    const recoveryKey = bytesToBase64url((await nativeMlDsa87.generate()).publicKey);
    expect((await change({ action: "setRecoveryKey", recoveryKey })).ok).toBe(true);
    expect(subject("alice")?.registration.recoveryKey).toBe(recoveryKey);
    expect((await change({ action: "setRecoveryKey", recoveryKey: null })).ok).toBe(true);
    expect(subject("alice")?.registration.recoveryKey).toBeFalsy();
    const { peerKey } = people.alice.tablet.saved;
    expect((await change({ action: "removeDevice", peerKey })).ok).toBe(true);
    expect(subject("alice")?.devices.map((d) => d.label)).toEqual(["Alice phone"]);
    expect(subject("bob")).toEqual(before.subjects.find((s) => s.registration.accountId === "bob"));
  });
}

it("lets every default role reach device approval, and a role without access reach nothing", () => {
  for (const name of [
    method,
    "openclawId.enrollment.pending",
    "openclawId.enrollment.approve",
    "openclawId.status",
  ]) {
    for (const { scopes } of Object.values(MEMBER_ROLE_PRESETS)) {
      expect(authorizeOperatorScopesForMethod(name, scopes, {}).allowed, name).toBe(true);
    }
    expect(authorizeOperatorScopesForMethod(name, [], {}).allowed, name).toBe(false);
  }
});
