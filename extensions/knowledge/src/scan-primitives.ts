import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";

export const MAX_ENTRIES = 100_000;
export type StampedScanEntry = {
  name: string;
  isDirectory: boolean;
  isFile: boolean;
  isSymbolicLink: boolean;
  stamp: string;
  hardlinked: boolean;
};
export type ScanDirectories = ReadonlyMap<string, StampedScanEntry[]>;
export const fileStatStamp = (s: BigIntStats) =>
  `${s.mode}:${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
export function stampedScanEntry(name: string, stat: BigIntStats): StampedScanEntry {
  return {
    name,
    isDirectory: stat.isDirectory(),
    isFile: stat.isFile(),
    isSymbolicLink: stat.isSymbolicLink(),
    stamp: fileStatStamp(stat),
    hardlinked: stat.isFile() && stat.nlink !== 1n,
  };
}
export const digest = (s: string) => createHash("sha256").update(s).digest("hex");

export function boundedPassageDigest(
  text: string,
  maxBytes: number,
  truncated = false,
): string | undefined {
  if (!text || truncated || text.includes("\0") || Buffer.byteLength(text) > maxBytes) {
    return undefined;
  }
  return digest(text.replace(/^\uFEFF+/u, "").replaceAll("\r\n", "\n"));
}
