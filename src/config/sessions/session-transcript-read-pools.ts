import { availableParallelism } from "node:os";
import {
  captureSqliteWorkerClosePolicy,
  ensureSqliteLibrarySelected,
} from "../../infra/bun-sqlite-library.js";
import { getDatabaseEngineSelection } from "../../infra/database-engine/context.js";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import {
  UsageCostWorkerReplyError,
  type UsageCostWorkerDatabase,
  type UsageCostWorkerInput,
  type UsageCostWorkerReply,
} from "../../infra/session-cost-usage-worker.types.js";
import {
  resolveSessionHistoryWorkerCount,
  resolveWorkerPoolSize,
} from "../../infra/worker-pool-sizing.js";
import { createOwnedWorkerTaskPool } from "../../infra/worker-task-pool.js";
import type {
  SessionHistoryWorkerInput,
  SessionTranscriptWorkerReply,
} from "./session-transcript-worker.types.js";

const workerUrl = resolveRuntimeProcessEntrypointUrl("sessionTranscript");
// V8's default young generation lets each idle reader keep ~60 MiB of nursery.
export const SESSION_TRANSCRIPT_WORKER_LIMITS = {
  maxOldGenerationSizeMb: 512,
  maxYoungGenerationSizeMb: 16,
};

export function createSessionTranscriptHistoryPool(
  maxWorkers: number | (() => number) = resolveWorkerPoolSize("singleton"),
  onRotationComplete?: () => void,
) {
  let canCloseNativeResources: boolean | undefined;
  const createPool = () =>
    createOwnedWorkerTaskPool<
      SessionHistoryWorkerInput,
      SessionTranscriptWorkerReply<SessionHistoryWorkerInput["kind"]>
    >(
      {
        workerUrl,
        workerOptions: { resourceLimits: SESSION_TRANSCRIPT_WORKER_LIMITS },
        maxWorkers: typeof maxWorkers === "number" ? maxWorkers : maxWorkers(),
        idleTimeoutMs: 0,
        burstIdleTimeoutMs: 30_000,
        onRotationComplete() {
          canCloseNativeResources = undefined;
          onRotationComplete?.();
        },
        prepareWorker: () => {
          ensureSqliteLibrarySelected();
          // Early workers stay conservative if native-close qualification was still pending.
          canCloseNativeResources =
            captureSqliteWorkerClosePolicy() && (canCloseNativeResources ?? true);
          return {
            options: {
              workerData: {
                databaseEngineSelection: getDatabaseEngineSelection(),
              },
            },
          };
        },
      },
      { databaseAccess: "read-only" },
    );
  // Boot installs the database engine after import, so a resolver sizes the pool on first use.
  type Pool = ReturnType<typeof createPool>;
  let pool: Pool | undefined;
  const owned = () => (pool ??= createPool());
  return {
    run: (...args: Parameters<Pool["run"]>) => owned().run(...args),
    rotate: () => owned().rotate(),
    runTask: (...args: Parameters<Pool["runTask"]>) => owned().runTask(...args),
    startTask: (...args: Parameters<Pool["startTask"]>) => owned().startTask(...args),
    closeResources: (key?: string) => owned().closeResources(key),
    startCloseResources: (key?: string) => owned().startCloseResources(key),
    startRotate: () => owned().startRotate(),
    getSnapshot: () => owned().getSnapshot(),
    close: (error?: Error) => owned().close(error),
    canCloseNativeResources: () => canCloseNativeResources === true,
  };
}

/** The foreground history lane sizes by the database engine that boot installs. */
export function createSessionHistoryLanePool(onRotationComplete: () => void) {
  return createSessionTranscriptHistoryPool(
    () => resolveSessionHistoryWorkerCount(getDatabaseEngineSelection()),
    onRotationComplete,
  );
}

export function createUsageCostPool(
  kind: "read" | "refresh",
  onRotationComplete: () => void,
  onDatabasesClosed: (databases: readonly UsageCostWorkerDatabase[]) => void,
) {
  return createOwnedWorkerTaskPool<UsageCostWorkerInput, UsageCostWorkerReply>(
    {
      workerUrl,
      workerOptions: { resourceLimits: SESSION_TRANSCRIPT_WORKER_LIMITS },
      // Host writes go through one native refresh worker; read-only reports run side by side.
      ...(kind === "refresh"
        ? { workerClass: "writer" as const }
        : { maxWorkers: Math.min(4, Math.max(1, Math.floor(availableParallelism() / 4))) }),
      // Host writes can wait for a writer-held shared-compute reader; neither usage lane may hold its permit.
      idleTimeoutMs: 0,
      onRotationComplete,
      prepareWorker: () => {
        ensureSqliteLibrarySelected();
        return {
          options: { workerData: { databaseEngineSelection: getDatabaseEngineSelection() } },
        };
      },
      validateResult(reply) {
        if (!reply.ok) {
          throw new UsageCostWorkerReplyError(reply.error);
        }
        onDatabasesClosed(reply.closedDatabases);
      },
    },
    { databaseAccess: "read-only", dedicated: true },
  );
}

export type SessionDatabaseWorkerLane = {
  name: string;
  pool: { rotate: () => Promise<void> };
  native: boolean;
  pending: number;
  idleTimer?: NodeJS.Timeout;
  idleSince?: number;
  idleCleanupListener?: Disposable;
  rotation?: Promise<void>;
};

export type SessionCostWorkerLane = SessionDatabaseWorkerLane & {
  pool: ReturnType<typeof createUsageCostPool>;
};

export type SessionHistoryWorkerLane = SessionDatabaseWorkerLane & {
  pool: ReturnType<typeof createSessionTranscriptHistoryPool>;
};
