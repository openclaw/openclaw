import fs from "node:fs";
import path from "node:path";
import { hasErrnoCode } from "../../infra/errno.js";
import {
  isRetiredCheckoutName,
  isWorktreeRepositoryFingerprint,
  retiredCheckoutInventoryKey,
  type RetiredCheckoutBacklog,
} from "./retired-worktree-cleanup-contract.js";

export function scanRetiredCheckoutBacklog(
  root: string,
  customRoot?: string,
): RetiredCheckoutBacklog {
  const directories = new Map<string, string>();
  const listingDeadline = performance.now() + 500;
  let directoriesComplete = true;
  function visitDirectories(directory: string, visit: (name: string) => void): void {
    try {
      const handle = fs.opendirSync(directory);
      try {
        while (performance.now() < listingDeadline) {
          const entry = handle.readSync();
          if (!entry) {
            return;
          }
          if (entry.isDirectory()) {
            visit(entry.name);
          }
        }
        directoriesComplete = false;
      } finally {
        handle.closeSync();
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        directoriesComplete = false;
      }
    }
  }
  for (const storage of customRoot ? [customRoot, root] : [root]) {
    visitDirectories(storage, (parent) => {
      if (
        storage === customRoot ? !isWorktreeRepositoryFingerprint(parent) : parent.startsWith(".")
      ) {
        return;
      }
      const parentPath = path.join(storage, parent);
      visitDirectories(parentPath, (entry) => {
        if (isRetiredCheckoutName(entry)) {
          const directory = path.join(parentPath, entry);
          const stat = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
          if (stat?.isDirectory()) {
            directories.set(retiredCheckoutInventoryKey(directory, stat), directory);
          }
        }
      });
    });
  }
  const result = {
    directories: directories.size,
    directoriesComplete,
    bytes: 0,
    bytesComplete: true,
  };
  const deadline = performance.now() + 100;
  let remaining = 16_384;
  let exhausted = false;
  function measure(target: string, device?: number): void {
    if (remaining-- <= 0 || performance.now() >= deadline) {
      exhausted = true;
      result.bytesComplete = false;
      return;
    }
    try {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat || (device !== undefined && stat.dev !== device)) {
        result.bytesComplete = false;
        return;
      }
      if (stat.isFile()) {
        result.bytes += stat.size;
      } else if (stat.isDirectory()) {
        const handle = fs.opendirSync(target);
        try {
          let entry;
          while (!exhausted && (entry = handle.readSync())) {
            measure(path.join(target, entry.name), stat.dev);
          }
        } finally {
          handle.closeSync();
        }
      }
    } catch {
      result.bytesComplete = false;
    }
  }
  for (const directory of directories.values()) {
    measure(directory);
    if (exhausted) {
      break;
    }
  }
  result.bytesComplete &&= directoriesComplete;
  return result;
}
