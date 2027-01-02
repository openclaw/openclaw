import { setTimeout as sleep } from "node:timers/promises";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { classifyStorageFailure } from "../../infra/sqlite-error-diagnostics.js";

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

export async function saveWhenStorageAllows<T>(
  save: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  for (let delay = FIRST_RETRY_MS; ; delay = Math.min(delay * 2, LONGEST_RETRY_MS)) {
    try {
      return await save();
    } catch (error) {
      if (!signal || signal.aborted || !isTemporaryStorageFailure(error)) {
        throw error;
      }
      await sleep(delay, undefined, { signal }).catch(() => {});
      if (signal.aborted) {
        throw error;
      }
    }
  }
}
