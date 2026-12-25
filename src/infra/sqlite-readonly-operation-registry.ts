import type { AgentDeletionSessionStoreAbsentReadOperations } from "../agents/agent-delete-session-store-safety.worker-contract.js";
import type { StartupSessionReadHandlers } from "../commands/doctor/shared/startup-session-read.worker-contract.js";
import type { startupMetadataReadOperations } from "../state/startup-metadata-live-read.worker.js";
import {
  createWorkerOperationRegistry,
  type WorkerOperations,
} from "../state/worker-operation-registry.js";
import type { DatabaseStoreLiveReadOperations } from "./database-engine/database-store-live-read.worker-contract.js";
import type { DeferredSessionTranscriptReadOperations } from "./deferred-plugin-session-source-recovery.worker-contract.js";
import type { immutableInstallReadOperations } from "./package-update-activation-immutable.js";
import type { pageCacheReadOperations } from "./sqlite-page-cache.worker.js";
import type { SqliteReadOnlyOperationExecutionContext } from "./sqlite-readonly-operation-types.js";

const loadStateSchemaSnapshotOperations = () =>
  import("../state/openclaw-state-schema-snapshot.worker.js").then(
    (module) => module.stateSchemaSnapshotReadOperations,
  );

export type SqliteReadOnlyOperations = WorkerOperations<
  typeof immutableInstallReadOperations &
    typeof pageCacheReadOperations &
    StartupSessionReadHandlers &
    typeof startupMetadataReadOperations
> &
  WorkerOperations<Awaited<ReturnType<typeof loadStateSchemaSnapshotOperations>>> &
  DatabaseStoreLiveReadOperations &
  DeferredSessionTranscriptReadOperations &
  AgentDeletionSessionStoreAbsentReadOperations;

export const sqliteReadOnlyOperations = createWorkerOperationRegistry<
  SqliteReadOnlyOperations,
  SqliteReadOnlyOperationExecutionContext
>({
  stateSchema: loadStateSchemaSnapshotOperations,
  startupMetadata: () =>
    import("../state/startup-metadata-live-read.worker.js").then(
      (module) => module.startupMetadataReadOperations,
    ),
  startupSessions: () =>
    import("../commands/doctor/shared/session-entry-rewrite.js").then(
      (module) => module.startupSessionReadOperations,
    ),
  deferredSessionImport: () =>
    import("./deferred-plugin-session-transcript-read.worker.js").then(
      (module) => module.deferredSessionTranscriptReadOperations,
    ),
  agentRetirement: () =>
    import("../agents/agent-delete-session-store-safety.kernel.js").then(
      (module) => module.agentDeletionSessionStoreAbsentReadOperations,
    ),
  pageCache: () =>
    import("./sqlite-page-cache.worker.js").then((module) => module.pageCacheReadOperations),
  databaseStore: () =>
    import("./database-engine/database-store-live-read.worker.js").then(
      (module) => module.databaseStoreLiveReadOperations,
    ),
  immutableInstall: () =>
    import("./package-update-activation-immutable.js").then(
      (module) => module.immutableInstallReadOperations,
    ),
});
