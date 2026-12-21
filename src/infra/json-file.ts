import fs from "node:fs";
import path from "node:path";
import { resolvePathPrefixSync } from "@openclaw/fs-safe/advanced";
import { tryReadJsonSync } from "@openclaw/fs-safe/json";
import { hasNodeErrorCode } from "@openclaw/fs-safe/path";
import { writeJsonSync } from "./json-files.js";

function resolveJsonSaveTarget(pathname: string): string {
  if (!fs.lstatSync(pathname, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return pathname;
  }
  const resolved = resolvePathPrefixSync(pathname);
  const target = [resolved.existingPath, ...resolved.unresolvedSegments].join(path.sep);
  fs.statSync(path.dirname(target));
  return target;
}

export function writeJsonTarget(pathname: string, data: unknown): void {
  writeJsonSync(resolveJsonSaveTarget(pathname), data);
}

export function loadJsonFileThroughSymlink(pathname: string): unknown {
  let resolved: string;
  try {
    resolved = fs.realpathSync(pathname);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].some((code) => hasNodeErrorCode(error, code))) {
      return undefined;
    }
    throw error;
  }
  return tryReadJsonSync(resolved) ?? undefined;
}
