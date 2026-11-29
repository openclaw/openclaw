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
 * True when a commit lands before the deadline. Polls at the snapshot retry backoff
 * cadence. A writer that committed once and then died or went idle never answers,
 * so its caller keeps the byte-neutral copy. No mapping, lock or write touches the family.
 */
function observeSqliteWalCommit(
  pathname: string,
  wait: (step: number) => void,
  pending: () => boolean,
): boolean {
  let before = readIndexHeader(pathname);
  for (let step = 0; ; step += 1) {
    wait(Math.min(step, MAX_SNAPSHOT_ATTEMPTS - 2));
    if (!pending()) {
      return false;
    }
    const current = readIndexHeader(pathname);
    if (before && current && isCommit(before, current)) {
      return true;
    }
    before ??= current;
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
  // Each call ends one failed attempt, so the previous call (or creation) starts the next.
  let attemptStarted = now();
  let observed = false;
  return (error: E) => {
    const failed = now();
    const copyTook = failed - attemptStarted;
    try {
      if (observed || !qualifies(error)) {
        return false;
      }
      observed = true;
      return observeSqliteWalCommit(pathname, wait, () => now() < failed + copyTook);
    } catch {
      return false;
    } finally {
      attemptStarted = now();
    }
  };
}
