import { expect, onTestFinished, vi } from "vitest";
import vector from "../../../packages/openclaw-id-protocol/fixtures/v2/grant-publication.json" with { type: "json" };
import {
  bytesToBase64url,
  clientRecoveryEnrollmentForRequest,
  clientRecoveryPublicKey,
  createBrowserDevice,
  formatIrohEndpointKey,
  issueClientRecoveryKit,
  memberScopeDigest,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  nodeKeyId,
  nodeScopeDigest,
  prepareClawBinding,
  prepareGrantSnapshot,
  proveClientRecoveryEnrollment,
  proveDeviceEnrollment,
  randomBytes,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { createOpenClawIdAuthority } from "./authority.js";
import { clawOriginOfRecord } from "./claw-origin.js";
import { emptyRecord, readStoredClaw, writeStoredClaw } from "./claw-store.js";
import { advance } from "./client-recovery-operations.js";
import type { V2Node } from "./client-trust.js";
import { createDeviceEnrollment } from "./device-enrollment.js";
import { expireLivePeers } from "./live-activity.js";
import {
  ownerScopeDigest,
  publicationListing,
  validateLiveTrust,
} from "./live-authority-inventory.js";
import type { MembershipActor } from "./live-membership.js";

const it = stateTest("openclaw-id-owner-devices");

async function fixture(withMember = false) {
  const initial = { ...vector.request.initial, role: "owner" as const };
  const { accountId, role, clawId, generation, rootPin } = initial;
  const scopeDigest = await ownerScopeDigest();
  const grant = { role, accountId, grantId: "owner-grant", scopeDigest };
  const identity = { role, accountId, clawId, generation, rootPin };
  const kit = await issueClientRecoveryKit(identity);
  const registration = {
    role,
    accountId,
    grantId: grant.grantId,
    clawId,
    generation,
    rootPin,
    recoveryKey: await clientRecoveryPublicKey(kit, identity, nativeRecoveryMlDsa87),
    bindingDigest: null,
  };
  const { grantDigest } = await prepareGrantSnapshot(
    { ...initial, bindingDigest: null },
    {
      subjects: [{ grant, registration, devices: [] }],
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
  const peer = () => formatIrohEndpointKey(randomBytes(32));
  const device = (label: string, approvedBy?: string) => ({
    label,
    approvedBy: approvedBy ?? "kit",
    peerKey: peer(),
    operationId: label,
    enrolledAtMs: 1000,
    keys: {
      ed25519: bytesToBase64url(randomBytes(32)),
      mlDsa87: bytesToBase64url(randomBytes(2592)),
    },
    scopeDigest,
  });
  const memberIdentity = { ...identity, role: "member" as const, accountId: "alice" };
  const memberKit = await issueClientRecoveryKit(memberIdentity);
  const memberGrant = {
    role: memberIdentity.role,
    accountId: memberIdentity.accountId,
    grantId: "alice-grant",
    scopeDigest: await memberScopeDigest("reader"),
  };
  const memberDevice = (label: string, approvedBy?: string) => ({
    ...device(label, approvedBy),
    scopeDigest: memberGrant.scopeDigest,
  });
  const m1 = memberDevice("M1", "owner");
  const m2 = memberDevice("M2", m1.peerKey);
  const m3 = memberDevice("M3", m2.peerKey);
  const m4 = memberDevice("M4", "owner");
  const a = device("A");
  const b = device("B", a.peerKey);
  const c = device("C", b.peerKey);
  const d = device("D");
  const node = async (nodeId: string, parentPeerKey?: string): Promise<V2Node> => {
    const { keys, peerKey, enrolledAtMs, operationId } = device(nodeId);
    const description = {
      display_name: nodeId,
      platform: "linux",
      commands: ["system.which"],
      caps: [],
    };
    return {
      nodeId,
      grantId: nodeId,
      keys,
      peerKey,
      enrolledAtMs,
      operationId,
      description,
      ...(parentPeerKey ? { parentPeerKey } : {}),
      keyId: await nodeKeyId(keys),
      scopeDigest: await nodeScopeDigest(description),
    };
  };
  const trust = await advance(
    undefined,
    binding,
    [
      { registration: { ...registration, bindingDigest }, devices: [a, c, b, d], pending: null },
      ...(withMember
        ? [
            {
              member: { role: "reader", scopeDigest: memberGrant.scopeDigest },
              registration: {
                ...memberIdentity,
                grantId: memberGrant.grantId,
                recoveryKey: await clientRecoveryPublicKey(
                  memberKit,
                  memberIdentity,
                  nativeRecoveryMlDsa87,
                ),
                bindingDigest,
              },
              devices: [m1, m2, m3, m4],
              pending: null,
            },
          ]
        : []),
    ],
    [
      await node("tools", a.peerKey),
      await node("child", c.peerKey),
      await node("other", d.peerKey),
      await node("standalone"),
    ],
  );
  trust.publicBinding = publicBinding;
  const current = await prepareGrantSnapshot(
    { ...publicBinding, bindingDigest },
    publicationListing(trust.subjects, trust.nodes!, scopeDigest, trust.revision, peer()).inventory,
  );
  trust.delivery = {
    accepted: {
      serverKey: peer(),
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
  trust.invites = [b, d].map(({ peerKey, label }) => ({
    kind: "node",
    parentPeerKey: peerKey,
    inviteId: label,
    label,
    expiresAtMs: Date.now() + 60_000,
    secret: "secret",
  }));
  await writeStoredClaw({
    ...emptyRecord(clawId),
    hostname: initial.hostname,
    client_trust: trust,
  });
  let account: string = accountId;
  const run = Symbol("run");
  const instance = Symbol("instance");
  const open = () =>
    createOpenClawIdAuthority(
      {
        read: readStoredClaw,
        write: writeStoredClaw,
        clientRecovery: {
          exclusiveRegistration: { run, current: () => ({ run, instance, clawId, bindingDigest }) },
          authenticatedAccount: () => account,
          approvedRegistration: () => null,
          liveGrant: (_, id) => (id === accountId ? grant : memberGrant),
          notifyOwners: async () => false,
        },
      },
      () => true,
    );
  const authority = open();
  const api = authority.liveMembership;
  const list = (actor: MembershipActor) => api.list(actor, () => {});
  const remove = (actor: MembershipActor, peerKey: string, head = trust) =>
    api.mutate(
      actor,
      { action: "removeDevice", peerKey, revision: head.revision, digest: head.digest },
      () => {},
    );
  return {
    a,
    b,
    c,
    d,
    m1,
    m2,
    m3,
    m4,
    memberIdentity,
    memberKit,
    asMember: () => {
      account = memberIdentity.accountId;
    },
    change: async (actor: MembershipActor, op: Record<string, unknown>) => {
      const { revision, digest } = authority.current()!.client_trust!;
      return api.mutate(actor, { ...op, revision, digest }, () => {});
    },
    kit,
    list,
    remove,
    authority,
    accountId,
    read: async () => (await open().load())!.client_trust!,
  };
}

it("limits owner device inventory to owners and protects the current approval chain", async ({
  state,
}) => {
  state.applyEnv();
  const { a, b, c, d, list, remove } = await fixture();
  const actor = { kind: "owner" as const, peerKey: c.peerKey };
  const member = { kind: "member" as const, accountId: "member", peerKey: "member-peer" };
  expect(await list(member)).not.toHaveProperty("ownerDevices");
  await expect(remove(member, d.peerKey)).rejects.toThrow();
  expect(await list(actor)).toMatchObject({
    ownerDevices: [
      { label: "A", removable: false },
      { label: "C", removable: false, approvedByPeerKey: b.peerKey },
      { label: "B", removable: false },
      { label: "D", removable: true },
    ],
  });
  for (const device of [a, b, c]) {
    await expect(remove(actor, device.peerKey)).rejects.toThrow(/different device/);
  }
});

it("removes descendants, their accessories and invites together, retaining independent grants and the last owner", async ({
  state,
}) => {
  state.applyEnv();
  const { a, d, list, remove, read } = await fixture();
  const actor = { kind: "owner" as const, peerKey: d.peerKey };
  await expect(remove(actor, a.peerKey)).resolves.toEqual({ ok: true });
  const next = await read();
  await validateLiveTrust(next, await ownerScopeDigest());
  expect(next.subjects[0]?.devices).toEqual([d]);
  expect(next.nodes?.map((n) => n.nodeId)).toEqual(["other", "standalone"]);
  expect(next.invites?.map((i) => i.inviteId)).toEqual(["D"]);
  const local = { kind: "owner" as const };
  expect(await list(local)).toMatchObject({ ownerDevices: [{ label: "D", removable: false }] });
  await expect(remove(local, d.peerKey)).rejects.toThrow(/Membership changed/);
  await expect(remove(local, d.peerKey, next)).rejects.toThrow(/last owner device/);
});

it("expires only the idle approver and its tools, keeping the devices it approved", async ({
  state,
}) => {
  state.applyEnv();
  const { b, c, d, read } = await fixture();
  const activity = Object.fromEntries([b, c, d].map(({ peerKey }) => [peerKey, 5000]));
  const windows = { ownerDeviceSeconds: 4000, memberPeerKeySeconds: 4000, nodeSeconds: 9000 };
  const next = await expireLivePeers({ ...(await read()), activity }, windows, 5000);
  expect(next?.subjects[0]?.devices).toEqual([c, b, d]);
  expect(next?.nodes?.map((n) => n.nodeId)).toEqual(["child", "other", "standalone"]);
  expect(next?.invites?.map((i) => i.inviteId)).toEqual(["B", "D"]);
});

it("keeps the claw's address when an idle device expires", async ({ state }) => {
  state.applyEnv();
  const { authority, a, b, c, d } = await fixture();
  await authority.load();
  const address = clawOriginOfRecord(authority.current());
  expect(address).toMatch(/^https:/);
  const hour = 60 * 60;
  onTestFinished(() => void vi.useRealTimers());
  vi.setSystemTime(Date.now() + 3 * hour * 1000);
  for (const { peerKey } of [b, c, d]) {
    await authority.recordSeen(peerKey);
  }
  await authority.dropInactive({ ownerDeviceSeconds: 2 * hour, nodeSeconds: 9 * hour });
  const { subjects, delivery, revision } = authority.current()!.client_trust!;
  expect(subjects[0]!.devices).not.toContainEqual(a);
  expect(delivery!.accepted!.checkpoint.membershipRevision).toBeLessThan(revision);
  expect(clawOriginOfRecord(authority.current())).toBe(address);
});

it("records the approving owner peer on a new device and revokes it with that peer", async ({
  state,
}) => {
  state.applyEnv();
  const { authority, accountId, a, d, read, remove } = await fixture();
  await authority.load();
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  const peerKey = formatIrohEndpointKey(randomBytes(32));
  const item = {
    requestId: "second",
    accountId,
    keys: signer.keys,
    peerKey,
    method: "approval" as const,
  };
  const trust = () => authority.current()?.client_trust;
  const enrollment = createDeviceEnrollment({
    holder: () => "holder",
    account: () => {},
    signer: () => ({
      gatewayKey: "key",
      gatewayKeyId: "id",
      sign: async () => new Uint8Array(4627),
    }),
    trust,
    recovery: authority.clientRecovery,
    notify: () => {},
    relay: {
      listEnrollments: async () => [item],
      postChallenge: async () => {},
      readProof: async () => proveDeviceEnrollment(trust()!.subjects[0]!.pending!, signer),
      postResult: async () => {},
    },
  });
  const signal = new AbortController().signal;
  await enrollment.serve(signal);
  const { operationId, code } = enrollment.pending()!;
  await authority.recordSeen(a.peerKey, "Mac");
  const approver = { kind: "owner" as const, peerKey: a.peerKey };
  const [approved] = await Promise.all([
    enrollment.approve(operationId, code, () => {}, signal, approver),
    authority.recordSeen(d.peerKey, "iPhone"),
  ]);
  expect(approved).toEqual({ ok: true });
  const enrolled = await read();
  expect(enrolled.deviceKinds).toEqual({ [a.peerKey]: "Mac", [d.peerKey]: "iPhone" });
  expect(enrolled.subjects[0]?.devices.at(-1)).toMatchObject({ peerKey, approvedBy: a.peerKey });
  await remove({ kind: "owner", peerKey: d.peerKey }, a.peerKey, enrolled);
  expect((await read()).subjects[0]?.devices).toEqual([d]);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type PeerKey = Fixture["a"]["peerKey"];

async function kitRequest({ authority }: Fixture, kit: string, peerKey: PeerKey) {
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  const connection = {};
  const request = (await authority.clientRecovery.prepare(connection, signer.keys, {
    method: "kit",
    peerKey,
  }))!;
  const proof = await proveClientRecoveryEnrollment(
    kit,
    await clientRecoveryEnrollmentForRequest(request),
    signer,
    nativeRecoveryMlDsa87,
  );
  return {
    keys: signer.keys,
    complete: () => authority.clientRecovery.complete(connection, request.operationId, proof),
  };
}

/** Replaces a browser's keys with a kit, then approves another browser from it. */
async function replaceThenApprove(
  f: Fixture,
  kit: string,
  replaced: { peerKey: PeerKey; approvedBy: string },
  memberAccountId?: string,
) {
  const attempt = await kitRequest(f, kit, replaced.peerKey);
  expect(await attempt.complete()).toBe(true);
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  const peerKey = formatIrohEndpointKey(randomBytes(32));
  const recovery = f.authority.clientRecovery;
  const connection = {};
  const request = (await recovery.prepare(connection, signer.keys, {
    method: "approval",
    peerKey,
  }))!;
  const proof = await proveDeviceEnrollment(request, signer);
  expect(
    await recovery.complete(connection, request.operationId, proof, {
      request,
      assertCurrent: () => {},
      approvedBy: replaced.peerKey,
      ...(memberAccountId ? { memberAccountId } : {}),
    }),
  ).toBe(true);
  const { devices } = f.authority
    .current()!
    .client_trust!.subjects.find((s) => s.devices.some((d) => d.peerKey === peerKey))!;
  expect(devices.find((d) => d.peerKey === replaced.peerKey)).toMatchObject({
    keys: attempt.keys,
    approvedBy: replaced.approvedBy,
  });
  expect(devices.at(-1)).toMatchObject({ peerKey, approvedBy: replaced.peerKey });
}

const owner = { kind: "owner" as const };

for (const [name, replace, target] of [
  ["the replaced browser", "b", "b"],
  ["the device that approved the replaced browser", "b", "a"],
  ["a replaced browser with its own tools", "a", "a"],
] as const) {
  it(`removes everything that depends on ${name}`, async ({ state }) => {
    state.applyEnv();
    const f = await fixture();
    const { a, b, c, d } = f;
    const before = (await f.authority.load())!.client_trust!;
    await replaceThenApprove(f, f.kit, f[replace]);
    const replaced = f.authority.current()!.client_trust!;
    expect(replaced.nodes).toEqual(before.nodes);
    expect(replaced.invites).toEqual(before.invites);
    expect(await f.list({ ...owner, peerKey: c.peerKey })).toMatchObject({
      ownerDevices: [
        { label: "A", removable: false },
        { label: "C", removable: false, approvedByPeerKey: b.peerKey },
        { label: "B", removable: false, approvedByPeerKey: a.peerKey },
        { label: "D", removable: true },
        { approvedByPeerKey: f[replace].peerKey },
      ],
    });
    await expect(
      f.remove({ ...owner, peerKey: c.peerKey }, f[target].peerKey, replaced),
    ).rejects.toThrow(/different device/);

    // Removal also ends a replacement that is still in progress.
    const late = await kitRequest(f, f.kit, b.peerKey);
    await f.change(
      { ...owner, peerKey: d.peerKey },
      {
        action: "removeDevice",
        peerKey: f[target].peerKey,
      },
    );
    expect(await late.complete()).toBe(false);
    const next = await f.read();
    expect(next.subjects[0]?.devices).toEqual(target === "a" ? [d] : [a, d]);
    expect(next.nodes?.map((n) => n.nodeId)).toEqual([
      ...(target === "a" ? [] : ["tools"]),
      "other",
      "standalone",
    ]);
    expect(next.invites?.map((i) => i.inviteId)).toEqual(["D"]);

    // The kit still works after a removal, but adds a device with no ties to the removed one.
    expect(await (await kitRequest(f, f.kit, b.peerKey)).complete()).toBe(true);
    expect((await f.read()).subjects[0]?.devices.at(-1)).toMatchObject({
      peerKey: b.peerKey,
      approvedBy: "kit",
    });
  });
}

async function memberFixture() {
  setRuntimeConfigSnapshot({
    gateway: {
      roles: {
        definitions: {
          reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
        },
      },
    },
  });
  onTestFinished(() => clearRuntimeConfigSnapshot());
  const f = await fixture(true);
  await f.authority.load();
  f.asMember();
  await replaceThenApprove(f, f.memberKit, f.m2, "alice");
  const member = () =>
    f.authority.current()!.client_trust!.subjects.find((s) => s.registration.role === "member");
  const refusal = async () => {
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    return f.authority.clientRecovery.decide({}, signer.keys, {
      method: "kit",
      peerKey: f.m2.peerKey,
    });
  };
  return { ...f, member, refusal };
}

for (const [name, actor, op] of [
  ["the member removes the replaced browser", "member", "m2"],
  ["the owner removes the replaced browser", "owner", "m2"],
  ["the owner removes the device that approved it", "owner", "m1"],
  ["the owner removes the member", "owner", "member"],
] as const) {
  it(`ends a replaced member browser's access when ${name}`, async ({ state }) => {
    state.applyEnv();
    const f = await memberFixture();
    const before = f.authority.current()!.client_trust!;
    const late = await kitRequest(f, f.memberKit, f.m2.peerKey);
    await f.change(
      actor === "owner" ? owner : { kind: "member", accountId: "alice", peerKey: f.m4.peerKey },
      op === "member"
        ? { action: "removeMember", accountId: "alice" }
        : { action: "removeDevice", peerKey: f[op].peerKey },
    );
    expect(await late.complete()).toBe(false);
    const next = await f.read();
    expect(next.subjects[1]?.devices).toEqual(
      op === "member" ? undefined : op === "m1" ? [f.m4] : [f.m1, f.m4],
    );
    expect(next.subjects[0]?.devices).toEqual(before.subjects[0]?.devices);
    expect(next.nodes).toEqual(before.nodes);
    if (op === "member") {
      expect(await f.refusal()).toEqual({ refusal: "not_available" });
    }
  });
}

it("stops a member's old kit once it is cleared or replaced, keeping the browser it set up", async ({
  state,
}) => {
  state.applyEnv();
  const f = await memberFixture();
  const { devices } = f.member()!;
  const alice = { kind: "member" as const, accountId: "alice", peerKey: f.m4.peerKey };
  const next = await issueClientRecoveryKit(f.memberIdentity);
  const recoveryKey = await clientRecoveryPublicKey(next, f.memberIdentity, nativeRecoveryMlDsa87);
  const duringReplace = await kitRequest(f, f.memberKit, f.m2.peerKey);
  await f.change(alice, { action: "setRecoveryKey", recoveryKey });
  expect(await duringReplace.complete()).toBe(false);
  await expect(kitRequest(f, f.memberKit, f.m2.peerKey)).rejects.toThrow(/does not match/);
  expect(f.member()?.devices).toEqual(devices);
  const duringClear = await kitRequest(f, next, f.m2.peerKey);
  await f.change(owner, { action: "clearMemberKit", accountId: "alice" });
  expect(await duringClear.complete()).toBe(false);
  expect(await f.refusal()).toEqual({ refusal: "no_recovery_kit" });
  expect(f.member()?.devices).toEqual(devices);
});

it("saves a device's kind when it connects, without changing membership, until it is removed", async ({
  state,
}) => {
  state.applyEnv();
  const { authority, a, d, read, remove } = await fixture();
  await authority.load();
  const before = await read();
  await authority.recordSeen(d.peerKey);
  await authority.recordSeen(d.peerKey, "iPhone");
  await authority.recordSeen(a.peerKey, "Mac");
  await authority.recordSeen("unknown", "iPad");
  const saved = await read();
  expect(saved.deviceKinds).toEqual({ [d.peerKey]: "iPhone", [a.peerKey]: "Mac" });
  expect([saved.revision, saved.digest]).toEqual([before.revision, before.digest]);
  await remove({ kind: "owner", peerKey: a.peerKey }, d.peerKey);
  expect((await read()).deviceKinds).toEqual({ [a.peerKey]: "Mac" });
});
