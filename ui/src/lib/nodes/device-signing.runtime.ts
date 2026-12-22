export async function getPublicKeyAsync(seed: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const { getPublicKeyAsync: derivePublicKey } = await import("./device-signing.noble.ts");
  return derivePublicKey(seed);
}

let signingKey: { seed: string; key: Promise<CryptoKey> } | undefined;

export async function signAsync(
  message: Uint8Array<ArrayBuffer>,
  seed: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const identity = seed.toHex();
      if (signingKey?.seed !== identity) {
        const key = subtle.importKey(
          "pkcs8",
          Uint8Array.of(48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 112, 4, 34, 4, 32, ...seed),
          { name: "Ed25519" },
          false,
          ["sign"],
        );
        signingKey = { seed: identity, key };
      }
      return new Uint8Array(await subtle.sign({ name: "Ed25519" }, await signingKey.key, message));
    } catch {}
  }
  const { signAsync: signNoble } = await import("./device-signing.noble.ts");
  return signNoble(message, seed);
}
