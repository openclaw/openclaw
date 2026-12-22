import fs from "node:fs/promises";
import { runExec } from "../process/exec.js";

const SCRIPT = [
  "function run(argv) {",
  "  ObjC.import('Foundation');",
  "  var value = Ref();",
  "  var url = $.NSURL.fileURLWithPath(argv[0]);",
  "  var key = $.NSURLVolumeAvailableCapacityForImportantUsageKey;",
  "  return url.getResourceValueForKeyError(value, key, null) ? String(ObjC.unwrap(value[0])) : '';",
  "}",
].join("\n");

/**
 * For display only: macOS does not promise to purge for a plain write, so capacity checks must
 * keep using `tryReadDiskSpace`.
 */
export async function tryReadDiskAvailableWithPurgeable(
  targetPath: string,
  disk: { availableBytes: number; totalBytes: number },
): Promise<number | undefined> {
  if (process.platform !== "darwin") {
    return undefined;
  }
  try {
    // statfs follows symlinks but NSURL does not, so a linked directory would name another volume.
    const resolvedPath = await fs.realpath(targetPath);
    const { stdout } = await runExec(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", SCRIPT, resolvedPath],
      { timeoutMs: 3_000, maxBuffer: 1024, logOutput: false },
    );
    const bytes = Math.min(Number(stdout.trim()), disk.totalBytes);
    return Number.isSafeInteger(bytes) && bytes > disk.availableBytes ? bytes : undefined;
  } catch {
    return undefined;
  }
}
