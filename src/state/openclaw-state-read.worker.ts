import { createHash } from "node:crypto";
import path from "node:path";
import { serialize } from "node:v8";
import { compileFunction } from "node:vm";
import { zstdCompressSync } from "node:zlib";
import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import type { WorkerTaskHandler } from "@openclaw/worker-runtime/worker";
import { z } from "zod";
import { getSqliteRuntimeCapabilities } from "../infra/bun-sqlite-library.js";
import {
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { jsonExtractText } from "../infra/database-engine/json-values.js";
import { withStateDatabaseColdAdmission } from "../infra/gateway-state-owner.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  sqliteStringSetEntries,
} from "../infra/kysely-sync.js";
import { bunSqliteNativeCleanupPending } from "../infra/node-sqlite.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { withSqliteReaderOwner } from "../infra/sqlite-reader-lifecycle.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { runWithSqliteWorkerStateContext } from "../infra/sqlite-worker-state-context.js";
import { serveOwnedWorkerTasks } from "../infra/worker-task-server.js";
import { ownedWorkerBytes } from "../infra/worker-transfer-bytes.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { pluginMetadataReadOperations } from "../plugins/plugin-metadata-state.read.worker.js";
import { openClawStateDatabaseCache } from "./openclaw-state-db-cache.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "./openclaw-state-db-contract.js";
import { openDoctorStateSchemaReadAdmission } from "./openclaw-state-db-doctor-schema.js";
import {
  closeRetainedOpenClawStateReadConnections,
  openOpenClawStateReadConnection,
  readOpenClawStateReadOnlyLocation,
  withOpenClawStateReadOnlyLocation,
} from "./openclaw-state-db-read-connection.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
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
import { UPDATE_RUN_STATUS_PROGRAM_SHA256 } from "./update-run-status-integrity.generated.js";

const log = createSubsystemLogger("sqlite/transaction");

type StatusReader = ReturnType<
  typeof import("../infra/update-run-read.kernel.js").createUpdateRunStatusReader
>;
let compiledStatusReader: StatusReader | undefined;

function getStatusReader(bytes: SharedArrayBuffer | undefined): StatusReader | undefined {
  if (compiledStatusReader || !bytes) {
    return compiledStatusReader;
  }
  // Verify an immutable local copy against this worker build before compiling it.
  const source = Buffer.from(bytes).toString("utf8");
  if (createHash("sha256").update(source).digest("hex") !== UPDATE_RUN_STATUS_PROGRAM_SHA256) {
    // A restored worker can serve the original command with its own installed query.
    return undefined;
  }
  const platform = {
    // Passing the whole namespace here pulls unused Zod locales and compilers into idle readers.
    z: {
      array: z.array,
      boolean: z.boolean,
      discriminatedUnion: z.discriminatedUnion,
      enum: z.enum,
      literal: z.literal,
      number: z.number,
      object: z.object,
      strictObject: z.strictObject,
      string: z.string,
      uuid: z.uuid,
    },
    path,
    getNodeSqliteKysely,
    executeSqliteQueryTakeFirstSync,
    sqliteStringSetEntries,
    executeSqliteQuerySync,
    jsonExtractText,
    tableExists,
    runSqliteReadSnapshotSync,
  };
  // SAFETY: The digest belongs to this worker build. Only its generator output can execute.
  const bind = compileFunction(source, ["platform"], { filename: "openclaw:update-status" }) as (
    bindings: typeof platform,
  ) => StatusReader;
  compiledStatusReader = bind(platform);
  return compiledStatusReader;
}

const read: WorkerTaskHandler<OpenClawStateReadReply> = async function read(
  message,
  channel,
  control,
): Promise<OpenClawStateReadReply> {
  // SAFETY: Only the typed state-read pool sends requests on this private worker port.
  const input = message as OpenClawStateReadRequest;
  let sourceAdmitted: true | undefined;
  let nativeCleanupFailure: OpenClawStateReadReply["nativeCleanupFailure"];
  try {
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
    // Finish the selected owner's import before fresh admission, not during stream execution.
    const readStream =
      input.command.type === "subagents.restore" ||
      input.command.type === "meetingTranscripts.export"
        ? await prepareStateStream(input, input.command, channel, () => {
            sourceAdmitted = true;
          })
        : undefined;
    const statusRead =
      input.command.type === "updateRuns.status"
        ? getStatusReader(input.updateStatusProgram)
        : undefined;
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
      return prepared.then(() => read(input, channel, control));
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
      statusRead ??
      (handlers
        ? await handlers.prepareOpenClawStateRead(input, input.command, metadataRead)
        : undefined);
    const executeRead = async (): Promise<OpenClawStateReadReply> => {
      const quarantineStorePath = resolveQuarantineStorePath(input.context.environment);
      if (input.checkFreshAdmission) {
        // A schema owner can arrive after host dispatch. Wait before entering the read,
        // never replay a domain operation or borrow an offline maintenance owner.
        withStateDatabaseColdAdmission(
          { databasePath: input.databasePath, busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS },
          () =>
            openClawStateDatabaseCache.assertOpenClawStateDatabaseFreshOpenAllowedAtPath(
              input.databasePath,
              input.context.environment,
              (error) => {
                nativeCleanupFailure = {
                  error: encodeOpenClawStateWorkerError(error, { includeOrdinary: true }),
                };
              },
              true,
            ),
        );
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
            response.consumed();
          } finally {
            try {
              if (db.isTransaction) {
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
        // Release the shared reader before filesystem discovery; forward encoded facts
        // through the host without expanding the inventory on the Gateway thread.
        return {
          ok: true,
          type: command.type,
          sourceAdmitted: true,
          snapshot: ownedWorkerBytes(zstdCompressSync(serialize([snapshot, command.input.action]))),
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
        () => runWithSqliteWorkerStateContext(input.context, executeRead),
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
    return nativeCleanupFailure ? { ...reply, nativeCleanupFailure } : reply;
  } catch (value) {
    const error = toStringifiedError(value);
    return {
      ok: false,
      sourceAdmitted,
      message: error.message,
      error: encodeOpenClawStateWorkerError(error, { includeOrdinary: true }),
      ...(nativeCleanupFailure ? { nativeCleanupFailure } : {}),
    };
  }
};

export const startHostedWorker = serveOwnedWorkerTasks(
  async (message, channel, control) => {
    // SAFETY: The typed state-read pool owns this private task input.
    const input = message as OpenClawStateReadRequest;
    const selection = input.context.databaseEngineSelection ?? getDatabaseEngineSelection();
    // A captured status query has no module load to overlap. Its PostgreSQL connection opens the bridge.
    await using bridge =
      selection?.postgres &&
      !input.updateStatusProgram &&
      (input.command.type !== "admit" || input.exportPostgresSnapshot)
        ? (
            await import("../infra/database-engine/bridge-prestart.js")
          ).prepareAdmittedPostgresBridge(input.databasePath, selection, { reuse: true })
        : undefined;
    const run = () => read(message, channel, control);
    return await (bridge ? bridge.run(run) : run());
  },
  {
    closeResource: closeRetainedOpenClawStateReadConnections,
    releaseRetainedResources: () => closeRetainedOpenClawStateReadConnections(),
    transferList: (reply) =>
      reply.ok && reply.type === "localWorkspace.manifest" ? [reply.snapshot.buffer] : [],
  },
);
