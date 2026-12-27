import { expect } from "vitest";
import vector from "../../../packages/openclaw-id-protocol/fixtures/v2/grant-publication.json" with { type: "json" };
import {
  bytesToBase64url,
  clientRecoveryEnrollmentForRequest,
  clientRecoveryPublicKey,
  createBrowserDevice,
  formatIrohEndpointKey,
  issueClientRecoveryKit,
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
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { createOpenClawIdAuthority } from "./authority.js";
import { emptyRecord, readStoredClaw, writeStoredClaw } from "./claw-store.js";
import { advance } from "./client-recovery-operations.js";
import type { V2Node } from "./client-trust.js";
import { createDeviceEnrollment } from "./device-enrollment.js";
import {
  ownerScopeDigest,
  publicationListing,
  validateLiveTrust,
} from "./live-authority-inventory.js";
import type { MembershipActor } from "./live-membership.js";

const it = stateTest("openclaw-id-owner-devices");

async function fixture() {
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
    [{ registration: { ...registration, bindingDigest }, devices: [a, c, b, d], pending: null }],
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
  const run = Symbol("run");
  const instance = Symbol("instance");
  const open = () =>
    createOpenClawIdAuthority(
      {
        read: readStoredClaw,
        write: writeStoredClaw,
        clientRecovery: {
          exclusiveRegistration: { run, current: () => ({ run, instance, clawId, bindingDigest }) },
          authenticatedAccount: () => accountId,
          approvedRegistration: () => null,
          liveGrant: () => grant,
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
  expect(
    await enrollment.approve(operationId, code, () => {}, signal, {
      kind: "owner",
      peerKey: a.peerKey,
    }),
  ).toEqual({ ok: true });
  const enrolled = await read();
  expect(enrolled.subjects[0]?.devices.at(-1)).toMatchObject({ peerKey, approvedBy: a.peerKey });
  await remove({ kind: "owner", peerKey: d.peerKey }, a.peerKey, enrolled);
  expect((await read()).subjects[0]?.devices).toEqual([d]);
});

it("still removes a browser with its approver after a recovery kit replaced its keys", async ({
  state,
}) => {
  state.applyEnv();
  const { authority, a, b, c, d, kit, read, remove } = await fixture();
  await authority.load();
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  const connection = {};
  const request = (await authority.clientRecovery.prepare(connection, signer.keys, {
    method: "kit",
    peerKey: b.peerKey,
  }))!;
  const proof = await proveClientRecoveryEnrollment(
    kit,
    await clientRecoveryEnrollmentForRequest(request),
    signer,
    nativeRecoveryMlDsa87,
  );
  expect(await authority.clientRecovery.complete(connection, request.operationId, proof)).toBe(
    true,
  );
  const replaced = await read();
  expect(replaced.subjects[0]?.devices).toEqual([
    a,
    c,
    expect.objectContaining({ peerKey: b.peerKey, keys: signer.keys, approvedBy: a.peerKey }),
    d,
  ]);
  expect(replaced.nodes).toHaveLength(4);
  await remove({ kind: "owner", peerKey: d.peerKey }, a.peerKey, replaced);
  const next = await read();
  expect(next.subjects[0]?.devices).toEqual([d]);
  expect(next.nodes?.map((n) => n.nodeId)).toEqual(["other", "standalone"]);
});
