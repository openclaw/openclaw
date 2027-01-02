import { realpath, realpathSync } from "node:fs";
import { relative, resolve as resolvePath, sep } from "node:path";
import { promisify } from "node:util";
import { isPathRelativeEscape } from "@openclaw/fs-safe/path";

const realpathAsync = promisify(realpath);

export function canonicalizePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export async function canonicalizePathAsync(path: string): Promise<string> {
  try {
    // Callback fs.realpath (not fs.promises.realpath, which is the native
    // variant) so spelling matches canonicalizePath on case-insensitive
    // filesystems instead of rewriting to the on-disk casing.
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
