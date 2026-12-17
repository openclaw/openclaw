import fs from "node:fs/promises";
import path from "node:path";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { isNotFoundPathError } from "@openclaw/fs-safe/path";
import { root, type Root } from "@openclaw/fs-safe/root";

export async function observationPrefixKind(
  authority: Root,
  relative: string,
  signal: AbortSignal,
): Promise<"directory" | "symlink" | "other" | "missing"> {
  const entries = authority.entries("./" + relative, { symlinks: "reject", maxEntries: 1, signal });
  try {
    await entries.next();
    return "directory";
  } catch (error) {
    if (error instanceof FsSafeError) {
      if (error.code === "symlink") {
        return "symlink";
      }
      if (error.code === "not-file") {
        return "other";
      }
      if (error.code === "not-found") {
        return "missing";
      }
    }
    throw error;
  } finally {
    await entries.return?.();
  }
}

export async function admitObservationRoot(
  boundary: string,
  hardlinks: "allow" | "reject" = "reject",
): Promise<Root> {
  const absolute = path.resolve(boundary);
  let ancestor = path.parse(absolute).root;
  for (const component of path.relative(ancestor, absolute).split(path.sep).filter(Boolean)) {
    const candidate = path.join(ancestor, component);
    try {
      const stat = await fs.lstat(candidate);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        break;
      }
      ancestor = candidate;
    } catch (error) {
      if (!isNotFoundPathError(error)) {
        throw error;
      }
      break;
    }
  }
  return await root(ancestor, { symlinks: "reject", hardlinks });
}
