import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { listExecSessionsForCancellation } from "../bash-process-registry.js";
import type { SandboxRegistryEntry } from "./registry.types.js";

const uses = new Map<string, Set<() => void>>();
const usageKey = (scopeKey: string) => JSON.stringify([resolveOpenClawStateSqlitePath(), scopeKey]);

export function retainSandboxContainerUsage(scopeKey: string): () => void {
  const key = usageKey(scopeKey);
  let active = uses.get(key);
  if (!active) {
    active = new Set();
    uses.set(key, active);
  }
  const release = () => {
    if (active.delete(release) && !active.size) {
      uses.delete(key);
    }
  };
  active.add(release);
  return release;
}

export function isSandboxContainerInUse(scopeKey: string): boolean {
  return uses.has(usageKey(scopeKey));
}

export function hasActiveContainerUsage(entry: SandboxRegistryEntry): boolean {
  return hasOtherActiveContainerUsage(entry, undefined);
}

export function hasOtherActiveContainerUsage(
  entry: SandboxRegistryEntry,
  setupUse: (() => void) | undefined,
): boolean {
  const active = uses.get(usageKey(entry.sessionKey));
  return (
    Boolean(active && (active.size > 1 || !setupUse || !active.has(setupUse))) ||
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
