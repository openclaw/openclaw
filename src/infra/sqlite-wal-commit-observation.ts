// Observes whether a WAL family is still receiving commits, with plain reads only.
import fs from "node:fs";
import { hasErrnoCode } from "./errno.js";
import { MAX_SNAPSHOT_ATTEMPTS, waitForSnapshotRetrySync } from "./sqlite-snapshot-policy.js";

const WAL_INDEX_HEADER_COPY_BYTES = 48;
// mxFrame, nPage, aFrameCksum and aSalt of the first header copy (native byte order).
const COMMIT_FIELDS = [16, 40] as const;
const FRAME_COUNT = [16, 20] as const;

function readIndexHeader(pathname: string): Buffer | undefined {
  let descriptor: number;
  try {
    descriptor = fs.openSync(`${pathname}-shm`, "r");
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
  try {
    const header = Buffer.alloc(WAL_INDEX_HEADER_COPY_BYTES * 2);
    const read = fs.readSync(descriptor, header, 0, header.length, 0);
    // A torn header (the two copies differ) is no observation.
    const first = header.subarray(0, WAL_INDEX_HEADER_COPY_BYTES);
    return read === header.length && first.equals(header.subarray(WAL_INDEX_HEADER_COPY_BYTES))
      ? first
      : undefined;
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Only a commit publishes new commit fields with frames in the WAL. A cache spill
 * writes frames without publishing them, a truncating checkpoint resets the frame
 * count to zero, and a native open that rebuilds an abandoned index resets only
 * iChange and the header checksum, so none of them count.
 */
function isCommit(before: Buffer, after: Buffer): boolean {
  return (
    !after.subarray(...COMMIT_FIELDS).equals(before.subarray(...COMMIT_FIELDS)) &&
    after.subarray(...FRAME_COUNT).some((byte) => byte !== 0)
  );
}

/**
 * True when a commit lands within the snapshot retry backoff (10, 20, 40, then 80 ms
 * polls; 550 ms in all). A writer that committed once and then died or went idle never
 * answers, so its caller keeps the byte-neutral copy. No mapping, lock or write touches
 * the family.
 */
function observeSqliteWalCommit(pathname: string, wait: (step: number) => void): boolean {
  let before = readIndexHeader(pathname);
  for (let step = 0; step + 1 < MAX_SNAPSHOT_ATTEMPTS; step += 1) {
    wait(step);
    const current = readIndexHeader(pathname);
    if (before && current && isCommit(before, current)) {
      return true;
    }
    before ??= current;
  }
  return false;
}

/**
 * A copy-retry predicate: the first failure on a qualifying family watches once for
 * one more commit within the retry backoff. Later failures, and families that cannot
 * be read, keep every byte retry.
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
