import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import vector from "../../fixtures/v2/ownership.json" with { type: "json" };
import {
  bytesToBase64url,
  clientRecoveryEnrollmentForRequest,
  clientRecoveryPublicKey,
  createBrowserDevice,
  initialTrustPin,
  issueClientRecoveryKit,
  issueOwnerKit,
  kitKeyId,
  nativeMlDsa87,
  nativeRecoveryMlDsa87 as provider,
  ownerPublicKey,
  proveClientRecoveryEnrollment,
  proveOwnership,
  randomBytes,
  verifyClientRecoveryEnrollment,
  verifyOwnership,
  type OwnershipChallenge,
} from "../index.js";

const { kit, gatewayKeyId } = vector;
if (vector.challenge.role !== "owner" || vector.challenge.intent !== "unlink-lost-host") {
  throw new Error("Expected an owner unlink vector");
}
const unlink: OwnershipChallenge = {
  ...vector.challenge,
  role: vector.challenge.role,
  intent: vector.challenge.intent,
};
const { accountId, clawId, generation, role, rootPin } = unlink;
const context = { accountId, clawId, generation, role, rootPin };
const fresh = () => bytesToBase64url(randomBytes(32));

describe("external ownership", () => {
  it("pins the initial key pair independently of the kit encoding and separates key purposes", async () => {
    const publicKey = await ownerPublicKey(kit, context, 0, provider);
    const recovery = await clientRecoveryPublicKey(kit, context, provider);
    expect(publicKey).not.toBe(recovery);
    expect(await kitKeyId("ownership", publicKey)).toBe(unlink.ownerKeyId);
    expect(await kitKeyId("client-recovery", recovery)).toBe(vector.recoveryKeyId);
    expect(await kitKeyId("client-recovery", publicKey)).not.toBe(unlink.ownerKeyId);
    expect(await initialTrustPin(context, unlink.ownerKeyId, gatewayKeyId)).toBe(rootPin);
    expect(await initialTrustPin(context, unlink.ownerKeyId, fresh())).not.toBe(rootPin);
    const proof = await proveOwnership(kit, unlink, provider);
    let transcript;
    expect(
      await verifyOwnership(unlink, publicKey, proof, {
        verify(key, message, signature) {
          transcript = createHash("sha256").update(message).digest("base64url");
          return nativeMlDsa87.verify(key, message, signature);
        },
      }),
    ).toBe(true);
    expect(transcript).toBe(vector.transcriptSha256);
    expect(await verifyOwnership(unlink, recovery, proof, nativeMlDsa87)).toBe(false);
  });

  it("issues the owner key before the pin, without granting ownership to members", async () => {
    const issued = await issueOwnerKit({ accountId, clawId, generation }, gatewayKeyId, provider);
    expect(issued.context.rootPin).toBe(
      await initialTrustPin(context, issued.ownerKeyId, gatewayKeyId),
    );
    expect(await ownerPublicKey(issued.kit, issued.context, 0, provider)).toBe(issued.publicKey);
    const member = { ...issued.context, role: "member" } as const;
    const memberKit = await issueClientRecoveryKit(member);
    await expect(clientRecoveryPublicKey(memberKit, member, provider)).resolves.toHaveLength(3456);
    await expect(
      proveOwnership(
        memberKit,
        { ...unlink, ...issued.context, ownerKeyId: issued.ownerKeyId },
        provider,
      ),
    ).rejects.toThrow();
    await expect(proveOwnership(kit, { ...unlink, generation: "g2" }, provider)).rejects.toThrow();
    await expect(
      proveOwnership(kit, { ...unlink, ownerKeyId: issued.ownerKeyId }, provider),
    ).rejects.toThrow();
  });

  it("does not treat a routine challenge as lost-host unlink or accept changed context", async () => {
    const publicKey = await ownerPublicKey(kit, context, 0, provider);
    const expected = { ...unlink, intent: "prove-ownership" } as const;
    const proof = await proveOwnership(kit, expected, provider);
    expect(await verifyOwnership(expected, publicKey, proof, nativeMlDsa87)).toBe(true);
    for (const change of [
      unlink,
      { generation: "g2" },
      { clawId: "other" },
      { accountId: "other" },
      { audience: "other" },
      { bindingDigest: fresh() },
      { rootPin: fresh() },
      { challenge: fresh() },
      { keyRevision: 1 },
      { extra: true },
    ]) {
      expect(
        await verifyOwnership({ ...expected, ...change }, publicKey, proof, nativeMlDsa87),
      ).toBe(false);
    }
    for (const intent of ["reset", "move", "upgrade-signing-keys"]) {
      await expect(
        proveOwnership(kit, Object.assign({}, expected, { intent }), provider),
      ).rejects.toThrow();
    }
  });

  it("binds an upgrade to both digests and reuses the kit after joint approval", async () => {
    const current = await ownerPublicKey(kit, context, 0, provider);
    const next = await ownerPublicKey(kit, context, 1, provider);
    const nextId = await kitKeyId("ownership", next);
    expect(nextId).toBe(vector.nextOwnerKeyId);
    const upgrade = {
      ...unlink,
      intent: "upgrade-signing-keys",
      successorDigest: fresh(),
    } as const;
    const approval = await proveOwnership(kit, upgrade, provider);
    expect(await verifyOwnership(upgrade, current, approval, nativeMlDsa87)).toBe(true);
    expect(
      await verifyOwnership(
        { ...upgrade, successorDigest: fresh() },
        current,
        approval,
        nativeMlDsa87,
      ),
    ).toBe(false);
    const successor = {
      ...unlink,
      keyRevision: 1,
      bindingDigest: upgrade.successorDigest,
      ownerKeyId: nextId,
      challenge: fresh(),
    };
    const proof = await proveOwnership(kit, successor, provider);
    expect(await verifyOwnership(successor, next, proof, nativeMlDsa87)).toBe(true);
    expect(await verifyOwnership(successor, current, approval, nativeMlDsa87)).toBe(false);
    const recoveryKey = await clientRecoveryPublicKey(kit, context, provider);
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const enrollment = await clientRecoveryEnrollmentForRequest({
      method: "kit",
      peerKey: `iroh:${"a".repeat(64)}`,
      ...context,
      recoveryKey,
      bindingDigest: successor.bindingDigest,
      keys: signer.keys,
      challenge: fresh(),
      grantId: "original",
      scopeDigest: fresh(),
      predecessorRevision: 1,
      predecessorDigest: fresh(),
      operationId: "recover",
      expiresAtMs: 123456,
    });
    const recovery = await proveClientRecoveryEnrollment(kit, enrollment, signer, provider);
    expect(
      await verifyClientRecoveryEnrollment(enrollment, signer.keys, recovery, nativeMlDsa87),
    ).toBe(true);
    expect(await verifyOwnership(successor, next, recovery.recovery, nativeMlDsa87)).toBe(false);
  });
});
