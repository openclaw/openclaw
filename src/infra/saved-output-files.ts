import {
  existsSync,
  lstatSync,
  opendirSync,
  rmdirSync,
  type Stats,
  unlinkSync,
  utimesSync,
} from "node:fs";
import path from "node:path";
import { LOOSE_EXEC_OUTPUT } from "../shared/saved-output-expiry.js";
import { hasErrnoCode } from "./errno.js";
import { SCRATCH_DELETE_BATCH_SIZE } from "./scratch-cleanup-tree.js";

export type SavedOutputOperation =
  | { operation: "refresh"; active: ReadonlyMap<string, number> }
  | { operation: "expire"; names: readonly string[]; cutoff: number };
export type SavedOutputRequest = SavedOutputOperation & {
  type: "saved-output";
  root: string;
  directory: string;
};
export type SavedOutputResult = {
  type: "saved-output";
  processed: number;
  entriesRemoved: number;
  filesRemoved: number;
  bytesRemoved: number;
  errors: string[];
};

const isOwn = (stat: Stats) =>
  typeof process.getuid !== "function" || stat.uid === process.getuid();

const isPrivateDir = (stat: Stats) =>
  stat.isDirectory() && isOwn(stat) && (process.platform === "win32" || (stat.mode & 0o077) === 0);

function refresh(entry: string, loose: boolean, activeAt: number) {
  const stat = lstatSync(entry);
  if ((loose ? stat.isFile() && isOwn(stat) : isPrivateDir(stat)) && stat.mtimeMs < activeAt) {
    utimesSync(entry, activeAt / 1000, activeAt / 1000);
  }
}

function expireFolder(
  entry: string,
  cutoff: number,
  limit: number,
  remove: (file: string, size: number) => void,
): "kept" | "partial" | "removed" {
  const folder = lstatSync(entry);
  if (!isPrivateDir(folder) || folder.mtimeMs >= cutoff) {
    return "kept";
  }
  const expired: { file: string; size: number }[] = [];
  let kept = false;
  let complete = false;
  const directory = opendirSync(entry);
  try {
    while (expired.length < limit) {
      const child = directory.readSync();
      if (!child) {
        complete = true;
        break;
      }
      const file = path.join(entry, child.name);
      const stat = lstatSync(file);
      if (stat.isFile() && stat.mtimeMs < cutoff) {
        expired.push({ file, size: stat.size });
      } else {
        kept = true;
      }
    }
  } finally {
    directory.closeSync();
  }
  try {
    for (const { file, size } of expired) {
      remove(file, size);
    }
    if (!complete || kept) {
      return complete ? "kept" : "partial";
    }
    rmdirSync(entry);
    return "removed";
  } finally {
    if (existsSync(entry)) {
      utimesSync(entry, folder.atime, folder.mtime);
    }
  }
}

export function runSavedOutputRequest(
  request: SavedOutputRequest,
  assertCurrent: () => void,
): SavedOutputResult {
  const result: SavedOutputResult = {
    type: "saved-output",
    processed: 0,
    entriesRemoved: 0,
    filesRemoved: 0,
    bytesRemoved: 0,
    errors: [],
  };
  const parent = lstatSync(path.join(request.root, request.directory), { throwIfNoEntry: false });
  const usesFolders = parent !== undefined && isPrivateDir(parent);
  const visit = (name: string, action: (entry: string, loose: boolean) => void) => {
    assertCurrent();
    const loose = LOOSE_EXEC_OUTPUT.test(name);
    const entry = path.join(request.root, name);
    try {
      if (loose || usesFolders) {
        action(entry, loose);
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTEMPTY")) {
        result.errors.push(`${entry}: ${String(error)}`);
      }
    }
  };
  if (request.operation === "refresh") {
    for (const [name, activeAt] of request.active) {
      visit(name, (entry, loose) => refresh(entry, loose, activeAt));
    }
    return result;
  }
  const { cutoff } = request;
  let removals = 0;
  const remove = (file: string, size: number) => {
    unlinkSync(file);
    removals++;
    result.filesRemoved++;
    result.bytesRemoved += size;
  };
  for (const name of request.names) {
    if (removals >= SCRATCH_DELETE_BATCH_SIZE) {
      break;
    }
    let partial = false;
    visit(name, (entry, loose) => {
      if (loose) {
        const stat = lstatSync(entry);
        if (stat.isFile() && isOwn(stat) && stat.mtimeMs < cutoff) {
          remove(entry, stat.size);
          result.entriesRemoved++;
        }
        return;
      }
      const outcome = expireFolder(entry, cutoff, SCRATCH_DELETE_BATCH_SIZE - removals, remove);
      partial = outcome === "partial";
      if (outcome === "removed") {
        removals++;
        result.entriesRemoved++;
      }
    });
    if (partial) {
      break;
    }
    result.processed++;
  }
  return result;
}
