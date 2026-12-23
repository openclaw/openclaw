import { expect, it } from "vitest";
import { softwareRecoveryMlDsa87, utf8 } from "../index.js";

it("wraps the seeded key before returning and clears temporary signing keys", async () => {
  const seed = new Uint8Array(32).fill(7);
  const expanded = new Uint8Array(4896).fill(9);
  const signingKeys: Uint8Array[] = [];
  const provider = softwareRecoveryMlDsa87({
    keygen(input) {
      expect(input).toEqual(seed);
      return { publicKey: new Uint8Array(2592).fill(input[0] ?? 0), secretKey: expanded };
    },
    sign(message, key) {
      signingKeys.push(key);
      expect(key[0]).toBe(9);
      if (!message.length) {
        throw new Error("signing failed");
      }
      return new Uint8Array(4627).fill(message[0] ?? 0);
    },
  });
  const signer = await provider.derive(seed);
  seed.fill(0);
  expect(signer.publicKey[0]).toBe(7);
  expect(expanded.every((byte) => byte === 0)).toBe(true);
  expect(await signer.sign(utf8("a"))).toEqual(new Uint8Array(4627).fill(97));
  await expect(signer.sign(utf8(""))).rejects.toThrow("signing failed");
  expect(signingKeys.every((key) => key.every((byte) => byte === 0))).toBe(true);
});

it("rejects invalid seeds and clears malformed expanded keys", async () => {
  const secretKey = new Uint8Array(4895).fill(1);
  const provider = softwareRecoveryMlDsa87({
    keygen: () => ({ publicKey: new Uint8Array(2592), secretKey }),
    sign: () => new Uint8Array(),
  });
  await expect(provider.derive(new Uint8Array(31))).rejects.toThrow(/seed/);
  await expect(provider.derive(new Uint8Array(32))).rejects.toThrow(/keys/);
  expect(secretKey.every((byte) => byte === 0)).toBe(true);
});
