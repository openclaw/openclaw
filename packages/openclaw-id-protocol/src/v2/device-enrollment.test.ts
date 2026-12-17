import { describe, expect, it } from "vitest";
import {
  bytesToBase64url,
  createBrowserDevice,
  deviceEnrollmentCode,
  enrollmentChallengeBytes,
  formatIrohEndpointKey,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  proveDeviceEnrollment,
  randomBytes,
  verifyDeviceEnrollment,
  verifyEnrollmentChallenge,
  type ClientRecoveryRequest,
} from "../index.js";

const digest = () => bytesToBase64url(randomBytes(32));
describe("device enrollment", () => {
  it("binds both device signatures, the comparison code and the Gateway to the exact request", async () => {
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const gateway = await nativeRecoveryMlDsa87.derive(randomBytes(32));
    const request: ClientRecoveryRequest = {
      role: "owner",
      accountId: "owner",
      clawId: "claw",
      generation: "new",
      rootPin: digest(),
      recoveryKey: bytesToBase64url(randomBytes(2592)),
      bindingDigest: digest(),
      grantId: "grant",
      scopeDigest: digest(),
      predecessorRevision: 1,
      predecessorDigest: digest(),
      operationId: "operation",
      challenge: digest(),
      expiresAtMs: Date.now() + 120000,
      keys: signer.keys,
      method: "approval",
      peerKey: formatIrohEndpointKey(randomBytes(32)),
    };
    const signature = bytesToBase64url(await gateway.sign(enrollmentChallengeBytes(request)));
    const verify = (r: ClientRecoveryRequest) =>
      verifyEnrollmentChallenge(r, bytesToBase64url(gateway.publicKey), signature, nativeMlDsa87);
    expect(await verify(request)).toBe(true);
    const proof = await proveDeviceEnrollment(request, signer);
    expect(await verifyDeviceEnrollment(request, proof, nativeMlDsa87)).toBe(true);
    const code = await deviceEnrollmentCode(request);
    expect(code).toMatch(/^[a-zA-Z0-9_-]{8}$/);
    for (const patch of [
      { peerKey: formatIrohEndpointKey(randomBytes(32)) },
      { scopeDigest: digest() },
      { keys: (await createBrowserDevice(nativeMlDsa87)).signer.keys },
      { method: "kit" as const },
    ]) {
      const changed = { ...request, ...patch };
      expect(await verify(changed)).toBe(false);
      expect(await verifyDeviceEnrollment(changed, proof, nativeMlDsa87)).toBe(false);
      if (changed.method === "approval") {
        expect(await deviceEnrollmentCode(changed)).not.toBe(code);
      }
    }
    expect(
      await verifyDeviceEnrollment(
        request,
        { device: { ed25519: proof.device.ed25519 } },
        nativeMlDsa87,
      ),
    ).toBe(false);
  });
});
