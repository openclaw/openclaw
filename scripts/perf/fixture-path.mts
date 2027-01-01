import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

export function resolveFixturePath(input: string, links = new Set<string>()): string {
  const dirname = path.dirname(input);
  try {
    // macOS realpath can collapse file/.. before checking that file is a directory.
    lstatSync(input);
    return realpathSync.native(input);
  } catch (error) {
    if (
      dirname === input ||
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      throw error;
    }
  }
  const parent = resolveFixturePath(dirname, links);
  const resolved = path.join(parent, path.basename(input));
  if (!lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return resolved;
  }
  if (links.has(resolved)) {
    throw new Error(`Circular fixture path: ${resolved}`);
  }
  const target = readlinkSync(resolved);
  return resolveFixturePath(
    path.isAbsolute(target) ? target : `${parent}${path.sep}${target}`,
    new Set(links).add(resolved),
  );
}
