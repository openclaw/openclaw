import { realpath as realpathCallback, realpathSync } from "node:fs";
import { relative, resolve as resolvePath, sep } from "node:path";
import { promisify } from "node:util";
import { isPathRelativeEscape } from "@openclaw/fs-safe/path";

export function canonicalizePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// Callback fs.realpath walks components like realpathSync and preserves the
// input casing on case-insensitive volumes; fs/promises realpath returns the
// on-disk casing instead, which would split persisted skill-file identity.
const realpathAsync = promisify(realpathCallback);

export async function canonicalizePathAsync(path: string): Promise<string> {
  try {
    return await realpathAsync(path);
  } catch {
    return path;
  }
}

export function formatPathRelativeToCwdOrAbsolute(filePath: string, cwd: string): string {
  const resolvedCwd = resolvePath(cwd);
  const resolvedPath = resolvePath(resolvedCwd, filePath);
  const relativePath = relative(resolvedCwd, resolvedPath);
  return (isPathRelativeEscape(relativePath) ? resolvedPath : relativePath || ".")
    .split(sep)
    .join("/");
}
