import { AsyncLocalStorage } from "node:async_hooks";
import { isPathInside } from "@openclaw/fs-safe/path";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { withStateDatabaseColdAdmissionAsync } from "../infra/gateway-state-owner-cold-admission.js";
import {
  throwSqliteLifecycleErrors,
  SqliteSnapshotCleanupError,
} from "../infra/sqlite-lifecycle-errors.js";
import type { PreparedSqliteReadOnlyLocation } from "../infra/sqlite-readonly-location.types.js";
import type { DatabasePathIdentity } from "../infra/sqlite-worker-identity.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "./openclaw-state-db-contract.js";

type ArtifactReadScope = {
  agentDatabases: boolean;
  readers: Set<() => void>;
  privateRoots: Set<string>;
  snapshots: Map<
    string,
    PreparedSqliteReadOnlyLocation & {
      sourceIdentity: DatabasePathIdentity;
      bestEffortCleanup: boolean;
    }
  >;
  pendingAgentImage?: {
    pathname: string;
    identity: DatabasePathIdentity;
    fingerprint: string;
    prepared: PreparedSqliteReadOnlyLocation;
  };
};

export const artifactPreservingReads = resolveGlobalSingleton(
  Symbol.for("openclaw.artifactPreservingStateReads"),
  () => new AsyncLocalStorage<ArtifactReadScope | false>(),
);

const liveStateReads = resolveGlobalSingleton(
  Symbol.for("openclaw.liveStateReads"),
  () => new AsyncLocalStorage<"runtime" | "startup-config">(),
);

export function withLiveStateReads<T>(operation: () => T, options?: { startupConfig: true }): T {
  return liveStateReads.run(options?.startupConfig ? "startup-config" : "runtime", operation);
}

export function isLiveStateRead(): boolean {
  return liveStateReads.getStore() !== undefined;
}

export function isStartupConfigStateRead(): boolean {
  return liveStateReads.getStore() === "startup-config";
}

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

export function withArtifactPreservingStateReads<T>(
  operation: () => T,
  options?: { agentDatabases?: true },
): T;
export function withArtifactPreservingStateReads(
  operation: () => unknown,
  options: { agentDatabases?: true } = {},
): unknown {
  if (isArtifactPreservingStateRead("agent")) {
    return operation();
  }
  const scope: ArtifactReadScope = {
    agentDatabases: options.agentDatabases === true,
    readers: new Set(),
    privateRoots: new Set(),
    snapshots: new Map(),
  };
  function* ownedImages() {
    if (scope.pendingAgentImage) {
      yield { ...scope.pendingAgentImage.prepared, bestEffortCleanup: true };
    }
    yield* scope.snapshots.values();
  }
  const closeReaders = (errors: unknown[]) => {
    for (const close of scope.readers) {
      try {
        close();
      } catch (error) {
        errors.push(error);
      }
    }
  };
  const finish = (value: unknown, errors: unknown[] = []) => {
    closeReaders(errors);
    for (const snapshot of ownedImages()) {
      try {
        if (!snapshot.cleanup() && !snapshot.bestEffortCleanup) {
          throw new SqliteSnapshotCleanupError("SQLite inspection snapshot cleanup failed.");
        }
      } catch (error) {
        errors.push(error);
      }
    }
    throwSqliteLifecycleErrors(errors, "Artifact-preserving inspection and cleanup failed.");
    return value;
  };
  const finishAsync = async (value: unknown, errors: unknown[] = []) => {
    closeReaders(errors);
    for (const snapshot of ownedImages()) {
      try {
        if (!(await snapshot.cleanupAsync()) && !snapshot.bestEffortCleanup) {
          throw new SqliteSnapshotCleanupError("SQLite inspection snapshot cleanup failed.");
        }
      } catch (error) {
        errors.push(error);
      }
    }
    throwSqliteLifecycleErrors(errors, "Artifact-preserving inspection and cleanup failed.");
    return value;
  };
  let result: unknown;
  try {
    result = artifactPreservingReads.run(scope, operation);
  } catch (error) {
    return finish(undefined, [error]);
  }
  return isPromiseLike(result)
    ? Promise.resolve(result).then(finishAsync, (error: unknown) => finishAsync(undefined, [error]))
    : finish(result);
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
