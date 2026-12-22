import fs from "node:fs/promises";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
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

const pendingReads = new Map<string, Promise<string>>();

async function readImportantUsageCapacity(targetPath: string): Promise<string> {
  const resolvedPath = await fs.realpath(targetPath);
  const { stdout } = await runExec(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", SCRIPT, resolvedPath],
    {
      timeoutMs: resolveTimeoutMs("infra.macos-purgeable-disk", 3_000),
      maxBuffer: 1024,
      logOutput: false,
    },
  );
  return stdout.trim();
}

/**
 * For display only: macOS does not promise to purge for a plain write, so capacity checks must
 * keep using `tryReadDiskSpace`. Symlinks are resolved first because statfs follows them and NSURL
 * does not. Callers share a read that is still running.
 */
export async function tryReadDiskAvailableWithPurgeable(
  targetPath: string,
  disk: { availableBytes: number; totalBytes: number },
): Promise<number | undefined> {
  if (process.platform !== "darwin") {
    return undefined;
  }
  let pending = pendingReads.get(targetPath);
  if (!pending) {
    pending = readImportantUsageCapacity(targetPath).finally(() => pendingReads.delete(targetPath));
    pendingReads.set(targetPath, pending);
  }
  try {
    const bytes = Math.min(Number(await pending), disk.totalBytes);
    return Number.isSafeInteger(bytes) && bytes > disk.availableBytes ? bytes : undefined;
  } catch {
    return undefined;
  }
}
