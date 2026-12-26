import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  bytesToBase64url,
  clientRecoveryEnrollmentForRequest,
  clientRecoveryPublicKey,
  createBrowserDevice,
  issueClientRecoveryKit,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  proveClientRecoveryEnrollment,
  type ClientRecoveryRequest,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import {
  completeClientRecovery,
  prepareClientRecovery,
  type RecoveryAuthority,
} from "./client-recovery.js";

const digest = (n: number) => bytesToBase64url(new Uint8Array(32).fill(n));

afterEach(() => vi.useRealTimers());

async function ceremony(role: "owner" | "member" = "member") {
  const binding = {
    clawId: "claw",
    generation: "g1",
    rootPin: digest(1),
    bindingDigest: digest(2),
  };
  const subject = { role, accountId: "alice", grantId: "grant-1" };
  const identity = { ...binding, ...subject };
  const kit = await issueClientRecoveryKit(identity);
  const authority = {
    authenticatedAccountId: subject.accountId,
    binding,
    liveGrant: { ...subject, scopeDigest: digest(3) },
    registration: {
      ...identity,
      recoveryKey: await clientRecoveryPublicKey(kit, identity, nativeRecoveryMlDsa87),
    },
    predecessorRevision: 1,
    predecessorDigest: digest(4),
  } satisfies RecoveryAuthority;
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  const pending = prepareClientRecovery(authority, signer.keys, {
    peerKey: `iroh:${"1".repeat(64)}`,
    method: "kit",
  });
  if (!pending) {
    throw new Error("no request");
  }
  const expected = await clientRecoveryEnrollmentForRequest({ ...pending, keys: signer.keys });
  const proof = await proveClientRecoveryEnrollment(kit, expected, signer, nativeRecoveryMlDsa87);
  return { authority, pending, proof, expected };
}

it.each(["owner", "member"] as const)(
  "consumes once for the original %s and exact pair",
  async (role) => {
    const { authority, pending, proof } = await ceremony(role);
    const state: { authority: RecoveryAuthority; pending: ClientRecoveryRequest | null } = {
      authority,
      pending,
    };
    const enrolled: ClientRecoveryRequest[] = [];
    const complete = () =>
      completeClientRecovery(state, proof, async (decide) => {
        const enrollment = decide(state);
        if (!enrollment) {
          return false;
        }
        state.pending = null;
        enrolled.push(enrollment);
        return true;
      });
    expect(
      (await Promise.all([complete(), complete()])).toSorted((a, b) => Number(a) - Number(b)),
    ).toEqual([false, true]);
    expect(await complete()).toBe(false);
    expect(enrolled).toEqual([pending]);
  },
);

it.each([
  { method: "approval", askOwner: true, minutes: 30 },
  { method: "approval", askOwner: undefined, minutes: 5 },
  { method: "kit", askOwner: undefined, minutes: 5 },
] as const)(
  "$method requests (askOwner: $askOwner) stay open for $minutes minutes",
  async ({ method, askOwner, minutes }) => {
    const { authority, pending } = await ceremony();
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const request = prepareClientRecovery(authority, pending.keys, {
      peerKey: pending.peerKey,
      method,
      askOwner,
    });
    expect(request?.expiresAtMs).toBe(1_800_000_000_000 + minutes * 60_000);
  },
);

it("binds the complete request in canonical order and rejects extensions", async () => {
  const { pending, expected } = await ceremony();
  const statement = {
    ...pending,
    v: 2,
    kind: "client-recovery-request",
    profile: "Ed25519+ML-DSA-87",
  };
  const json = JSON.stringify(
    statement,
    [...Object.keys(statement), "ed25519", "mlDsa87"].toSorted(),
  );
  expect(expected.requestDigest).toBe(
    createHash("sha256")
      .update("openclaw/client-recovery/request/v2\0" + json)
      .digest("base64url"),
  );
  const extended = { ...pending, v: 1 };
  for (const bad of [
    extended,
    { ...pending, rootPin: "v1" },
    { ...pending, keys: { ...pending.keys, mlDsa87: pending.recoveryKey } },
    { ...pending, predecessorRevision: 1.5 },
    { ...pending, expiresAtMs: 0 },
  ]) {
    await expect(clientRecoveryEnrollmentForRequest(bad)).rejects.toThrow();
  }
});

it("requires the same authenticated grant and approved registration at issue and commit", async () => {
  const { authority, pending, proof } = await ceremony();
  const { liveGrant, binding, registration } = authority;
  const changes: Partial<RecoveryAuthority>[] = [
    { authenticatedAccountId: "bob" },
    { liveGrant: null },
    { registration: null },
    { liveGrant: { ...liveGrant, role: "owner" } },
    { liveGrant: { ...liveGrant, grantId: "rejoined" } },
    { binding: { ...binding, bindingDigest: digest(6) } },
    { binding: { ...binding, generation: "g2" } },
    { binding: { ...binding, rootPin: digest(7) } },
    { registration: { ...registration, accountId: "bob" } },
  ];
  for (const change of changes) {
    expect(prepareClientRecovery({ ...authority, ...change }, pending.keys, pending)).toBeNull();
  }
  const replacements = await createBrowserDevice(nativeMlDsa87);
  await expect(
    completeClientRecovery({ authority, pending }, proof, async (decide) => {
      for (const change of [
        ...changes,
        { liveGrant: { ...liveGrant, scopeDigest: digest(5) } },
        { registration: { ...registration, recoveryKey: replacements.signer.keys.mlDsa87 } },
      ]) {
        expect(decide({ authority: { ...authority, ...change }, pending })).toBeNull();
      }
      expect(decide({ authority, pending: { ...pending, challenge: digest(8) } })).toBeNull();
      expect(
        decide({
          authority: { ...authority, predecessorRevision: 2, predecessorDigest: digest(6) },
          pending,
        }),
      ).toEqual(pending);
      vi.setSystemTime(pending.expiresAtMs);
      expect(decide({ authority, pending })).toBeNull();
      return false;
    }),
  ).resolves.toBe(false);
  expect(await completeClientRecovery({ authority, pending }, proof, async () => true)).toBe(false);
});

it("rejects substituted request fields and incomplete proofs before commit", async () => {
  const { authority, pending, proof } = await ceremony();
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  const commit = vi.fn(async () => true);
  for (const change of [
    { keys: signer.keys },
    { operationId: "other" },
    { challenge: digest(9) },
    { expiresAtMs: pending.expiresAtMs + 1 },
  ]) {
    expect(
      await completeClientRecovery(
        { authority, pending: { ...pending, ...change } },
        proof,
        commit,
      ),
    ).toBe(false);
  }
  expect(await completeClientRecovery({ authority, pending }, proof.device, commit)).toBe(false);
  expect(commit).not.toHaveBeenCalled();
});
