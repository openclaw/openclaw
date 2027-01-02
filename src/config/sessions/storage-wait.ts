import { setTimeout as sleep } from "node:timers/promises";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { classifyStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-error.js";

const FIRST_RETRY_MS = 250;
const LONGEST_RETRY_MS = 5_000;
const TEMPORARY_FAILURES: ReadonlySet<unknown> = new Set([
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_FULL",
]);

export function isTemporaryStorageFailure(error: unknown): boolean {
  return collectNestedErrorCandidates(error).some((cause) =>
    TEMPORARY_FAILURES.has(classifyStorageFailure(cause)),
  );
}

export function isDiskFull(error: unknown): boolean {
  return collectNestedErrorCandidates(error).some(
    (cause) => classifyStorageFailure(cause) === "SQLITE_FULL",
  );
}

export type StorageWait = {
  signal: AbortSignal;
  onWait?: (error: unknown) => void;
  onDone?: () => void;
};

export async function saveWhenStorageAllows<T>(
  save: () => Promise<T>,
  signal: AbortSignal | undefined,
  options: {
    mayHaveSaved?: (error: unknown) => boolean;
    onWait?: (error: unknown) => void;
    tryOnceMoreOnAbort?: boolean;
  } = {},
): Promise<T> {
  for (let delay = FIRST_RETRY_MS; ; delay = Math.min(delay * 2, LONGEST_RETRY_MS)) {
    try {
      return await save();
    } catch (error) {
      if (
        !signal ||
        signal.aborted ||
        options.mayHaveSaved?.(error) ||
        !isTemporaryStorageFailure(error)
      ) {
        throw error;
      }
      options.onWait?.(error);
      await sleep(delay, undefined, { signal }).catch(() => {});
      if (signal.aborted) {
        if (options.tryOnceMoreOnAbort) {
          return await save();
        }
        throw error;
      }
    }
  }
}

const laterSaves = new WeakMap<
  Error,
  { key: string; save: () => Promise<void>; accepted?: true }
>();
const acceptedKeys = new Set<string>();

export function offerLaterSave(error: unknown, key: string, save: () => Promise<void>): void {
  if (error instanceof Error && isDiskFull(error) && !hasSqliteWorkerOutcomeUnknown(error)) {
    laterSaves.set(error, { key, save });
  }
}

export function acceptLaterSave(error: unknown, signal: AbortSignal): Promise<void> | undefined {
  const later = error instanceof Error ? laterSaves.get(error) : undefined;
  if (!later || later.accepted || acceptedKeys.has(later.key)) {
    return later && Promise.resolve();
  }
  later.accepted = true;
  acceptedKeys.add(later.key);
  return saveWhenStorageAllows(later.save, signal, {
    mayHaveSaved: hasSqliteWorkerOutcomeUnknown,
    tryOnceMoreOnAbort: true,
  }).finally(() => acceptedKeys.delete(later.key));
}
