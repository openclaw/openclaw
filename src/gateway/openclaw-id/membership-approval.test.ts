import { afterEach, expect, it, vi } from "vitest";
import {
  bytesToBase64url,
  canonicalize,
  createBrowserDevice,
  formatIrohEndpointKey,
  nativeMlDsa87,
  randomBytes,
  utf8,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { advance } from "./client-recovery-operations.js";
import { prepareClientRecovery } from "./client-recovery.js";
import type { ClientTrust } from "./client-trust.js";
import { createMembershipApprovals, MembershipApprovalExpired } from "./membership-approval.js";

afterEach(() => vi.useRealTimers());

const digest = () => bytesToBase64url(randomBytes(32));

async function approver() {
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  const peerKey = formatIrohEndpointKey(randomBytes(32));
  const binding = {
    clawId: "example",
    generation: "g1",
    bindingDigest: digest(),
    rootPin: digest(),
  };
  const actor = { kind: "owner" as const, peerKey };
  const trust: ClientTrust = {
    binding,
    revision: 1,
    digest: digest(),
    publicBinding: null,
    subjects: [
      {
        registration: {
          ...binding,
          role: "owner",
          grantId: "first",
          accountId: "alice",
          recoveryKey: digest(),
        },
        devices: [
          {
            keys: signer.keys,
            peerKey,
            scopeDigest: digest(),
            operationId: "first",
            enrolledAtMs: Date.now(),
          },
        ],
        pending: null,
      },
    ],
    notices: [],
  };
  const sign = async (
    approvals: ReturnType<typeof createMembershipApprovals>,
    method: string,
    params: Record<string, unknown>,
  ) => {
    const statement = approvals.prepare(actor, { action: "prepare", method, params });
    const device = await signer.sign({
      clawId: binding.clawId,
      generation: "g1",
      role: "owner",
      purpose: "statement",
      payload: utf8("openclaw/membership-mutation/v2\0" + canonicalize(statement)),
    });
    return { operationId: statement.operationId, device };
  };
  return { actor, binding, peerKey, sign, trust };
}

it("requires a fresh signature for the same waiting device after membership changes", async () => {
  const f = await approver();
  let { trust } = f;
  const scopeDigest = digest();
  const registration = {
    ...f.binding,
    role: "member" as const,
    grantId: "bob",
    accountId: "bob",
    recoveryKey: "",
  };
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  const pending = prepareClientRecovery(
    {
      authenticatedAccountId: "bob",
      binding: f.binding,
      liveGrant: { role: "member", grantId: "bob", accountId: "bob", scopeDigest },
      registration,
      predecessorRevision: trust.revision,
      predecessorDigest: trust.digest,
    },
    signer.keys,
    { peerKey: formatIrohEndpointKey(randomBytes(32)), method: "approval", askOwner: true },
  )!;
  const bob = { registration, member: { role: "reader", scopeDigest }, devices: [], pending };
  trust = { ...trust, subjects: [...trust.subjects, bob] };
  const approvals = createMembershipApprovals(() => trust);
  const method = "openclawId.enrollment.approve";
  const params = { operationId: pending.operationId, code: "ABCD-2345" };
  const stale = await f.sign(approvals, method, params);
  trust = await advance(trust, f.binding, trust.subjects);
  await expect(approvals.consume(f.actor, method, params, stale)).rejects.toThrow();
  const fresh = await f.sign(approvals, method, params);
  (await approvals.consume(f.actor, method, params, fresh)).assertCurrent();
});

it("requires both enrolled signatures for the exact current action, consumes once and rechecks at write admission", async () => {
  const f = await approver();
  const { actor, peerKey } = f;
  let { trust } = f;
  const approvals = createMembershipApprovals(() => trust);
  const method = "openclawId.membership";
  const params = { revision: 1, digest: trust.digest, action: "removeMember", accountId: "bob" };
  const sign = () => f.sign(approvals, method, params);
  const consume = (auth: unknown) => approvals.consume(actor, method, params, auth);
  const signed = await sign();
  trust = { ...trust, activity: { [peerKey]: 3600 } };
  const { assertCurrent: guard, expiresAtMs } = await consume(signed);
  guard();
  vi.useFakeTimers({ toFake: ["Date"], now: expiresAtMs - 1 });
  guard();
  vi.setSystemTime(expiresAtMs);
  expect(guard).toThrow(MembershipApprovalExpired);
  vi.useRealTimers();
  await expect(consume(signed)).rejects.toThrow();
  await expect(
    approvals.consume(actor, method, { ...params, accountId: "carol" }, await sign()),
  ).rejects.toThrow();
  const partial = await sign();
  await expect(
    consume({ ...partial, device: { ed25519: partial.device.ed25519 } }),
  ).rejects.toThrow();
  const other = await sign();
  await expect(consume({ ...other, device: signed.device })).rejects.toThrow();
  const pending = await sign();
  trust = { ...trust, revision: 2 };
  expect(guard).toThrow();
  await expect(consume(pending)).rejects.toThrow();
});
