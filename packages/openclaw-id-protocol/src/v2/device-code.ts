const alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export function formatDeviceEnrollmentCode(digest: Uint8Array): string {
  if (digest.length !== 32) {
    throw new Error("Expected a SHA-256 enrollment digest");
  }
  let code = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of digest) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      const value = (buffer >>> bits) & 31;
      if (value < alphabet.length) {
        code += alphabet[value];
        if (code.length === 8) {
          return `${code.slice(0, 4)}-${code.slice(4)}`;
        }
      }
    }
    buffer &= (1 << bits) - 1;
  }
  throw new Error("Insufficient enrollment code symbols");
}
