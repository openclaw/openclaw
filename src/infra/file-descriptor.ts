import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { openRootFileSync } from "@openclaw/fs-safe/advanced";
import { sha256FileSync, type Sha256FileOptions } from "@openclaw/fs-safe/durability";

export { copyFileHandle, writeFileWindowFully } from "@openclaw/fs-safe/advanced";

export type FileMutationFingerprint = Pick<
  BigIntStats,
  "birthtimeNs" | "ctimeNs" | "dev" | "ino" | "mtimeNs" | "size"
>;

export function sameFileMutationFingerprint(
  left: FileMutationFingerprint,
  right: FileMutationFingerprint,
): boolean {
  return (
    left.birthtimeNs === right.birthtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mtimeNs === right.mtimeNs &&
    left.size === right.size
  );
}

export type FileMutationMetadata = FileMutationFingerprint &
  Pick<BigIntStats, "mode" | "uid" | "gid">;

export function sameFileMutationMetadata(
  left: FileMutationMetadata,
  right: FileMutationMetadata,
): boolean {
  const derivedBirthtime =
    (process.platform === "linux" || process.platform === "android") &&
    left.birthtimeNs === left.ctimeNs &&
    right.birthtimeNs === right.ctimeNs;
  return (
    sameFileMutationFingerprint(left, {
      ...right,
      ctimeNs: left.ctimeNs,
      birthtimeNs: derivedBirthtime ? left.birthtimeNs : right.birthtimeNs,
    }) &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid
  );
}

export function hashFileMutationSnapshotSync(
  filePath: string,
  expected: FileMutationMetadata,
): string {
  const changed = () => new Error(`File changed while hashing snapshot: ${filePath}`);
  const opened = openRootFileSync({
    absolutePath: filePath,
    rootPath: path.dirname(filePath),
    boundaryLabel: "file snapshot",
    maxBytes: Number(expected.size),
    rejectHardlinks: false,
  });
  if (!opened.ok) {
    throw new Error(`Cannot open file snapshot: ${filePath}`, { cause: opened.error });
  }
  const assertStat = (current: BigIntStats) => {
    if (!current.isFile() || !sameFileMutationMetadata(expected, current)) {
      throw changed();
    }
    return current;
  };
  try {
    let digest: string | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = assertStat(fs.fstatSync(opened.fd, { bigint: true }));
      const content = hashFileDescriptorSync(opened.fd, { maxBytes: Number(expected.size) });
      const after = assertStat(fs.fstatSync(opened.fd, { bigint: true }));
      const current = assertStat(fs.lstatSync(filePath, { bigint: true }));
      if (
        content.sizeBytes !== Number(expected.size) ||
        (digest !== undefined && content.sha256 !== digest)
      ) {
        throw changed();
      }
      digest = content.sha256;
      if (
        sameFileMutationFingerprint(before, after) &&
        sameFileMutationFingerprint(after, current)
      ) {
        return digest;
      }
    }
    throw changed();
  } finally {
    fs.closeSync(opened.fd);
  }
}

export function hashFileDescriptorSync(
  fd: number,
  options?: Sha256FileOptions,
): { sha256: string; sizeBytes: number } {
  const { digest, bytes } = sha256FileSync(fd, options);
  return { sha256: digest, sizeBytes: bytes };
}

export function flushAndHashFileSync(filePath: string): { sha256: string; sizeBytes: number } {
  const descriptor = fs.openSync(filePath, "r+");
  try {
    fs.fsyncSync(descriptor);
    return hashFileDescriptorSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}
