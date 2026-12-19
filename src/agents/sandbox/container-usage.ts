import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { createDeferredCore, type Deferred } from "../../shared/deferred.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { listExecSessionsForCancellation, waitForExecSession } from "../bash-process-registry.js";
import type { SandboxRegistryEntry } from "./registry.types.js";

const uses = new Map<string, number>();
const idle = new Map<string, Deferred>();
const usageKey = (scopeKey: string) => JSON.stringify([resolveOpenClawStateSqlitePath(), scopeKey]);

export function retainSandboxContainerUsage(scopeKey: string): () => void {
  const key = usageKey(scopeKey);
  uses.set(key, (uses.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const remaining = uses.get(key)! - 1;
    if (remaining) {
      uses.set(key, remaining);
    } else {
      uses.delete(key);
      idle.get(key)?.resolve();
      idle.delete(key);
    }
  };
}

export async function waitForSandboxContainerUsage(
  entry: SandboxRegistryEntry,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const key = usageKey(entry.sessionKey);
  while (uses.has(key)) {
    let pending = idle.get(key);
    if (!pending) {
      pending = createDeferredCore();
      idle.set(key, pending);
    }
    await racePromiseWithAbortSignal(pending.promise, signal);
  }
  await racePromiseWithAbortSignal(
    Promise.all(
      listExecSessionsForCancellation()
        .filter((session) => session.sandboxContainerName === entry.containerName)
        .map(waitForExecSession),
    ),
    signal,
  );
  if (hasActiveContainerUsage(entry)) {
    throw new Error("Legacy sandbox execution cleanup is uncertain; recovery retained");
  }
}

export function isSandboxContainerInUse(scopeKey: string): boolean {
  return uses.has(usageKey(scopeKey));
}

export function hasActiveContainerUsage(entry: SandboxRegistryEntry): boolean {
  return (
    isSandboxContainerInUse(entry.sessionKey) ||
    listExecSessionsForCancellation().some(
      (process) =>
        process.sandboxContainerName === entry.containerName &&
        (!process.exited ||
          process.finalizing ||
          process.cleanupUncertain ||
          process.finalizationFailed),
    )
  );
}
