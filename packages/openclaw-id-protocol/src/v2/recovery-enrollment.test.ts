import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import vector from "../../fixtures/v2/client-recovery.json" with { type: "json" };
import {
  bytesToBase64url,
  clientRecoveryPublicKey,
  createBrowserDevice,
  issueClientRecoveryKit,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  proveClientRecoveryEnrollment,
  randomBytes,
  verifyClientRecoveryEnrollment,
  type ClientRecoveryEnrollment,
} from "../index.js";

if (vector.expected.role !== "member") {
  throw new Error("Expected member vector");
}
const expected: ClientRecoveryEnrollment = { ...vector.expected, role: vector.expected.role };
const memberKit =
  '{"accountId":"acct-a","checksum":"0yFBLOFfLWr_5hN5li8zuFMRL09wfR2Qa7N-4ZZ_Vm4","clawId":"claw-a","generation":"g1","kind":"client-recovery","role":"member","rootPin":"pin-a","secret":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8","v":2}';

describe("v2 client recovery enrollment", () => {
  it("matches the public member vector and both independently encoded transcripts", async () => {
    expect(await clientRecoveryPublicKey(memberKit, expected, nativeRecoveryMlDsa87)).toBe(
      expected.recoveryKey,
    );
    const digests: string[] = [];
    expect(
      await verifyClientRecoveryEnrollment(expected, vector.keys, vector.proof, {
        verify(key, message, signature) {
          digests.push(createHash("sha256").update(message).digest("base64url"));
          return nativeMlDsa87.verify(key, message, signature);
        },
      }),
    ).toBe(true);
    expect(digests).toEqual([vector.deviceSha256, vector.recoverySha256]);
  });

  it("recovers an owner only with the registered kit and that exact device pair", async () => {
    const owner = { ...expected, role: "owner" } as const;
    const kit = await issueClientRecoveryKit(owner);
    const request = {
      ...owner,
      recoveryKey: await clientRecoveryPublicKey(kit, owner, nativeRecoveryMlDsa87),
      challenge: bytesToBase64url(randomBytes(32)),
    };
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const other = await createBrowserDevice(nativeMlDsa87);
    await expect(
      proveClientRecoveryEnrollment(
        kit,
        request,
        {
          keys: { ...signer.keys, mlDsa87: request.recoveryKey },
          sign: signer.sign.bind(signer),
        },
        nativeRecoveryMlDsa87,
      ),
    ).rejects.toThrow(/Invalid client recovery enrollment/);
    const proof = await proveClientRecoveryEnrollment(kit, request, signer, nativeRecoveryMlDsa87);
    const second = await proveClientRecoveryEnrollment(
      kit,
      request,
      other.signer,
      nativeRecoveryMlDsa87,
    );
    expect(await verifyClientRecoveryEnrollment(request, signer.keys, proof, nativeMlDsa87)).toBe(
      true,
    );
    expect(
      await verifyClientRecoveryEnrollment(
        request,
        signer.keys,
        { ...proof, recovery: second.recovery },
        nativeMlDsa87,
      ),
    ).toBe(false);
    await expect(
      proveClientRecoveryEnrollment(
        await issueClientRecoveryKit(owner),
        request,
        signer,
        nativeRecoveryMlDsa87,
      ),
    ).rejects.toThrow(/registered/);
  });

  it("rejects changes to any authorized input", async () => {
    for (const change of [
      { role: "owner" },
      { accountId: "acct-b" },
      { clawId: "claw-b" },
      { rootPin: "pin-b" },
      { generation: "g2" },
      { recoveryKey: bytesToBase64url(randomBytes(2592)) },
      { challenge: expected.requestDigest },
      { requestDigest: expected.challenge },
      { challenge: "" },
      { requestDigest: "short" },
      { purpose: "reset" },
    ] as const) {
      expect(
        await verifyClientRecoveryEnrollment(
          { ...expected, ...change },
          vector.keys,
          vector.proof,
          nativeMlDsa87,
        ),
      ).toBe(false);
    }
  });

  it("requires all three signatures, strict encoding and a working verifier", async () => {
    const { proof, keys } = vector;
    for (const invalid of [
      null,
      { device: proof.device },
      { recovery: proof.recovery },
      { ...proof, profile: "other" },
      { ...proof, recovery: proof.device.mlDsa87 },
      { ...proof, recovery: proof.recovery + "=" },
      { ...proof, device: { ed25519: proof.device.ed25519 } },
      { ...proof, device: { mlDsa87: proof.device.mlDsa87 } },
      { ...proof, device: { ...proof.device, mlDsa87: proof.recovery } },
    ]) {
      expect(await verifyClientRecoveryEnrollment(expected, keys, invalid, nativeMlDsa87)).toBe(
        false,
      );
    }
    expect(
      await verifyClientRecoveryEnrollment(expected, keys, proof, {
        async verify() {
          throw new Error("unavailable");
        },
      }),
    ).toBe(false);
  });
});
