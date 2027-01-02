import type * as NodeZlib from "node:zlib";

export function getNodeZstd(): typeof NodeZlib | null {
  if (typeof process === "undefined" || !(process.versions?.node || process.versions?.bun)) {
    return null;
  }
  const zlib = process.getBuiltinModule?.("node:zlib");
  return typeof zlib?.zstdCompress === "function" && typeof zlib.zstdCompressSync === "function"
    ? zlib
    : null;
}
