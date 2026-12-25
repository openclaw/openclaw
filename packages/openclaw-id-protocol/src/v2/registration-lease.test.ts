import { describe, expect, it } from "vitest";
import vector from "../../fixtures/v2/grant-publication.json" with { type: "json" };
import {
  bytesToBase64url,
  canonicalize,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  prepareClawBinding,
  signRegistrationLease,
  verifyRegistrationLease,
} from "../index.js";

async function fixture() {
  const { request } = vector;
  if (request.kind !== "setup" || request.initial.role !== "owner") {
    throw new Error("Expected owner setup fixture");
  }
  const plan = await prepareClawBinding({
    ...request,
    kind: request.kind,
    initial: { ...request.initial, role: request.initial.role },
  });
  const gateway = await nativeRecoveryMlDsa87.derive(new Uint8Array(32).fill(1));
  expect(bytesToBase64url(gateway.publicKey)).toBe(plan.binding.gatewayKey);
  return {
    pin: { binding: plan.binding, bindingDigest: plan.bindingDigest },
    sign: gateway.sign.bind(gateway),
  };
}

const challenge = bytesToBase64url(new Uint8Array(32).fill(7));
const holder = "0f8fad5b-d9cb-469f-a165-70867728950e";
const audience = "https://discovery.example";

describe("v2 registration lease", () => {
  it("round-trips each operation under the pinned Gateway key", async () => {
    const { pin, sign } = await fixture();
    for (const request of [
      { op: "acquire" as const, audience, challenge, holder: null },
      { op: "renew" as const, audience, challenge, holder },
      { op: "release" as const, audience, challenge, holder },
    ]) {
      const text = await signRegistrationLease(pin, request, sign);
      expect(await verifyRegistrationLease(pin, text, nativeMlDsa87)).toEqual(request);
      expect(JSON.parse(text)).toMatchObject({
        clawId: pin.binding.clawId,
        bindingDigest: pin.bindingDigest,
      });
    }
  });

  it("rejects a holder on acquire and a missing or malformed holder otherwise", async () => {
    const { pin, sign } = await fixture();
    await expect(
      signRegistrationLease(pin, { op: "acquire", audience, challenge, holder }, sign),
    ).rejects.toThrow();
    await expect(
      signRegistrationLease(pin, { op: "renew", audience, challenge, holder: null }, sign),
    ).rejects.toThrow();
    await expect(
      signRegistrationLease(pin, { op: "release", audience, challenge, holder: "x" }, sign),
    ).rejects.toThrow();
  });

  it("refuses altered fields, foreign keys, other pins and noncanonical text", async () => {
    const { pin, sign } = await fixture();
    const text = await signRegistrationLease(
      pin,
      { op: "renew", audience, challenge, holder },
      sign,
    );
    const parsed = JSON.parse(text);
    for (const change of [
      { op: "release" },
      { audience: "https://other.example" },
      { challenge: bytesToBase64url(new Uint8Array(32).fill(8)) },
      { holder: "1f8fad5b-d9cb-469f-a165-70867728950e" },
      { clawId: "other" },
      { extra: true },
    ]) {
      expect(
        await verifyRegistrationLease(pin, canonicalize({ ...parsed, ...change }), nativeMlDsa87),
      ).toBeNull();
    }
    expect(
      await verifyRegistrationLease(pin, JSON.stringify(parsed, null, 1), nativeMlDsa87),
    ).toBeNull();

    const other = await nativeRecoveryMlDsa87.derive(new Uint8Array(32).fill(2));
    const foreign = { ...parsed, signature: bytesToBase64url(await other.sign(new Uint8Array(1))) };
    expect(await verifyRegistrationLease(pin, canonicalize(foreign), nativeMlDsa87)).toBeNull();

    const revised = { ...pin, binding: { ...pin.binding, revision: 1 } };
    expect(await verifyRegistrationLease(revised, text, nativeMlDsa87)).toBeNull();
    expect(await verifyRegistrationLease(pin, "x".repeat(9000), nativeMlDsa87)).toBeNull();
  });
});
