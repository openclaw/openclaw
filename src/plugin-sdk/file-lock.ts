import fs from "node:fs/promises";
import {
  acquireFileLock as acquireFsSafeFileLock,
  drainFileLockManagerForTest,
  resetFileLockManagerForTest,
} from "@openclaw/fs-safe/file-lock";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  inspectStaleLockOwner,
  isLockOwnerDefinitelyStale,
  shouldRemoveDeadOwnerOrExpiredLock,
} from "../infra/stale-lock-file.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";

export type FileLockOptions = {
  retries: {
    retries: number;
    factor: number;
    minTimeout: number;
    maxTimeout: number;
    randomize?: boolean;
  };
  stale: number;
  staleRecovery?: "fail-closed" | "remove-if-unchanged" | "remove-if-definitely-stale";
  reentrantOwner?: string;
  assertResourceUnborrowed?: (targetPath: string) => void;
  assertAcquireAllowed?: () => void;
};

export type FileLockHandle = {
  lockPath: string;
  release: () => Promise<void>;
};

export const FILE_LOCK_TIMEOUT_ERROR_CODE = "file_lock_timeout";
export const FILE_LOCK_STALE_ERROR_CODE = "file_lock_stale";

export type FileLockTimeoutError = Error & {
  code: typeof FILE_LOCK_TIMEOUT_ERROR_CODE;
  lockPath: string;
};

export type FileLockStaleError = Error & {
  code: typeof FILE_LOCK_STALE_ERROR_CODE;
  lockPath: string;
};

const FILE_LOCK_MANAGER_KEY = "openclaw.plugin-sdk.file-lock";
const STALE_FILE_LOCK_RECLAIM_MANAGER_KEY = "openclaw.plugin-sdk.stale-file-lock-reclaim";
let currentProcessStartTime: number | null | undefined;

function getCurrentProcessStartTime(): number | null {
  if (currentProcessStartTime === undefined) {
    currentProcessStartTime = getFileLockProcessStartTime(process.pid);
  }
  return currentProcessStartTime;
}

function createCurrentProcessLockPayload(): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    pid: process.pid,
    createdAt: new Date().toISOString(),
  };
  const starttime = getCurrentProcessStartTime();
  if (starttime !== null) {
    payload.starttime = starttime;
  }
  return payload;
}

function sameStatValue(left: number | bigint, right: number | bigint): boolean {
  return typeof left === typeof right ? left === right : BigInt(left) === BigInt(right);
}

function sameFileIdentity(
  left: { dev: number | bigint; ino: number | bigint },
  right: { dev: number | bigint; ino: number | bigint },
): boolean {
  if (!sameStatValue(left.ino, right.ino)) {
    return false;
  }
  if (sameStatValue(left.dev, right.dev)) {
    return true;
  }
  return (
    process.platform === "win32" &&
    (left.dev === 0 || left.dev === 0n || right.dev === 0 || right.dev === 0n)
  );
}

async function isSameRegularFile(
  filePath: string,
  observed: { dev: number | bigint; ino: number | bigint },
): Promise<boolean> {
  try {
    const current = await fs.lstat(filePath, { bigint: true });
    return current.isFile() && sameFileIdentity(current, observed);
  } catch {
    return false;
  }
}

function normalizeLockError(
  err: unknown,
  staleOwner: ReturnType<typeof inspectStaleLockOwner> = null,
): never {
  if ((err as { code?: unknown }).code === FILE_LOCK_TIMEOUT_ERROR_CODE) {
    throw Object.assign(new Error((err as Error).message), {
      code: FILE_LOCK_TIMEOUT_ERROR_CODE,
      lockPath: (err as { lockPath?: string }).lockPath ?? "",
    }) as FileLockTimeoutError;
  }
  if ((err as { code?: unknown }).code === FILE_LOCK_STALE_ERROR_CODE) {
    const detail = staleOwner
      ? ` [${staleOwner.reason} pid=${staleOwner.pid} recorded-start=${staleOwner.recordedStarttime ?? "unknown"} observed-start=${staleOwner.observedStarttime ?? "unknown"}]`
      : "";
    throw Object.assign(new Error(`${(err as Error).message}${detail}`), {
      code: FILE_LOCK_STALE_ERROR_CODE,
      lockPath: (err as { lockPath?: string }).lockPath ?? "",
    }) as FileLockStaleError;
  }
  throw err;
}

export function resetFileLockStateForTest(): void {
  resetFileLockManagerForTest(FILE_LOCK_MANAGER_KEY, FILE_LOCK_MANAGER_KEY);
}

export async function drainFileLockStateForTest(): Promise<void> {
  await drainFileLockManagerForTest(FILE_LOCK_MANAGER_KEY, FILE_LOCK_MANAGER_KEY);
}

export async function acquireFileLock(
  filePath: string,
  options: FileLockOptions,
): Promise<FileLockHandle> {
  options.assertAcquireAllowed?.();
  options.assertResourceUnborrowed?.(filePath);
  const staleRecovery = options.staleRecovery ?? "remove-if-unchanged";
  let staleOwner: ReturnType<typeof inspectStaleLockOwner> = null;
  try {
    const lock = await acquireFsSafeFileLock(filePath, {
      managerKey: FILE_LOCK_MANAGER_KEY,
      staleMs: options.stale,
      retry: options.retries,
      staleRecovery:
        staleRecovery === "remove-if-definitely-stale" ? "remove-if-unchanged" : staleRecovery,
      reentrantOwner: options.reentrantOwner,
      payload: () => {
        options.assertAcquireAllowed?.();
        options.assertResourceUnborrowed?.(filePath);
        return createCurrentProcessLockPayload();
      },
      shouldReclaim: (params) => {
        options.assertAcquireAllowed?.();
        if (staleRecovery === "fail-closed") {
          staleOwner = inspectStaleLockOwner({ payload: asNullableRecord(params.payload) });
          return staleOwner !== null;
        }
        if (staleRecovery === "remove-if-definitely-stale") {
          return isLockOwnerDefinitelyStale({ payload: asNullableRecord(params.payload) });
        }
        return shouldRemoveDeadOwnerOrExpiredLock({
          payload: asNullableRecord(params.payload),
          staleMs: params.staleMs,
          nowMs: params.nowMs,
        });
      },
      ...(staleRecovery === "remove-if-unchanged" || staleRecovery === "remove-if-definitely-stale"
        ? {
            shouldRemoveStaleLock: (snapshot: {
              payload: unknown;
              normalizedTargetPath: string;
            }) => {
              options.assertAcquireAllowed?.();
              options.assertResourceUnborrowed?.(snapshot.normalizedTargetPath);
              if (staleRecovery === "remove-if-definitely-stale") {
                return isLockOwnerDefinitelyStale({ payload: asNullableRecord(snapshot.payload) });
              }
              return shouldRemoveDeadOwnerOrExpiredLock({
                payload: asNullableRecord(snapshot.payload),
                staleMs: options.stale,
              });
            },
          }
        : {}),
    });
    const targetPath = lock.lockPath.slice(0, -".lock".length);
    try {
      options.assertResourceUnborrowed?.(targetPath);
    } catch (error) {
      await lock.release();
      throw error;
    }
    return {
      lockPath: lock.lockPath,
      release: async () => {
        options.assertResourceUnborrowed?.(targetPath);
        await lock.release();
      },
    };
  } catch (err) {
    return normalizeLockError(err, staleOwner);
  }
}

export type StaleFileLockReclaimResult = "missing" | "removed" | "retained";

export async function reclaimDefinitelyStaleFileLock(
  lockPath: string,
): Promise<StaleFileLockReclaimResult> {
  let observed: { dev: number | bigint; ino: number | bigint; isFile: () => boolean };
  try {
    observed = await fs.lstat(lockPath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return "missing";
    }
    throw err;
  }
  if (!observed.isFile()) {
    return "retained";
  }

  const ownerIsDefinitelyStale = async (payload: unknown) =>
    (await isSameRegularFile(lockPath, observed)) &&
    isLockOwnerDefinitelyStale({ payload: asNullableRecord(payload) });
  const targetPath = lockPath.endsWith(".lock") ? lockPath.slice(0, -".lock".length) : lockPath;
  try {
    const reclaimed = await acquireFsSafeFileLock(targetPath, {
      managerKey: STALE_FILE_LOCK_RECLAIM_MANAGER_KEY,
      lockPath,
      staleMs: 0,
      retry: { retries: 0 },
      staleRecovery: "remove-if-unchanged",
      payload: createCurrentProcessLockPayload,
      shouldReclaim: ({ payload }) => ownerIsDefinitelyStale(payload),
      shouldRemoveStaleLock: ({ payload }) => ownerIsDefinitelyStale(payload),
    });
    await reclaimed.release();
    return "removed";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === FILE_LOCK_TIMEOUT_ERROR_CODE || code === FILE_LOCK_STALE_ERROR_CODE) {
      return "retained";
    }
    throw err;
  }
}

export async function withFileLock<T>(
  filePath: string,
  options: FileLockOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const lock = await acquireFileLock(filePath, options);
  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: await fn() };
  } catch (error) {
    outcome = { error };
  }
  try {
    await lock.release();
  } catch (error) {
    if ("error" in outcome) {
      throw new AggregateError(
        [outcome.error, error],
        "File operation failed and lock release is unresolved",
        { cause: error },
      );
    }
    throw error;
  }
  if ("error" in outcome) {
    throw outcome.error;
  }
  return outcome.value;
}
