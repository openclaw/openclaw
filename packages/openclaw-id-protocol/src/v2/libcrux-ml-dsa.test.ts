import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import member from "../../fixtures/v2/client-recovery.json" with { type: "json" };
import owner from "../../fixtures/v2/ownership.json" with { type: "json" };
import {
  base64urlToBytes,
  clientRecoveryPublicKey,
  issueOwnerKit,
  kitKeyId,
  loadLibcruxMlDsa87,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  ownerPublicKey,
  proveOwnership,
  softwareRecoveryMlDsa87,
  verifyOwnership,
  type OwnershipChallenge,
} from "../index.js";

const wasm = new Uint8Array(readFileSync(new URL("../../libcrux/ml-dsa-87.wasm", import.meta.url)));
const challenge = owner.challenge as OwnershipChallenge;
const { accountId, clawId, generation, rootPin } = challenge;
const context = { accountId, clawId, generation, role: "owner", rootPin } as const;

it("refuses a module with the wrong hash before compiling it", async () => {
  const compile = vi.spyOn(WebAssembly, "compile");
  const changed = Uint8Array.from(wasm);
  changed[changed.length - 1]! ^= 1;
  await expect(loadLibcruxMlDsa87(changed)).rejects.toThrow("Unexpected ML-DSA-87 module");
  expect(compile).not.toHaveBeenCalled();
  compile.mockRestore();
});

it("derives the shared vectors' keys and signs like the native provider", async () => {
  const algorithm = await loadLibcruxMlDsa87(wasm);
  const libcrux = softwareRecoveryMlDsa87(algorithm);
  const publicKey = await ownerPublicKey(owner.kit, context, 0, libcrux);
  expect(await kitKeyId("ownership", publicKey)).toBe(challenge.ownerKeyId);
  const recoveryKey = await clientRecoveryPublicKey(owner.kit, context, libcrux);
  expect(await kitKeyId("client-recovery", recoveryKey)).toBe(owner.recoveryKeyId);

  const proof = await proveOwnership(owner.kit, challenge, libcrux);
  expect(await verifyOwnership(challenge, publicKey, proof, nativeMlDsa87)).toBe(true);
  const message = new TextEncoder().encode("message");
  const native = await nativeRecoveryMlDsa87.derive(new Uint8Array(32).fill(7));
  const signature = await native.sign(message);
  expect(algorithm.verify(signature, message, native.publicKey)).toBe(true);
  expect(algorithm.verify(signature, message, base64urlToBytes(member.expected.recoveryKey))).toBe(
    false,
  );
});

it("makes owner kits that either provider can use", async () => {
  const libcrux = softwareRecoveryMlDsa87(await loadLibcruxMlDsa87(wasm));
  for (const [maker, user] of [
    [libcrux, nativeRecoveryMlDsa87],
    [nativeRecoveryMlDsa87, libcrux],
  ] as const) {
    const issued = await issueOwnerKit(context, owner.gatewayKeyId, maker);
    expect(await ownerPublicKey(issued.kit, issued.context, 0, user)).toBe(issued.publicKey);
    expect(await clientRecoveryPublicKey(issued.kit, issued.context, user)).toBe(
      await clientRecoveryPublicKey(issued.kit, issued.context, maker),
    );
  }
});
