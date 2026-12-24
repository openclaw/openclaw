import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import { resolvePathViaExistingAncestorSync } from "./boundary-path.js";
import { ignoreMissingPath } from "./errno.js";
import { sameFsObject } from "./path-case.js";

export function resolveUpdateSqlitePath(pathname: string): string {
  try {
    return realpathSync.native(pathname);
  } catch (error) {
    ignoreMissingPath(error);
    return resolvePathViaExistingAncestorSync(pathname);
  }
}

export async function sameUpdateStateDirectory(left: string, right: string): Promise<boolean> {
  const a = resolveUpdateSqlitePath(left);
  const b = resolveUpdateSqlitePath(right);
  if (a === b) {
    return true;
  }
  const stat = (dir: string) => fs.stat(dir, { bigint: true }).catch(ignoreMissingPath);
  const [first, second] = await Promise.all([stat(a), stat(b)]);
  return Boolean(
    first?.isDirectory() &&
    second?.isDirectory() &&
    first.ino !== 0n &&
    (process.platform !== "win32" || first.dev !== 0n) &&
    sameFsObject(first, second),
  );
}
