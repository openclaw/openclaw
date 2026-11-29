// Observes whether a WAL family is still receiving commits, with plain reads only.
import fs from "node:fs";
import { hasErrnoCode } from "./errno.js";
import { MAX_SNAPSHOT_ATTEMPTS, waitForSnapshotRetrySync } from "./sqlite-snapshot-policy.js";

const WAL_INDEX_HEADER_COPY_BYTES = 48;
const WAL_HEADER_BYTES = 32;

function readPrefix(pathname: string, length: number) {
  let descriptor: number;
  try {
    descriptor = fs.openSync(pathname, "r");
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
  try {
    const bytes = Buffer.alloc(length);
    const read = fs.readSync(descriptor, bytes, 0, length, 0);
    return { bytes: bytes.subarray(0, read), size: fs.fstatSync(descriptor).size };
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Only a commit changes the WAL index frame count, page count, frame checksum or
 * salts, or the WAL length and header. A native open that rebuilds an abandoned
 * index resets iChange and the header checksum but none of these. A torn index
 * header (the two copies differ) is no observation.
 */
function readCommitSignature(pathname: string): string | undefined {
  const index = readPrefix(`${pathname}-shm`, WAL_INDEX_HEADER_COPY_BYTES * 2)?.bytes;
  const wal = readPrefix(`${pathname}-wal`, WAL_HEADER_BYTES);
  if (
    !index ||
    !wal ||
    index.length !== WAL_INDEX_HEADER_COPY_BYTES * 2 ||
    !index
      .subarray(0, WAL_INDEX_HEADER_COPY_BYTES)
      .equals(index.subarray(WAL_INDEX_HEADER_COPY_BYTES))
  ) {
    return undefined;
  }
  return `${index.subarray(16, 40).toString("hex")}:${wal.size}:${wal.bytes.toString("hex")}`;
}

/**
 * True when a commit lands within the snapshot retry backoff (about 550 ms in all).
 * A writer that committed once and then died or went idle never answers, so its
 * caller keeps the byte-neutral copy. No mapping, lock or write touches the family.
 */
function observeSqliteWalCommit(pathname: string, wait: (step: number) => void): boolean {
  let before = readCommitSignature(pathname);
  for (let step = 0; step + 1 < MAX_SNAPSHOT_ATTEMPTS; step += 1) {
    wait(step);
    const current = readCommitSignature(pathname);
    if (before !== undefined && current !== undefined && current !== before) {
      return true;
    }
    before ??= current;
  }
  return false;
}

/**
 * A copy-retry predicate: the first failure on a qualifying family waits for one more
 * commit. Later failures, and families that cannot be read, keep every byte retry.
 */
export function stopWhileWalCommits<E>(
  pathname: string,
  qualifies: (error: E) => boolean,
  wait: (step: number) => void = waitForSnapshotRetrySync,
) {
  let observed = false;
  return (error: E) => {
    try {
      if (observed || !qualifies(error)) {
        return false;
      }
      observed = true;
      return observeSqliteWalCommit(pathname, wait);
    } catch {
      return false;
    }
  };
}
