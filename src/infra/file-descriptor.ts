import { isUtf8 } from "node:buffer";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { openRootFileSync } from "@openclaw/fs-safe/advanced";
import { sha256FileSync } from "@openclaw/fs-safe/durability";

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

export function decodeSymlinkTarget(sourcePath: string, target: Buffer): string {
  if (!isUtf8(target)) {
    throw new Error(
      `Symbolic link ${sourcePath} has a target with invalid UTF-8. Recreate the link with a UTF-8 target and retry.`,
    );
  }
  return target.toString();
}

export function matchesDecodedDirent(filePath: string, entry: fs.Dirent): boolean {
  if (!entry.name.includes("\uFFFD")) {
    return true;
  }
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) {
    return false;
  }
  return (
    (entry.isDirectory() && stat.isDirectory()) ||
    (entry.isFile() && stat.isFile()) ||
    (entry.isSymbolicLink() && stat.isSymbolicLink())
  );
}

export function openRawFileSnapshotSync(
  pathname: Buffer,
  expected: BigIntStats,
): { ok: true; fd: number } {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(pathname, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const current = fs.fstatSync(fd, { bigint: true });
    if (!current.isFile() || !sameFileMutationFingerprint(expected, current)) {
      throw new Error("File changed while opening its raw path");
    }
    return { ok: true, fd };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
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
      const content = hashFileDescriptorSync(opened.fd, Number(expected.size));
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
  maxBytes?: number,
): { sha256: string; sizeBytes: number } {
  const { digest, bytes } = sha256FileSync(fd, { maxBytes });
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
