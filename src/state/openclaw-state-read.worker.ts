import { serialize } from "node:v8";
import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import type { WorkerTaskChannel, WorkerTaskControl } from "@openclaw/worker-runtime/worker";
import { getSqliteRuntimeCapabilities } from "../infra/bun-sqlite-library.js";
import {
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { StateDatabaseAdmissionPendingError } from "../infra/gateway-state-owner-errors.js";
import { withStateDatabaseColdAdmission } from "../infra/gateway-state-owner.js";
import { bunSqliteNativeCleanupPending } from "../infra/node-sqlite.js";
import type { OutboundRetryRead } from "../infra/outbound/delivery-queue-storage.kernel.js";
import { commitPostgresReadSnapshot } from "../infra/postgres-sync/transaction.js";
import { currentHostedWorkerEndpoint } from "../infra/shared-worker-host-endpoint.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import {
  currentSqliteOperationTiming,
  type PostgresOperationTrace,
  withSqliteReaderOwner,
} from "../infra/sqlite-reader-lifecycle.js";
import { readSourceJournalMode } from "../infra/sqlite-readonly-location.js";
import { resolvePathJournalPolicy } from "../infra/sqlite-wal-filesystem.js";
import { runWithSqliteWorkerStateContext } from "../infra/sqlite-worker-state-context.js";
import { serveOwnedWorkerTasks } from "../infra/worker-task-server.js";
import { ownedWorkerBytes } from "../infra/worker-transfer-bytes.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { pluginMetadataReadOperations } from "../plugins/plugin-metadata-state.read.worker.js";
import {
  CLI_ADMISSION_BUDGET_REQUEST,
  remainingStateReadAdmissionMs,
} from "./artifact-preserving-state-reads.js";
import { openClawStateDatabaseCache } from "./openclaw-state-db-cache.js";
import { openDoctorStateSchemaReadAdmission } from "./openclaw-state-db-doctor-schema.js";
import {
  closeIdleOpenClawStateReadConnections,
  closeRetainedOpenClawStateReadConnections,
  openOpenClawStateReadConnection,
  readOpenClawStateReadOnlyLocation,
  withOpenClawStateReadOnlyLocation,
} from "./openclaw-state-db-read-connection.js";
import { resolveQuarantineStorePath } from "./openclaw-state-db.paths.js";
import { postgresStateReadSnapshot } from "./openclaw-state-postgres-snapshot-context.js";
import { stateReadRegistry } from "./openclaw-state-read-operation-registry.js";
import { prepareStateStream } from "./openclaw-state-read-stream.js";
import type {
  OpenClawStateReadReply,
  OpenClawStateReadRequest,
  OpenClawStateReadResult,
} from "./openclaw-state-read.types.js";
import { encodeOpenClawStateWorkerError } from "./openclaw-state-worker-error.js";

declare const WORKER_DEPLOY_BUILD: boolean;
const packagedReader = typeof WORKER_DEPLOY_BUILD === "boolean" && !WORKER_DEPLOY_BUILD;

const log = createSubsystemLogger("sqlite/transaction");

type ScopedRetryRead = OutboundRetryRead & {
  databasePath: string;
  expectedIdentity?: string;
  stateDir?: string;
  supervisorMode?: string;
  endpoint: ReturnType<typeof currentHostedWorkerEndpoint>;
  expiresAt: number;
};

// A missed or collected hint only costs a decode. Do not retain a request or arm an idle timer.
let lastRetryRead: WeakRef<ScopedRetryRead> | undefined;

function takeRetryRead(input: OpenClawStateReadRequest): ScopedRetryRead | undefined {
  const last = lastRetryRead;
  lastRetryRead = undefined;
  if (
    input.command.type !== "deliveryQueue.outbound" ||
    input.command.mode !== "unfinished" ||
    input.location !== input.databasePath ||
    input.snapshotRoot
  ) {
    return undefined;
  }
  const endpoint = currentHostedWorkerEndpoint();
  const { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_SUPERVISOR_MODE: supervisorMode } =
    input.context.environment;
  if (input.command.id === undefined) {
    const next: ScopedRetryRead = {
      databasePath: input.databasePath,
      expectedIdentity: input.expectedIdentity,
      stateDir,
      supervisorMode,
      endpoint,
      expiresAt: 0,
    };
    lastRetryRead = new WeakRef(next);
    return next;
  }
  const previous = last?.deref();
  return previous?.single &&
    previous.expiresAt > performance.now() &&
    previous.endpoint === endpoint &&
    previous.databasePath === input.databasePath &&
    previous.expectedIdentity === input.expectedIdentity &&
    previous.stateDir === stateDir &&
    previous.supervisorMode === supervisorMode
    ? previous
    : undefined;
}

async function read(
  input: OpenClawStateReadRequest,
  channel: WorkerTaskChannel | undefined,
  control: WorkerTaskControl,
  retryRead?: OutboundRetryRead,
  snapshotChecked = false,
): Promise<OpenClawStateReadReply> {
  const postgres: PostgresOperationTrace | undefined = input.postgresTrace
    ? { trace: input.postgresTrace, batch: { statements: [], dropped: 0 } }
    : undefined;
  const startedAt = postgres ? performance.now() : 0;
  const stampReply = (reply: OpenClawStateReadReply): OpenClawStateReadReply =>
    postgres?.used
      ? {
          ...reply,
          postgres: {
            ...postgres.batch,
            startedAt: performance.timeOrigin + startedAt,
            durationMs: performance.now() - startedAt,
          },
        }
      : reply;
  let sourceAdmitted: true | undefined;
  let nativeCleanupFailure: OpenClawStateReadReply["nativeCleanupFailure"];
  try {
    if (
      !snapshotChecked &&
      input.checkSnapshotRequirement &&
      resolvePathJournalPolicy(input.databasePath) === "rollback" &&
      readSourceJournalMode(
        input.databasePath,
        input.expectedIdentity ? { key: input.expectedIdentity } : undefined,
      ) === "wal"
    ) {
      return { ok: true, type: "source.snapshotRequired" };
    }
    const snapshotInspected = snapshotChecked || input.checkSnapshotRequirement === true;
    const leaseReader =
      input.command.type === "gatewayOwnerLease.read"
        ? await import("../infra/gateway-owner-lease.worker.js")
        : undefined;
    const registryReader =
      input.command.type === "agentDatabaseRegistry.read"
        ? await import("./openclaw-agent-db-registry.read.js")
        : undefined;
    const deletionSnapshotReader =
      input.command.type === "agentDatabaseDeletion.snapshot"
        ? await import("./agent-deletion-journal.snapshot.worker.js")
        : undefined;
    const manifestReader =
      input.command.type === "localWorkspace.manifest"
        ? await import("../gateway/worker-environments/local-workspace-manifest-scan.js")
        : undefined;
    const sessionListReader =
      input.command.type === "subagents.sessionList"
        ? await import("../agents/subagents/registry/subagent-registry.store.sqlite.js")
        : undefined;
    const readStream =
      input.command.type === "subagents.restore" ||
      input.command.type === "meetingTranscripts.export"
        ? await prepareStateStream(input, input.command, channel, () => {
            sourceAdmitted = true;
          })
        : undefined;
    const statusRead: typeof import("../infra/update-run-status-snapshot.js") | undefined =
      input.command.type !== "updateRuns.status"
        ? undefined
        : packagedReader
          ? require("../infra/update-run-status-snapshot.js")
          : await import("../infra/update-run-status-snapshot.js");
    const dedicatedRead =
      statusRead !== undefined ||
      readStream !== undefined ||
      input.command.type === "admit" ||
      input.command.type === "plugins.metadata.read" ||
      input.command.type === "gatewayOwnerLease.read" ||
      input.command.type === "localWorkspace.manifest" ||
      input.command.type === "agentDatabaseRegistry.read" ||
      input.command.type === "agentDatabaseDeletion.snapshot" ||
      input.command.type === "subagents.sessionList";
    const prepared = dedicatedRead ? undefined : stateReadRegistry.prepare(input.command.type);
    if (prepared) {
      return prepared.then(() => read(input, channel, control, retryRead, snapshotInspected));
    }
    const handlers =
      dedicatedRead || stateReadRegistry.has(input.command)
        ? undefined
        : await import("./openclaw-state-read-handlers.js");
    const metadataRead =
      input.command.type === "acpSessions.metadata"
        ? (
            await import("../acp/runtime/session-meta-read.worker.js")
          ).prepareAcpSessionMetadataRead(input.command)
        : undefined;
    const preparedRead =
      statusRead?.readUpdateRunStatusSnapshot ??
      (handlers
        ? await handlers.prepareOpenClawStateRead(input, input.command, metadataRead, retryRead)
        : undefined);
    const executeRead = async (): Promise<OpenClawStateReadReply> => {
      const quarantineStorePath = resolveQuarantineStorePath(input.context.environment);
      if (input.checkFreshAdmission) {
        const checkFresh = () =>
          openClawStateDatabaseCache.assertOpenClawStateDatabaseFreshOpenAllowedAtPath(
            input.databasePath,
            input.context.environment,
            (error) => {
              nativeCleanupFailure = {
                error: encodeOpenClawStateWorkerError(error, { includeOrdinary: true }),
              };
            },
            true,
          );
        const admit = (busyTimeoutMs: number) =>
          withStateDatabaseColdAdmission(
            { databasePath: input.databasePath, busyTimeoutMs },
            checkFresh,
          );
        const deadline = input.cliAdmissionDeadlineNs;
        let retryUntil = deadline === "host" ? 0n : deadline;
        for (;;) {
          try {
            admit(remainingStateReadAdmissionMs(retryUntil));
            break;
          } catch (error) {
            if (
              deadline !== "host" ||
              !channel ||
              !(error instanceof StateDatabaseAdmissionPendingError) ||
              error.databasePath !== input.databasePath
            ) {
              throw error;
            }
            const requestedAt = process.hrtime.bigint();
            const response = await channel.request(CLI_ADMISSION_BUDGET_REQUEST);
            response.consumed();
            if (typeof response.input !== "bigint") {
              throw error;
            }
            if (response.input <= 0n) {
              admit(0);
              break;
            }
            retryUntil = requestedAt + response.input;
          }
        }
      }
      const { command } = input;
      if (command.type === "admit") {
        if (input.exportPostgresSnapshot) {
          if (!channel) {
            throw new Error("PostgreSQL discovery snapshot requires its retained receiver");
          }
          const connection = openOpenClawStateReadConnection(
            input.databasePath,
            input.location,
            input.expectedIdentity,
          );
          const db = connection.database.db;
          let success = false;
          try {
            if (!isPostgresSqlConnection(db)) {
              throw new Error("PostgreSQL discovery snapshot requires PostgreSQL state");
            }
            // sqlite-allow-raw: This PostgreSQL transaction must outlive the asynchronous snapshot consumer.
            db.exec("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
            const snapshot =
              /* sqlite-allow-raw: PostgreSQL exports the retained transaction's MVCC snapshot. */ db
                .prepare("SELECT pg_export_snapshot() AS snapshot")
                .get()?.snapshot;
            const response = await channel.request(snapshot);
            const readSucceeded = response.input === true;
            response.consumed();
            success = readSucceeded;
          } finally {
            try {
              if (success && isPostgresSqlConnection(db) && db.isTransaction) {
                commitPostgresReadSnapshot(db);
              } else if (db.isTransaction) {
                // sqlite-allow-raw: Release the exporting PostgreSQL transaction after its consumer settles.
                db.exec("ROLLBACK");
              }
            } finally {
              connection.close();
            }
          }
        }
        return { ok: true, type: "admit" };
      }
      const locationArgs = [
        input.databasePath,
        input.location,
        command.type === "updateRuns.recoveryAdmission" ||
        command.type === "updateRuns.pluginCohortRecovery"
          ? openDoctorStateSchemaReadAdmission
          : undefined,
        input.expectedIdentity,
        input.snapshotRoot,
        true,
      ] as const;
      if (command.type === "localWorkspace.manifest") {
        if (!manifestReader) {
          throw new Error("Local workspace manifest reader is unavailable");
        }
        const snapshot = withOpenClawStateReadOnlyLocation(
          ({ db }) => {
            sourceAdmitted = true;
            return manifestReader.readLocalWorkspaceManifestRows(db, command.input);
          },
          ...locationArgs,
          undefined,
          quarantineStorePath,
        );
        return {
          ok: true,
          type: command.type,
          sourceAdmitted: true,
          snapshot: ownedWorkerBytes(serialize([snapshot, command.input.action])),
        };
      }
      if (command.type === "plugins.metadata.read") {
        const result = withOpenClawStateReadOnlyLocation(
          ({ db }) => {
            sourceAdmitted = true;
            return pluginMetadataReadOperations[command.type](command.input, db);
          },
          ...locationArgs,
          undefined,
          quarantineStorePath,
        );
        return { ok: true, sourceAdmitted: true, ...result };
      }
      if (command.type === "gatewayOwnerLease.read") {
        if (!leaseReader) {
          throw new Error("Gateway owner lease reader is unavailable");
        }
        const lease = leaseReader.inspectGatewayOwnerLease(
          input,
          () => {
            sourceAdmitted = true;
          },
          command.schemaMaintenance,
        );
        return { ok: true, type: command.type, sourceAdmitted: true, lease };
      }
      if (stateReadRegistry.has(command)) {
        const result = withOpenClawStateReadOnlyLocation(
          ({ db }) => {
            sourceAdmitted = true;
            return stateReadRegistry.execute(command, db);
          },
          ...locationArgs,
          undefined,
          quarantineStorePath,
        );
        return { ok: true, sourceAdmitted: true, ...result };
      }
      if (command.type === "agentDatabaseDeletion.snapshot") {
        if (!deletionSnapshotReader) {
          throw new Error("Agent database deletion snapshot reader is unavailable");
        }
        const snapshot = withOpenClawStateReadOnlyLocation(
          ({ db }) => {
            sourceAdmitted = true;
            return deletionSnapshotReader.readAgentDatabaseDeletionWorkerSnapshot(
              db,
              input.databasePath,
              command.purpose,
            );
          },
          ...locationArgs,
          undefined,
          quarantineStorePath,
        );
        return { ok: true, type: command.type, sourceAdmitted: true, snapshot };
      }
      if (command.type === "agentDatabaseRegistry.read") {
        if (!registryReader) {
          throw new Error("Agent database registry reader is unavailable");
        }
        const result = readOpenClawStateReadOnlyLocation(
          ({ db }) => {
            sourceAdmitted = true;
            return registryReader.readRegisteredAgentDatabaseRows(db, input.databasePath, false);
          },
          ...locationArgs,
          undefined,
          quarantineStorePath,
        );
        return {
          ok: true,
          type: command.type,
          sourceAdmitted,
          result:
            result.status === "available"
              ? { status: "available", entries: result.value }
              : { status: "unavailable" },
        };
      }
      if (command.type === "subagents.restore" || command.type === "meetingTranscripts.export") {
        if (!readStream) {
          throw new Error("State read stream is unavailable");
        }
        return await control.runNativeSection(readStream);
      }
      if (command.type === "subagents.sessionList") {
        if (!sessionListReader) {
          throw new Error("Subagent session list reader is unavailable");
        }
        const result = readOpenClawStateReadOnlyLocation(
          ({ db }) => {
            sourceAdmitted = true;
            return sessionListReader.loadSubagentSessionListRunsFromSqlite(undefined, { db });
          },
          ...locationArgs,
          undefined,
          quarantineStorePath,
        );
        if (result.status === "unavailable" && sourceAdmitted !== true) {
          throw result.error;
        }
        return result.status === "available"
          ? { ok: true, type: command.type, sourceAdmitted: true, runs: result.value }
          : {
              ok: true,
              type: command.type,
              sourceAdmitted: true,
              unavailable: {
                message: String(result.error),
                error: encodeOpenClawStateWorkerError(result.error, {
                  includeOrdinary: true,
                }),
              },
            };
      }
      if (!preparedRead) {
        throw new Error("State read command handlers are unavailable");
      }
      const result = withOpenClawStateReadOnlyLocation(
        ({ db }): OpenClawStateReadResult => {
          sourceAdmitted = true;
          return preparedRead(db);
        },
        ...locationArgs,
        metadataRead?.readContentVersionRow,
        quarantineStorePath,
      );
      return { ok: true, sourceAdmitted: true, ...result };
    };
    const selection = input.context.databaseEngineSelection ?? getDatabaseEngineSelection();
    const execute = () =>
      withSqliteReaderOwner(
        { operation: input.command.type, ownerKind: "worker" },
        () => {
          if (postgres) {
            const timing = currentSqliteOperationTiming();
            if (timing) {
              timing.transactions.postgres = postgres;
            }
          }
          return runWithSqliteWorkerStateContext(input.context, executeRead);
        },
        undefined,
        log,
      );
    const run = () =>
      input.postgresSnapshot
        ? postgresStateReadSnapshot.run(
            { path: input.databasePath, snapshot: input.postgresSnapshot },
            execute,
          )
        : execute();
    const reply = await (selection ? withDatabaseEngineSelection(selection, run) : run());
    if (
      !getSqliteRuntimeCapabilities().explicitSqliteCloseReleasesNativeResources &&
      bunSqliteNativeCleanupPending
    ) {
      nativeCleanupFailure ??= { error: undefined };
    }
    return stampReply(nativeCleanupFailure ? { ...reply, nativeCleanupFailure } : reply);
  } catch (value) {
    if (
      sourceAdmitted &&
      (input.command.type === "meetingTranscripts.readEntries" ||
        input.command.type === "meetingTranscripts.libraryEntry")
    ) {
      const { TranscriptLibraryError } = await import("../transcripts/store-errors.js");
      if (value instanceof TranscriptLibraryError) {
        return stampReply({
          ok: true,
          sourceAdmitted: true,
          type: input.command.type,
          result: value.toReadFailure(),
          ...(nativeCleanupFailure ? { nativeCleanupFailure } : {}),
        });
      }
    }
    const error = toStringifiedError(value);
    return stampReply({
      ok: false,
      sourceAdmitted,
      message: error.message,
      error: encodeOpenClawStateWorkerError(error, { includeOrdinary: true }),
      ...(nativeCleanupFailure ? { nativeCleanupFailure } : {}),
    });
  }
}

export const startHostedWorker = serveOwnedWorkerTasks(
  async (message, channel, control) => {
    // SAFETY: The typed state-read pool owns this private task input.
    const input = message as OpenClawStateReadRequest;
    const retryRead = takeRetryRead(input);
    const selection = input.context.databaseEngineSelection ?? getDatabaseEngineSelection();
    await using bridge =
      selection?.postgres &&
      !(packagedReader && input.command.type === "updateRuns.status") &&
      (input.command.type !== "admit" || input.exportPostgresSnapshot)
        ? (
            await import("../infra/database-engine/bridge-prestart.js")
          ).prepareAdmittedPostgresBridge(input.databasePath, selection, { reuse: true })
        : undefined;
    const run = () => read(input, channel, control, retryRead);
    const reply = await (bridge ? bridge.run(run) : run());
    if (retryRead && lastRetryRead?.deref() === retryRead) {
      if (reply.ok && !reply.nativeCleanupFailure && retryRead.single) {
        retryRead.expiresAt = performance.now() + 1_000;
      } else {
        lastRetryRead = undefined;
      }
    }
    return reply;
  },
  {
    closeResource: (key) => {
      lastRetryRead = undefined;
      closeRetainedOpenClawStateReadConnections(key);
    },
    releaseRetainedResources: () => {
      lastRetryRead = undefined;
      closeIdleOpenClawStateReadConnections();
    },
    transferList: (reply) =>
      reply.ok && reply.type === "localWorkspace.manifest" ? [reply.snapshot.buffer] : [],
  },
);
