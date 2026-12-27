import { createHash } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import { sameFileIdentity, type FileIdentityStat } from "@openclaw/fs-safe/advanced";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { hasErrnoCode } from "./errno.js";
import {
  hashFileDescriptorSync,
  sameFileMutationFingerprint,
  type FileMutationFingerprint,
} from "./file-descriptor.js";
import {
  hashPublishedFileSync,
  sameFileStatFingerprint,
  type SqliteFileContent,
} from "./sqlite-snapshot-file.js";
import { assertDatabaseFileIdentity, type DatabaseFileIdentity } from "./sqlite-worker-identity.js";

export function readSqliteIntegrityFileIdentity(
  pathname: string,
  expected?: FileIdentityStat,
): FileIdentityStat & { size: bigint } {
  return sqliteIntegrityFileIdentity(pathname, fs.statSync(pathname, { bigint: true }), expected);
}

export async function readSqliteIntegrityFileIdentityAsync(
  pathname: string,
  expected?: FileIdentityStat,
  expectedSource?: DatabaseFileIdentity,
): Promise<FileIdentityStat & { size: bigint }> {
  const current = await fs.promises.stat(pathname, { bigint: true });
  if (expectedSource) {
    assertDatabaseFileIdentity(current, expectedSource);
  }
  return sqliteIntegrityFileIdentity(pathname, current, expected);
}

function sqliteIntegrityFileIdentity(
  pathname: string,
  current: BigIntStats,
  expected?: FileIdentityStat,
): FileIdentityStat & { size: bigint } {
  if (!current.isFile() || (expected && !sameFileIdentity(expected, current))) {
    throw new Error(`SQLite source changed during integrity admission: ${pathname}`);
  }
  return { dev: current.dev, ino: current.ino, size: current.size };
}

type SqliteFileFingerprint = FileMutationFingerprint & { sha256: string };

type SerializedSqliteFileFingerprint = Record<keyof SqliteFileFingerprint, string>;

export type SqliteFileGeneration = {
  database: SqliteFileFingerprint;
  journal?: SqliteFileFingerprint;
  wal?: SqliteFileFingerprint;
};

// A checkpoint can leave an empty WAL or remove it. A rollback journal has no such equivalence.
function nonEmptyWal<T extends { size: bigint }>(wal: T | undefined): T | undefined {
  return wal?.size === 0n ? undefined : wal;
}

export function hasDefiniteSqliteFileGenerationMismatch(
  pathname: string,
  expected: SqliteFileGeneration,
): boolean {
  // Metadata can only rule a generation out. Uncertain reads and possible matches
  // still need the stable descriptor and content checks.
  function differs(suffix: "" | "-journal" | "-wal", recorded: SqliteFileFingerprint | undefined) {
    let current: BigIntStats | undefined;
    try {
      current = fs.statSync(pathname + suffix, { bigint: true });
      if (!current.isFile()) {
        return false;
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        return false;
      }
    }
    const before = suffix === "-wal" ? nonEmptyWal(recorded) : recorded;
    const now = suffix === "-wal" ? nonEmptyWal(current) : current;
    return before && now ? !sameFileStatFingerprint(before, now) : Boolean(before) !== Boolean(now);
  }
  return (
    differs("", expected.database) ||
    differs("-journal", expected.journal) ||
    differs("-wal", expected.wal)
  );
}

function canRetainDigest(stat: FileMutationFingerprint, observedAtNs: bigint): boolean {
  const cutoff = observedAtNs - 2_000_000_000n;
  return (
    typeof stat.dev === "bigint" &&
    typeof stat.ino === "bigint" &&
    typeof stat.size === "bigint" &&
    stat.dev !== 0n &&
    stat.ino !== 0n &&
    typeof stat.birthtimeNs === "bigint" &&
    typeof stat.mtimeNs === "bigint" &&
    typeof stat.ctimeNs === "bigint" &&
    stat.mtimeNs > 0n &&
    stat.ctimeNs > 0n &&
    stat.mtimeNs < cutoff &&
    stat.ctimeNs < cutoff
  );
}

function timestampNs(nanoseconds: bigint | undefined, milliseconds: bigint | number): bigint {
  return (
    nanoseconds ??
    (typeof milliseconds === "bigint"
      ? milliseconds * 1_000_000n
      : BigInt(Math.trunc(milliseconds * 1_000_000)))
  );
}

const SQLITE_LOCK_BYTES_START = 0x4000_0000;
const SQLITE_LOCK_BYTES_END = SQLITE_LOCK_BYTES_START + 512;

function hashSqliteDatabaseDescriptorSync(fd: number): SqliteFileContent {
  const size = fs.fstatSync(fd).size;
  if (size <= SQLITE_LOCK_BYTES_START) {
    return hashFileDescriptorSync(fd);
  }
  const lockEnd = Math.min(SQLITE_LOCK_BYTES_END, size);
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  for (;;) {
    if (position >= SQLITE_LOCK_BYTES_START && position < lockEnd) {
      hash.update(Buffer.alloc(lockEnd - position));
      position = lockEnd;
      continue;
    }
    const length =
      position < SQLITE_LOCK_BYTES_START
        ? Math.min(buffer.length, SQLITE_LOCK_BYTES_START - position)
        : buffer.length;
    const count = fs.readSync(fd, buffer, 0, length, position);
    if (count === 0) {
      return { sha256: hash.digest("hex"), sizeBytes: position };
    }
    hash.update(buffer.subarray(0, count));
    position += count;
  }
}

function fingerprintFile(
  pathname: string,
  verified: Map<string, SqliteFileFingerprint>,
  database = false,
  seed?: SqliteFileFingerprint,
): SqliteFileFingerprint {
  const observedAtNs = BigInt(Date.now()) * 1_000_000n;
  const fd = fs.openSync(pathname, "r");
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile()) {
      throw new Error("SQLite generation target must be a regular file");
    }
    const previous = verified.get(pathname) ?? seed;
    if (
      previous &&
      canRetainDigest(before, observedAtNs) &&
      sameFileMutationFingerprint(previous, before)
    ) {
      const after = fs.fstatSync(fd, { bigint: true });
      const current = fs.statSync(pathname, { bigint: true });
      if (
        current.isFile() &&
        sameFileMutationFingerprint(before, after) &&
        sameFileMutationFingerprint(after, current)
      ) {
        return previous;
      }
    }
    const { sha256 } = hashPublishedFileSync(
      fs.realpathSync.native(pathname),
      before,
      database ? hashSqliteDatabaseDescriptorSync : undefined,
    );
    const after = fs.fstatSync(fd, { bigint: true });
    const current = fs.statSync(pathname, { bigint: true });
    if (!sameFileStatFingerprint(before, after) || !sameFileStatFingerprint(after, current)) {
      throw new Error(`SQLite generation target changed while hashing: ${pathname}`);
    }
    const fingerprint = {
      birthtimeNs: timestampNs(after.birthtimeNs, after.birthtimeMs),
      ctimeNs: timestampNs(after.ctimeNs, after.ctimeMs),
      dev: after.dev,
      ino: after.ino,
      mtimeNs: timestampNs(after.mtimeNs, after.mtimeMs),
      sha256,
      size: after.size,
    };
    if (
      canRetainDigest(before, observedAtNs) &&
      sameFileMutationFingerprint(before, after) &&
      sameFileMutationFingerprint(after, current)
    ) {
      verified.set(pathname, fingerprint);
    } else {
      verified.delete(pathname);
    }
    return fingerprint;
  } finally {
    fs.closeSync(fd);
  }
}

function readOptionalFile(
  pathname: string,
  verified: Map<string, SqliteFileFingerprint>,
): SqliteFileFingerprint | undefined {
  try {
    return fingerprintFile(pathname, verified);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      verified.delete(pathname);
      return undefined;
    }
    throw error;
  }
}

export function createSqliteFileGenerationReader(
  verified = new Map<string, SqliteFileFingerprint>(),
  prior?: SqliteFileFingerprint,
) {
  let seed = prior;
  return (pathname: string): SqliteFileGeneration => {
    let database = fingerprintFile(pathname, verified, true, seed);
    const journal = readOptionalFile(`${pathname}-journal`, verified);
    const wal = readOptionalFile(`${pathname}-wal`, verified);
    if (seed && (journal || wal)) {
      if (database === seed) {
        database = fingerprintFile(pathname, verified, true);
      }
      seed = undefined;
    }
    return {
      database,
      ...(journal ? { journal } : {}),
      ...(wal ? { wal } : {}),
    };
  };
}

export function readStableSqliteFileGeneration(
  pathname: string,
  readGeneration = createSqliteFileGenerationReader(),
): SqliteFileGeneration {
  const first = readGeneration(pathname);
  const second = readGeneration(pathname);
  if (!sameSqliteFileGeneration(first, second)) {
    throw new Error(`SQLite file generation changed while reading: ${pathname}`);
  }
  return second;
}

function sameFileFingerprint(left: SqliteFileFingerprint, right: SqliteFileFingerprint): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    sameFileStatFingerprint(left, right) &&
    left.sha256 === right.sha256
  );
}

function sameOptionalFileFingerprint(
  left: SqliteFileFingerprint | undefined,
  right: SqliteFileFingerprint | undefined,
): boolean {
  return left === undefined
    ? right === undefined
    : right !== undefined && sameFileFingerprint(left, right);
}

export function sameSqliteFileGeneration(
  left: SqliteFileGeneration,
  right: SqliteFileGeneration,
): boolean {
  return (
    sameFileFingerprint(left.database, right.database) &&
    sameOptionalFileFingerprint(left.journal, right.journal) &&
    sameOptionalFileFingerprint(nonEmptyWal(left.wal), nonEmptyWal(right.wal))
  );
}

function serializeFileFingerprint(
  fingerprint: SqliteFileFingerprint,
): SerializedSqliteFileFingerprint {
  return {
    birthtimeNs: fingerprint.birthtimeNs.toString(),
    ctimeNs: fingerprint.ctimeNs.toString(),
    dev: fingerprint.dev.toString(),
    ino: fingerprint.ino.toString(),
    mtimeNs: fingerprint.mtimeNs.toString(),
    sha256: fingerprint.sha256,
    size: fingerprint.size.toString(),
  };
}

export function serializeSqliteFileGeneration(generation: SqliteFileGeneration): string {
  return JSON.stringify({
    database: serializeFileFingerprint(generation.database),
    ...(generation.journal ? { journal: serializeFileFingerprint(generation.journal) } : {}),
    ...(generation.wal ? { wal: serializeFileFingerprint(generation.wal) } : {}),
  });
}

function parseFileFingerprint(fingerprint: unknown): SqliteFileFingerprint {
  if (!isRecord(fingerprint)) {
    throw new Error("SQLite file fingerprint must be an object");
  }
  const fields = ["birthtimeNs", "ctimeNs", "dev", "ino", "mtimeNs", "size"] as const;
  for (const field of fields) {
    if (typeof fingerprint[field] !== "string" || !/^-?\d+$/u.test(fingerprint[field])) {
      throw new Error(`SQLite file fingerprint ${field} is invalid`);
    }
  }
  if (typeof fingerprint.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(fingerprint.sha256)) {
    throw new Error("SQLite file fingerprint sha256 is invalid");
  }
  return {
    birthtimeNs: BigInt(fingerprint.birthtimeNs as string),
    ctimeNs: BigInt(fingerprint.ctimeNs as string),
    dev: BigInt(fingerprint.dev as string),
    ino: BigInt(fingerprint.ino as string),
    mtimeNs: BigInt(fingerprint.mtimeNs as string),
    sha256: fingerprint.sha256,
    size: BigInt(fingerprint.size as string),
  };
}

export function parseSqliteFileGeneration(serialized: string): SqliteFileGeneration {
  const generation: unknown = JSON.parse(serialized);
  if (!isRecord(generation)) {
    throw new Error("SQLite file generation must be an object");
  }
  return {
    database: parseFileFingerprint(generation.database),
    ...(generation.journal === undefined
      ? {}
      : { journal: parseFileFingerprint(generation.journal) }),
    ...(generation.wal === undefined ? {} : { wal: parseFileFingerprint(generation.wal) }),
  };
}
