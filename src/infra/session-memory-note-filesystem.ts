import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { retainCurrentWorkerNativeSection } from "@openclaw/worker-runtime/worker";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { hasErrnoCode } from "./errno.js";
import { settleWithCleanup } from "./error-graph-internal.js";
import { acquireFileLock, type FileLockHandle } from "./file-lock.js";
import {
  SESSION_MEMORY_LOCK_WAIT_MS,
  type FsSafeSessionMemoryCommand,
} from "./fs-safe-copy-worker-contract.js";
import { root } from "./fs-safe.js";

async function retryLockRelease(lock: FileLockHandle): Promise<void> {
  for (let delay = 1_000; ; delay = Math.min(delay * 2, 30_000)) {
    await setTimeout(delay, undefined, { ref: false });
    try {
      await lock.release();
      return;
    } catch {}
  }
}

export async function writeSessionMemoryNote(
  { memoryDir, basename, content }: FsSafeSessionMemoryCommand,
  throwIfCancelled: () => void,
): Promise<string> {
  const memoryRoot = await root(memoryDir);
  const finish = retainCurrentWorkerNativeSection();
  const lock = await acquireFileLock(path.join(memoryDir, ".session-memory"), {
    retries: {
      retries:
        resolveTimeoutMs(
          "infra.fs-safe-copy-worker-contract.session-memory-lock-wait",
          SESSION_MEMORY_LOCK_WAIT_MS,
        ) / 25,
      factor: 1,
      minTimeout: 25,
      maxTimeout: 25,
    },
    stale: 30_000,
    staleRecovery: "remove-if-definitely-stale",
    assertAcquireAllowed: throwIfCancelled,
  }).catch((error: unknown) => {
    finish();
    throw error;
  });
  const write = async () => {
    for (let suffix = 1; ; suffix += 1) {
      throwIfCancelled();
      const filename = suffix === 1 ? `${basename}.md` : `${basename}-${suffix}.md`;
      const filePath = path.join(memoryDir, filename);
      try {
        await fs.access(filePath);
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
        throwIfCancelled();
        await memoryRoot.create(filename, content, {
          encoding: "utf-8",
          atomic: true,
          assertBeforeMutation: throwIfCancelled,
        });
        return filePath;
      }
    }
  };
  return await settleWithCleanup(
    write(),
    async () => {
      try {
        await lock.release();
      } catch (error) {
        void retryLockRelease(lock).finally(finish);
        throw error;
      }
      finish();
    },
    "File operation failed and lock release is unresolved",
  );
}
