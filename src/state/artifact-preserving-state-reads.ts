import { AsyncLocalStorage } from "node:async_hooks";
import { isPathInside } from "@openclaw/fs-safe/path";
import { withStateDatabaseColdAdmissionAsync } from "../infra/gateway-state-owner-cold-admission.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "./openclaw-state-db-contract.js";

export const artifactPreservingReads = resolveGlobalSingleton(
  Symbol.for("openclaw.artifactPreservingStateReads"),
  () =>
    new AsyncLocalStorage<
      | {
          agentDatabases: boolean;
          /** Private state trees the inspection owns and may write (Doctor lint's image). */
          privateRoots: Set<string>;
        }
      | false
    >(),
);

const liveStateReads = resolveGlobalSingleton(
  Symbol.for("openclaw.liveStateReads"),
  () => new AsyncLocalStorage<"runtime" | "startup-config">(),
);

/** Select live runtime state bytes without changing an inspection's side-effect policy. */
export function withLiveStateReads<T>(operation: () => T, options?: { startupConfig: true }): T {
  return liveStateReads.run(options?.startupConfig ? "startup-config" : "runtime", operation);
}

export function isLiveStateRead(): boolean {
  return liveStateReads.getStore() !== undefined;
}

export function isStartupConfigStateRead(): boolean {
  return liveStateReads.getStore() === "startup-config";
}

/** Capture startup's wait policy before admission runs on a queued worker turn. */
export function prepareStateReadAdmission<T>(
  databasePath: string,
  signal: AbortSignal,
  prepare: () => Promise<T>,
): () => Promise<T> {
  return isStartupConfigStateRead()
    ? () =>
        withStateDatabaseColdAdmissionAsync(
          { databasePath, signal, busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS },
          prepare,
        )
    : prepare;
}

/**
 * Inspection (Doctor lint/JSON, update checks) must not write state. Reads inside it open the
 * live databases read-only, in place: no data is written, nothing is migrated or checkpointed,
 * and SQLite's reader slot in `-shm` is the only file effect. `agentDatabases` extends the
 * write ban to agent databases.
 */
export function withArtifactPreservingStateReads<T>(
  operation: () => T,
  options: { agentDatabases?: true } = {},
): T {
  if (isArtifactPreservingStateRead("agent")) {
    return operation();
  }
  return artifactPreservingReads.run(
    { agentDatabases: options.agentDatabases === true, privateRoots: new Set<string>() },
    operation,
  );
}

export function isArtifactPreservingStateRead(
  kind: "shared" | "agent" = "shared",
  pathname?: string,
): boolean {
  const scope = artifactPreservingReads.getStore();
  return Boolean(
    scope &&
    (kind === "shared" || scope.agentDatabases) &&
    (!pathname || ![...scope.privateRoots].some((root) => isPathInside(root, pathname))),
  );
}
