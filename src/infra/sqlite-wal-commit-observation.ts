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
 * True when a commit lands before the deadline. Polls at the snapshot retry backoff
 * cadence. A writer that committed once and then died or went idle never answers,
 * so its caller keeps the byte-neutral copy. No mapping, lock or write touches the family.
 */
function observeSqliteWalCommit(
  pathname: string,
  wait: (step: number) => void,
  pending: () => boolean,
): boolean {
  let before = readCommitSignature(pathname);
  for (let step = 0; ; step += 1) {
    wait(Math.min(step, MAX_SNAPSHOT_ATTEMPTS - 2));
    const current = readCommitSignature(pathname);
    if (before !== undefined && current !== undefined && current !== before) {
      return true;
    }
    before ??= current;
    if (!pending()) {
      return false;
    }
  }
}

/**
 * A copy-retry predicate: the first failure on a qualifying family watches for one
 * more commit for as long as that failed copy took. A writer that commits that often
 * would invalidate the next copy too; one that does not lets the next copy succeed, so
 * the wait costs at most one copy's time and no IO. Later failures, and families that
 * cannot be read, keep every byte retry.
 */
export function stopWhileWalCommits<E>(
  pathname: string,
  qualifies: (error: E) => boolean,
  wait: (step: number) => void = waitForSnapshotRetrySync,
  now: () => number = performance.now.bind(performance),
) {
  const started = now();
  let observed = false;
  return (error: E) => {
    try {
      if (observed || !qualifies(error)) {
        return false;
      }
      observed = true;
      const failed = now();
      const deadline = failed + (failed - started);
      return observeSqliteWalCommit(pathname, wait, () => now() < deadline);
    } catch {
      return false;
    }
  };
}
