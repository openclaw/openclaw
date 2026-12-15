import { expect, vi } from "vitest";
import {
  bytesToBase64url,
  clientRecoveryEnrollmentForRequest,
  clientRecoveryPublicKey,
  createBrowserDevice,
  issueClientRecoveryKit,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  proveClientRecoveryEnrollment,
  type ClientRecoveryContext,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import * as stateWriter from "../../state/openclaw-state-worker-store.js";
import { createOpenClawIdAuthority } from "./authority.js";
import { readStoredClaw, writeStoredClaw } from "./claw-store.js";
import type { ClientRecoveryTrustSource } from "./client-recovery-operations.js";

const it = stateTest("openclaw-id-client-recovery");
const digest = (n: number) => bytesToBase64url(new Uint8Array(32).fill(n));
async function provision(role: ClientRecoveryContext["role"], generation = 1) {
  const identity = {
    role,
    accountId: role,
    generation: `g${generation}`,
    rootPin: digest(generation),
    clawId: "claw",
  };
  const kit = await issueClientRecoveryKit(identity);
  const registration = {
    ...identity,
    bindingDigest: digest(generation + 2),
    grantId: `${role}-${generation}`,
    recoveryKey: await clientRecoveryPublicKey(kit, identity, nativeRecoveryMlDsa87),
  };
  const grant = { role, accountId: role, grantId: registration.grantId, scopeDigest: digest(10) };
  return { kit, registration, grant };
}

async function setup() {
  const owner = await provision("owner");
  const member = await provision("member");
  const connection = {};
  let account = owner;
  const source: ClientRecoveryTrustSource = {
    authenticatedAccount: (caller) =>
      caller === connection ? account.registration.accountId : null,
    approvedRegistration: (id) =>
      id === account.registration.accountId ? account.registration : null,
    liveGrant: () => account.grant,
    approvedReset: () => null,
    publishedReset: () => false,
    notifyOwners: async () => false,
  };
  const store = { read: readStoredClaw, write: writeStoredClaw, clientRecovery: source };
  const open = async () => {
    const authority = createOpenClawIdAuthority(store);
    await authority.load();
    return authority;
  };
  const authority = await open();
  const recovery = authority.clientRecovery;
  expect(await recovery.register("member")).toBe(false);
  expect(await recovery.register("owner")).toBe(true);
  async function request() {
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    expect(await recovery.prepare({}, signer.keys)).toBeNull();
    const pending = await recovery.prepare(connection, signer.keys);
    if (!pending) {
      throw new Error("expected a request");
    }
    const proof = await proveClientRecoveryEnrollment(
      account.kit,
      await clientRecoveryEnrollmentForRequest(pending),
      signer,
      nativeRecoveryMlDsa87,
    );
    return { pending, proof };
  }
  return {
    connection,
    source,
    owner,
    member,
    open,
    authority,
    recovery,
    request,
    asMember: () => {
      account = member;
    },
  };
}

it("reopens a pending member request and atomically installs one pair and owner notice", async ({
  state,
}) => {
  state.applyEnv();
  const { source, connection, member, open, asMember, recovery, request } = await setup();
  asMember();
  expect(await recovery.register("member")).toBe(true);
  const { pending, proof } = await request();
  await closeOpenClawStateDatabaseAsync();
  const reopened = await open();
  const changed = vi.fn();
  reopened.onPeopleChanged(changed);
  const complete = () => reopened.clientRecovery.complete(connection, pending.operationId, proof);
  expect(await reopened.clientRecovery.complete({}, pending.operationId, proof)).toBe(false);
  expect(
    await reopened.clientRecovery.complete(connection, pending.operationId, proof.device),
  ).toBe(false);
  const grant = { ...member.grant };
  member.grant.grantId = "rejoined";
  expect(await complete()).toBe(false);
  member.grant = grant;
  expect(await Promise.all([complete(), complete()])).toEqual([true, false]);
  expect(changed).toHaveBeenCalledTimes(1);
  await closeOpenClawStateDatabaseAsync();
  const restored = await open();
  expect(await restored.clientRecovery.complete(connection, pending.operationId, proof)).toBe(
    false,
  );
  expect(await restored.clientRecovery.prepare(connection, pending.keys)).toBeNull();
  const record = restored.current();
  expect(record?.authority).toBeNull();
  expect(record?.client_trust?.subjects[1]).toMatchObject({
    registration: member.registration,
    pending: null,
    devices: [
      { keys: pending.keys, scopeDigest: pending.scopeDigest, operationId: pending.operationId },
    ],
  });
  expect(record?.client_trust?.notices).toEqual([
    { type: "notify_owners", event: "kit_used", ref: pending.operationId },
  ]);
  expect(JSON.stringify(record)).not.toContain("secret");
  await restored.clientRecovery.deliverOwnerNotices();
  expect(restored.current()?.client_trust?.notices).toHaveLength(1);
  const notify = vi.fn(async () => true);
  source.notifyOwners = notify;
  await restored.clientRecovery.deliverOwnerNotices();
  expect(notify).toHaveBeenCalledWith("claw", {
    type: "notify_owners",
    event: "kit_used",
    ref: pending.operationId,
  });
  expect((await readStoredClaw())?.client_trust?.notices).toEqual([]);
});

it("keeps a committed reset closed across restart until exact successor publication", async ({
  state,
}) => {
  state.applyEnv();
  const { source, connection, owner, open, recovery, request, authority } = await setup();
  const first = await request();
  expect(await recovery.complete(connection, first.pending.operationId, first.proof)).toBe(true);
  const { pending, proof } = await request();
  const next = await provision("owner", 2);
  const trust = authority.current()!.client_trust!;
  const reset = {
    operationId: "reset-1",
    predecessor: trust.binding,
    predecessorRevision: trust.revision,
    predecessorDigest: trust.digest,
    successor: next.registration,
  };
  source.approvedReset = () => ({ ...reset, predecessorRevision: 0 });
  expect(await recovery.commitReset()).toBe(false);
  source.approvedReset = () => reset;
  expect(await recovery.commitReset()).toBe(true);
  await closeOpenClawStateDatabaseAsync();
  const reopened = await open();
  const api = reopened.clientRecovery;
  expect(api.status()).toMatchObject({ generation: "g2", pendingResetOperationId: "reset-1" });
  expect(reopened.current()?.client_trust?.pendingReset).toMatchObject({
    predecessor: trust.binding,
    predecessorDigest: trust.digest,
    predecessorRevision: trust.revision,
  });
  expect(reopened.current()?.client_trust?.subjects).toEqual([
    { registration: next.registration, pending: null, devices: [] },
  ]);
  expect(await api.complete(connection, pending.operationId, proof)).toBe(false);
  expect(await api.commitReset()).toBe(false);
  expect(await api.confirmPublication()).toBe(false);
  owner.grant = next.grant;
  expect(await api.prepare(connection, pending.keys)).toBeNull();
  source.publishedReset = (id, binding) =>
    id === reset.operationId && binding.bindingDigest === next.registration.bindingDigest;
  expect(await api.confirmPublication()).toBe(true);
  await closeOpenClawStateDatabaseAsync();
  const published = (await open()).clientRecovery;
  expect(published.status()?.pendingResetOperationId).toBeUndefined();
  expect(await published.complete(connection, pending.operationId, proof)).toBe(false);
  expect(await published.prepare(connection, pending.keys)).toMatchObject({
    generation: "g2",
    recoveryKey: next.registration.recoveryKey,
  });
});

it("keeps the pending request and installs no device or notice on grant loss at writer admission", async ({
  state,
}) => {
  state.applyEnv();
  const { source, connection, recovery, request } = await setup();
  const { pending, proof } = await request();
  const before = await readStoredClaw();
  const dispatch = sqliteWorkerOwnerProbe.command(stateWriter, async (command, args, scope) => {
    if (command.type === "pluginState.replace") {
      source.liveGrant = () => null;
    }
    return scope.execute(command, args);
  });
  try {
    await expect(recovery.complete(connection, pending.operationId, proof)).rejects.toThrow();
    expect(await readStoredClaw()).toEqual(before);
  } finally {
    dispatch.mockRestore();
  }
});

it("replaces only a rejoined member's independently approved grant and key", async ({ state }) => {
  state.applyEnv();
  const { connection, member, asMember, recovery, request, open } = await setup();
  asMember();
  expect(await recovery.register("member")).toBe(true);
  const first = await request();
  expect(await recovery.complete(connection, first.pending.operationId, first.proof)).toBe(true);
  const { pending, proof } = await request();
  const fresh = await provision("member");
  member.registration.grantId = "rejoined";
  member.grant.grantId = "rejoined";
  expect(await recovery.register("member")).toBe(false);
  member.registration.recoveryKey = fresh.registration.recoveryKey;
  member.grant.grantId = "different";
  expect(await recovery.register("member")).toBe(false);
  member.grant.grantId = "rejoined";
  expect(await recovery.register("member")).toBe(true);
  await closeOpenClawStateDatabaseAsync();
  const restored = await open();
  expect(restored.current()?.client_trust?.subjects[1]).toEqual({
    registration: member.registration,
    devices: [],
    pending: null,
  });
  expect(await restored.clientRecovery.complete(connection, pending.operationId, proof)).toBe(
    false,
  );
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  expect(await restored.clientRecovery.prepare(connection, signer.keys)).toMatchObject({
    grantId: "rejoined",
    recoveryKey: fresh.registration.recoveryKey,
  });
});
