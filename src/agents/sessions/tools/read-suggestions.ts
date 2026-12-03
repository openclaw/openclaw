import type { Dirent } from "node:fs";
import { opendir as fsOpendir, readdir as fsReaddir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { hasErrnoCode } from "../../../infra/errors.js";
import { levenshteinDistance } from "../../../shared/levenshtein-distance.js";

/** A directory listing at or beyond this size skips suggestion scoring entirely. */
export const READ_SUGGESTION_ENTRY_LIMIT = 1024;

/**
 * Build the "Did you mean" suffix for a read target that was not found.
 *
 * The admission callback receives the resolved absolute path of every candidate, so a path rule is
 * judged on the file the suggestion would actually name rather than on a bare directory entry.
 */
export async function suggestLocalReadPaths(
  filePath: string,
  isAdmissible: (absolutePath: string) => boolean,
): Promise<string> {
  const parent = dirname(filePath);
  let entries: (string | Buffer)[];
  try {
    if (process.versions.bun) {
      // Bun's Dir iterator materializes the entire listing with Dirents. Ask for just names.
      entries = await fsReaddir(parent);
    } else {
      entries = [];
      const directory: AsyncIterable<Dirent<string | Buffer>> = await fsOpendir(parent, {
        // POSIX Node readdir breaks collation ties in raw byte order.
        // @ts-expect-error @types/node omits the buffer encoding for opendir.
        encoding: process.platform === "win32" ? "utf8" : "buffer",
      });
      for await (const { name } of directory) {
        entries.push(name);
        if (entries.length > READ_SUGGESTION_ENTRY_LIMIT) {
          break;
        }
      }
    }
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
      return "";
    }
    throw error;
  }
  if (entries.length > READ_SUGGESTION_ENTRY_LIMIT) {
    return " Path suggestions skipped because the directory is too large.";
  }
  const filename = basename(filePath);
  const requested = filename.toLowerCase();
  let maxDistance = Math.max(1, Math.floor(requested.length * 0.4));
  const matches: { entry: string; distance: number; name: string | Buffer }[] = [];
  for (const name of entries) {
    const entry = name.toString();
    if (entry === filename) {
      continue;
    }
    const distance = levenshteinDistance(requested, entry.toLowerCase(), maxDistance);
    if (distance !== null && isAdmissible(join(parent, entry))) {
      matches.push({ entry, distance, name });
      matches.sort(
        (left, right) =>
          left.distance - right.distance ||
          left.entry.localeCompare(right.entry) ||
          (Buffer.isBuffer(left.name) && Buffer.isBuffer(right.name)
            ? left.name.compare(right.name)
            : 0),
      );
      matches.length = Math.min(matches.length, 3);
      maxDistance = matches[2]?.distance ?? maxDistance;
    }
  }
  return matches.length ? ` Did you mean: ${matches.map(({ entry }) => entry).join(", ")}?` : "";
}
