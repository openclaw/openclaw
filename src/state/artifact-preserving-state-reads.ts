import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import { isPathInside } from "@openclaw/fs-safe/path";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import {
  getDatabaseProcessRole,
  isOneShotCliWorker,
} from "../infra/database-engine/admission-scope.js";
import { withStateDatabaseColdAdmissionAsync } from "../infra/gateway-state-owner-cold-admission.js";
import {
  throwSqliteLifecycleErrors,
  SqliteSnapshotCleanupError,
} from "../infra/sqlite-lifecycle-errors.js";
import type { PreparedSqliteReadOnlyLocation } from "../infra/sqlite-readonly-location.types.js";
import type { DatabasePathIdentity } from "../infra/sqlite-worker-identity.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "./openclaw-state-db-contract.js";

export const artifactPreservingReads = resolveGlobalSingleton(
  Symbol.for("openclaw.artifactPreservingStateReads"),
  () =>
    new AsyncLocalStorage<
      | {
          agentDatabases: boolean;
          temporary?: boolean;
          readers: Set<() => void>;
          snapshotReaders?: WeakMap<DatabaseSync, string>;
          privateRoots: Set<string>;
          snapshots: Map<
            string,
            PreparedSqliteReadOnlyLocation & { sourceIdentity: DatabasePathIdentity }
          >;
        }
      | false
    >(),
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

export function cliStateReadTimeoutMs(): number | undefined {
  const role = getDatabaseProcessRole();
  return role === "cli-oneshot" || (role === undefined && isOneShotCliWorker())
    ? resolveTimeoutMs("cli-state-read", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS)
    : undefined;
}

export const CLI_ADMISSION_BUDGET_REQUEST = "state.read.cliAdmissionBudget";

export function remainingStateReadAdmissionMs(deadlineNs: bigint | undefined): number {
  return deadlineNs === undefined
    ? OPENCLAW_SQLITE_BUSY_TIMEOUT_MS
    : Math.max(0, Math.ceil(Number(deadlineNs - process.hrtime.bigint()) / 1_000_000));
}

export function prepareStateReadAdmission<T>(
  databasePath: string,
  { signal, cliAdmissionDeadlineNs }: { signal: AbortSignal; cliAdmissionDeadlineNs?: bigint },
  prepare: () => Promise<T>,
): () => Promise<T> {
  if (cliAdmissionDeadlineNs === undefined && !isStartupConfigStateRead()) {
    return prepare;
  }
  return () =>
    withStateDatabaseColdAdmissionAsync(
      {
        databasePath,
        signal,
        busyTimeoutMs: remainingStateReadAdmissionMs(cliAdmissionDeadlineNs),
      },
      prepare,
    );
}

type StateReadOptions = { agentDatabases?: true; temporary?: true };

export function withArtifactPreservingStateReads<T>(
  operation: () => T,
  options?: StateReadOptions,
): T;
export function withArtifactPreservingStateReads(
  operation: () => unknown,
  options: StateReadOptions = {},
): unknown {
  const agentDatabases = isArtifactPreservingStateRead("agent");
  const temporary = isTemporaryStateRead();
  if (agentDatabases && (!options.temporary || temporary)) {
    return operation();
  }
  const scope = {
    agentDatabases: agentDatabases || options.agentDatabases === true,
    temporary: temporary || options.temporary === true,
    readers: new Set<() => void>(),
    privateRoots: new Set<string>(),
    snapshots: new Map<
      string,
      PreparedSqliteReadOnlyLocation & { sourceIdentity: DatabasePathIdentity }
    >(),
  };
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
    for (const snapshot of scope.snapshots.values()) {
      try {
        if (!snapshot.cleanup()) {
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
    for (const snapshot of scope.snapshots.values()) {
      try {
        if (!(await snapshot.cleanupAsync())) {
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

export function isTemporaryStateRead(): boolean {
  const scope = artifactPreservingReads.getStore();
  return Boolean(scope && scope.temporary);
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
