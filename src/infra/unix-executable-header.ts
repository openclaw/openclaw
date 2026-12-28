const NATIVE_EXECUTABLE_MAGIC = new Set([
  "7f454c46",
  "cefaedfe",
  "cffaedfe",
  "feedface",
  "feedfacf",
  "cafebabe",
  "bebafeca",
  "cafebabf",
  "bfbafeca",
]);

export function hasUnixExecutableHeader(prefix: Buffer): boolean {
  return prefix.length === 4 && NATIVE_EXECUTABLE_MAGIC.has(prefix.toString("hex"));
}
