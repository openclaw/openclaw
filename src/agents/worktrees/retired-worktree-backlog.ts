import fs from "node:fs";
import path from "node:path";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { isMissingPathError } from "../../infra/errno.js";
import {
  isRetiredCheckoutName,
  type RetiredCheckoutBacklog,
} from "./retired-worktree-cleanup-contract.js";

export function scanRetiredCheckoutBacklog(root: string): RetiredCheckoutBacklog {
  const directories: string[] = [];
  const listingDeadline =
    performance.now() + resolveTimeoutMs("agents.retired-worktree-backlog.listing-deadline", 500);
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
      if (!isMissingPathError(error)) {
        directoriesComplete = false;
      }
    }
  }
  visitDirectories(root, (parent) => {
    if (!parent.startsWith(".")) {
      const parentPath = path.join(root, parent);
      visitDirectories(parentPath, (entry) => {
        if (isRetiredCheckoutName(entry)) {
          directories.push(path.join(parentPath, entry));
        }
      });
    }
  });
  const result = {
    directories: directories.length,
    directoriesComplete,
    bytes: 0,
    bytesComplete: true,
  };
  const deadline =
    performance.now() +
    resolveTimeoutMs("agents.retired-worktree-backlog.scan-retired-checkout-backlog", 100);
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
  for (const directory of directories) {
    measure(directory);
    if (exhausted) {
      break;
    }
  }
  result.bytesComplete &&= directoriesComplete;
  return result;
}
