import type { Stats } from "node:fs";
import {
  resolveSessionArchiveReadPathPrefix,
  SESSION_ARCHIVE_ZSTD_SUFFIX,
} from "./archive-compression.js";

export function resolveSessionArchiveReadPath(
  filePath: string,
  sourceStat: Pick<Stats, "size" | "mtimeMs">,
  cacheDir?: string,
): string {
  if (!filePath.endsWith(SESSION_ARCHIVE_ZSTD_SUFFIX)) {
    return filePath;
  }
  return `${resolveSessionArchiveReadPathPrefix(filePath, cacheDir)}${sourceStat.size}-${Math.trunc(sourceStat.mtimeMs)}.jsonl`;
}
