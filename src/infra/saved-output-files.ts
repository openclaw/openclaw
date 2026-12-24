import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  utimesSync,
  type Stats,
} from "node:fs";
import { opendir } from "node:fs/promises";
import path from "node:path";
import {
  LOOSE_EXEC_OUTPUT,
  OUTPUT_FOLDER,
  PREVIOUS_FOLDER_FILE,
} from "../shared/saved-output-expiry.js";
import { hasErrnoCode } from "./errno.js";
import { SCRATCH_DELETE_BATCH_SIZE } from "./scratch-cleanup-tree.js";

export type SavedOutputRequest = { type: "saved-output"; root: string } & (
  | { operation: "list"; directory: string }
  | {
      operation: "expire";
      names: readonly string[];
      running: ReadonlySet<string>;
      cutoff: number;
    }
);
export type SavedOutputResult = {
  type: "saved-output";
  names: string[];
  processed: number;
  skippedLive: number;
  entriesRemoved: number;
  filesRemoved: number;
  bytesRemoved: number;
  errors: string[];
};

const isOwn = (stat: Stats) =>
  typeof process.getuid !== "function" || stat.uid === process.getuid();

async function listSavedOutput(root: string, directory: string): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of await opendir(root)) {
    if (LOOSE_EXEC_OUTPUT.test(entry.name)) {
      names.push(entry.name);
    }
  }
  const parent = lstatSync(path.join(root, directory), { throwIfNoEntry: false });
  if (
    parent?.isDirectory() &&
    isOwn(parent) &&
    (process.platform === "win32" || (parent.mode & 0o077) === 0)
  ) {
    for await (const entry of await opendir(path.join(root, directory))) {
      if (OUTPUT_FOLDER.test(entry.name)) {
        names.push(path.join(directory, entry.name));
      }
    }
  }
  return names;
}

function protectsPreviousFolder(entry: string, link: string): boolean {
  const previous = readFileSync(link, "utf8");
  return OUTPUT_FOLDER.test(previous) && existsSync(path.join(path.dirname(entry), previous));
}

function readExpired(entry: string, cutoff: number) {
  const stat = lstatSync(entry);
  if (!isOwn(stat) || stat.mtimeMs >= cutoff) {
    return undefined;
  }
  if (stat.isFile()) {
    return { files: [{ file: entry, size: stat.size }] };
  }
  if (!stat.isDirectory()) {
    return undefined;
  }
  const files: { file: string; size: number }[] = [];
  for (const name of readdirSync(entry)) {
    const file = path.join(entry, name);
    const child = lstatSync(file);
    if (!child.isFile() || child.mtimeMs >= cutoff) {
      return undefined;
    }
    if (name === PREVIOUS_FOLDER_FILE && protectsPreviousFolder(entry, file)) {
      return undefined;
    }
    files.push({ file, size: child.size });
  }
  return { files, folder: stat };
}

export async function runSavedOutputRequest(
  request: SavedOutputRequest,
  assertCurrent: () => void,
): Promise<SavedOutputResult> {
  const result: SavedOutputResult = {
    type: "saved-output",
    names: [],
    processed: 0,
    skippedLive: 0,
    entriesRemoved: 0,
    filesRemoved: 0,
    bytesRemoved: 0,
    errors: [],
  };
  if (request.operation === "list") {
    result.names = await listSavedOutput(request.root, request.directory);
    return result;
  }
  let removals = 0;
  const isFull = () => removals >= SCRATCH_DELETE_BATCH_SIZE;
  for (const name of request.names) {
    if (isFull()) {
      break;
    }
    assertCurrent();
    const entry = path.join(request.root, name);
    try {
      const expired = readExpired(entry, request.cutoff);
      if (expired && request.running.has(name)) {
        result.skippedLive++;
      } else if (expired) {
        const { files, folder } = expired;
        try {
          for (const { file, size } of files) {
            if (isFull()) {
              return result;
            }
            unlinkSync(file);
            removals++;
            result.filesRemoved++;
            result.bytesRemoved += size;
          }
          if (folder) {
            rmdirSync(entry);
            removals++;
          }
          result.entriesRemoved++;
        } finally {
          if (folder && existsSync(entry)) {
            utimesSync(entry, folder.atime, folder.mtime);
          }
        }
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTEMPTY")) {
        result.errors.push(`${entry}: ${String(error)}`);
      }
    }
    result.processed++;
  }
  return result;
}
