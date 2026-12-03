import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { deserialize } from "node:v8";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { scheduleOpenClawCompileCacheFlush } from "../../node-compile-cache.mjs";
import type { AuthProfileReadDatabaseOpener } from "../agents/auth-profiles/sqlite-read-pool.js";
import { routeLogsToStderr } from "../logging/console.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { assertStateDatabaseAccessAllowed } from "./gateway-state-owner.js";
import { jsonFieldBatches } from "./json-field-transfer.js";
import { openNodeSqliteDatabase, resolveImmutableSqliteFileUri } from "./node-sqlite.js";
import { isPrivateDirectoryCreationRefused } from "./private-directory-creation.js";
import { SQLITE_READONLY_CHILD_ARG } from "./runtime-process-entrypoints.js";
import { useConnectionScopedSqliteDatabaseAdmissionFacts } from "./sqlite-database-admission.js";
import {
  formatSqliteReadOnlyInspectionFailure,
  isSqliteLockError,
  sqliteExtendedResultCode,
} from "./sqlite-error-diagnostics.js";
import { hasVerifiedLiveSqliteOwner } from "./sqlite-live-owner.js";
import {
  forkSqlitePrivateSnapshotInProcess,
  readSqlitePrivateSnapshotFamily,
} from "./sqlite-private-snapshot-fork.js";
import { readSqliteAuthSchema } from "./sqlite-readonly-auth-schema.js";
import { encodeSqliteAuthTransferFrame } from "./sqlite-readonly-auth-transfer.js";
import {
  releaseSnapshotTempDirectory,
  registerSnapshotTempDirectory,
  removeTempDirectoryAsync,
  cleanupSnapshotOperations,
  retireSqliteSnapshotPayload,
} from "./sqlite-readonly-location-cleanup.js";
import {
  createOnlineReadOnlyBackup,
  prepareSqliteReadOnlyLocationInProcess,
  prepareSqliteReadOnlyCopyInProcess,
  SqliteSourceChangedError,
} from "./sqlite-readonly-location.js";
import type { PreparedSqliteReadOnlyLocation } from "./sqlite-readonly-location.types.js";
import { sqliteReadOnlyOperations } from "./sqlite-readonly-operation-registry.js";
import {
  SQLITE_READONLY_WORKER_MAX_BUFFER,
  SQLITE_INSPECTION_CONTENTION_PREFIX,
  SQLITE_READONLY_SESSION_READY_ARG,
  SQLITE_SNAPSHOT_ALLOCATION_REFUSED_PREFIX,
  SQLITE_SNAPSHOT_CAPACITY_PREFIX,
  isSqliteSnapshotStagingMode,
  type SqliteReadOnlyWorkerResult,
} from "./sqlite-readonly-worker-protocol.js";
import { isSqliteSnapshotCapacityError } from "./sqlite-snapshot-capacity-error.js";
import { beginSqliteSnapshotRetirement } from "./sqlite-snapshot-retirement.js";
import {
  createSqliteSnapshotStagingTokenSync,
  acquireSqliteSnapshotReadToken,
  reconcileSqliteSnapshotRetirement,
} from "./sqlite-snapshot-staging.js";
import type { SqliteStagingToken } from "./sqlite-staging-token.js";
import {
  assertExistingDatabaseIdentity,
  readDatabaseFileIdentity,
} from "./sqlite-worker-identity.js";
import { createSqliteWorkerTransferOwner } from "./sqlite-worker-transfer.js";

const stagingTokens = new Map<string, SqliteStagingToken>();

// Artifact-preserving sync requests must not open SQLite on the source. Live
// async backups pin committed pages with a read transaction and may update SHM.
async function inspect(
  args: string[],
  retainPrepared: (prepared: PreparedSqliteReadOnlyLocation) => void,
): Promise<SqliteReadOnlyWorkerResult> {
  const mode = args[0];
  const pathname = args[1];
  const stagingRoot = args[2] || undefined;
  try {
    if (mode === "staging-sweep") {
      if (args.length !== 1) {
        throw new Error("SQLite staging sweep does not accept a database path");
      }
      const { reclaimSqliteSnapshotInstallationInProcess } =
        await import("./sqlite-snapshot-reclamation.js");
      return { ok: true, reclamation: await reclaimSqliteSnapshotInstallationInProcess() };
    }
    if (
      (mode !== "sync" &&
        mode !== "private-fork" &&
        mode !== "update-generation" &&
        mode !== "async" &&
        mode !== "staged-sync" &&
        mode !== "staged-async" &&
        mode !== "metadata" &&
        mode !== "backup-engine" &&
        mode !== "backup-engine-preserving" &&
        mode !== "state-sqlite-populated" &&
        mode !== "consolidated" &&
        mode !== "task-delivery-recovery" &&
        !isSqliteSnapshotStagingMode(mode)) ||
      !pathname
    ) {
      return {
        ok: false,
        message: "SQLite read-only worker requires a mode and a database path",
      };
    }
    if (mode === "state-sqlite-populated") {
      const [{ inspectPhysicalStoreInProcess }, { inspectStateSqlite }] = await Promise.all([
        import("./database-engine/physical-store-inspection.js"),
        import("../state/openclaw-state-db-engine.js"),
      ]);
      return {
        ok: true,
        hasExistingData: await inspectPhysicalStoreInProcess(pathname, true, (db) => {
          const facts = inspectStateSqlite(db);
          return !facts.hasEngineAnchor && facts.hasExistingData;
        }),
      };
    }
    if (mode === "backup-engine" || mode === "backup-engine-preserving") {
      const { readBackupEngineInProcess } =
        await import("./database-engine/physical-store-inspection.js");
      return {
        ok: true,
        engine: await readBackupEngineInProcess(pathname, mode === "backup-engine-preserving"),
      };
    }
    if (mode === "task-delivery-recovery") {
      const recoveryDirectory = args[2];
      const sourcePath = args[3];
      if (args.length !== 4 || !recoveryDirectory || !sourcePath) {
        throw new Error(
          "Task delivery recovery requires its private snapshot, recovery directory, and source path",
        );
      }
      const { preserveOrphanTaskDeliveryRecoveryInProcess } =
        await import("../state/openclaw-state-db-task-delivery-recovery-preservation.js");
      return {
        ok: true,
        taskDeliveryRecovery: preserveOrphanTaskDeliveryRecoveryInProcess(
          pathname,
          sourcePath,
          recoveryDirectory,
        ),
      };
    }
    if (
      args.length > 4 ||
      (args[3] !== undefined &&
        mode !== "sync" &&
        mode !== "staged-sync" &&
        mode !== "metadata" &&
        mode !== "private-fork")
    ) {
      throw new Error("SQLite source identity is supported only for sync or metadata snapshots");
    }
    const expectedSourceIdentity =
      args[3] === undefined || mode === "private-fork"
        ? undefined
        : readDatabaseFileIdentity(JSON.parse(args[3]));
    const staged = mode === "staged-sync" || mode === "staged-async";
    if (staged && !stagingRoot) {
      throw new Error("SQLite staged snapshot requires its owner-allocated directory");
    }
    if (mode === "update-generation") {
      const { readUpdateDatabaseGenerations } = await import("./update-database-generations.js");
      return {
        ok: true,
        generation: JSON.stringify(readUpdateDatabaseGenerations([pathname])[pathname]),
      };
    }
    if (mode === "staging-reconcile") {
      reconcileSqliteSnapshotRetirement(pathname);
      return { ok: true, location: pathname };
    }
    if (mode === "staging-create" || mode === "staging-create-legacy") {
      const owned = createSqliteSnapshotStagingTokenSync(
        pathname,
        mode === "staging-create-legacy",
      );
      stagingTokens.set(owned.directory, owned.release);
      return { ok: true, location: owned.directory };
    }
    if (mode === "staging-retire") {
      const token = stagingTokens.get(pathname);
      if (!token) {
        throw new Error("SQLite snapshot token is not owned by this worker");
      }
      const retirement = beginSqliteSnapshotRetirement(pathname, { token });
      try {
        for (const _ of retireSqliteSnapshotPayload(retirement)) {
          await setImmediate();
        }
        stagingTokens.delete(pathname);
      } finally {
        retirement.release();
      }
      return { ok: true, location: pathname };
    }
    let prepared: PreparedSqliteReadOnlyLocation;
    if (mode === "private-fork") {
      if (!stagingRoot || args[3] === undefined) {
        throw new Error("SQLite private fork requires staging and its captured family");
      }
      prepared = await forkSqlitePrivateSnapshotInProcess(
        pathname,
        readSqlitePrivateSnapshotFamily(JSON.parse(args[3])),
        stagingRoot,
      );
    } else if (mode === "consolidated") {
      if (!stagingRoot || path.dirname(path.resolve(pathname)) !== path.resolve(stagingRoot)) {
        throw new Error(
          "SQLite consolidation requires its caller-owned private snapshot directory",
        );
      }
      // The backup owner admits a child staging token before reading the private
      // WAL family. Parent loss cannot let reclamation race its native backup.
      prepared = await createOnlineReadOnlyBackup(pathname, stagingRoot);
    } else if (mode === "metadata") {
      if (!expectedSourceIdentity) {
        throw new Error("SQLite metadata snapshot requires a captured source identity");
      }
      assertExistingDatabaseIdentity(
        pathname,
        expectedSourceIdentity.key,
        expectedSourceIdentity.birthtime,
      );
      assertStateDatabaseAccessAllowed(pathname);
      const liveOwner = hasVerifiedLiveSqliteOwner(pathname);
      prepared = liveOwner
        ? await createOnlineReadOnlyBackup(pathname, stagingRoot)
        : await prepareSqliteReadOnlyCopyInProcess(pathname, stagingRoot, expectedSourceIdentity);
      try {
        assertExistingDatabaseIdentity(
          pathname,
          expectedSourceIdentity.key,
          expectedSourceIdentity.birthtime,
        );
        assertStateDatabaseAccessAllowed(pathname);
      } catch (error) {
        await prepared.cleanupAsync();
        throw error;
      }
    } else {
      const destination = staged && stagingRoot ? { directory: stagingRoot } : stagingRoot;
      prepared =
        mode === "sync" || mode === "staged-sync"
          ? await prepareSqliteReadOnlyCopyInProcess(pathname, destination, expectedSourceIdentity)
          : await prepareSqliteReadOnlyLocationInProcess(pathname, destination);
    }
    const directory = prepared.cleanupRoot ?? path.dirname(prepared.location);
    // Delivery can precede its callback: the caller must be able to retire immediately.
    // Keep cleanup custody, but release the producer's native lock before publication.
    releaseSnapshotTempDirectory(directory);
    registerSnapshotTempDirectory(directory);
    retainPrepared(prepared);
    return { ok: true, location: prepared.location };
  } catch (error) {
    const contention = error instanceof SqliteSourceChangedError || isSqliteLockError(error);
    const allocationRefused =
      (mode === "staging-create" || mode === "staging-create-legacy") &&
      isPrivateDirectoryCreationRefused(error);
    const prefix =
      (isSqliteSnapshotCapacityError(error) ? SQLITE_SNAPSHOT_CAPACITY_PREFIX : "") +
      (contention ? SQLITE_INSPECTION_CONTENTION_PREFIX : "") +
      (allocationRefused ? SQLITE_SNAPSHOT_ALLOCATION_REFUSED_PREFIX : "");
    // Engine probes moved native reads into this child; callers still classify corruption.
    // Released snapshot modes retain their exact { ok, message } response shape.
    const errcode =
      mode === "backup-engine" ||
      mode === "backup-engine-preserving" ||
      mode === "state-sqlite-populated"
        ? sqliteExtendedResultCode(error)
        : undefined;
    return {
      ok: false,
      message: `${prefix}${formatSqliteReadOnlyInspectionFailure(error)}`,
      ...(errcode === undefined ? {} : { errcode }),
    };
  }
}

function runSession(): void {
  let busy = false;
  let closeRequested = false;
  let stopping = false;
  let finalExitCode = 0;
  let retiring = false;
  let activeWork = Promise.resolve();
  const transfers = createSqliteWorkerTransferOwner();
  let activeTransfer: { requestId: number; transferId: number; label: string } | undefined;
  const stop = (failed = false, orphaned = false) => {
    if (failed) {
      finalExitCode = 1;
    }
    if (stopping) {
      return;
    }
    stopping = true;
    // Pending imports and copies must settle before releasing their native tokens.
    const retire = async () => {
      if (orphaned) {
        for (const [directory, token] of stagingTokens) {
          registerSnapshotTempDirectory(directory, token);
          // A surviving copy holds a read token and finishes its own retirement.
          await removeTempDirectoryAsync(directory);
        }
      }
      await cleanupSnapshotOperations();
      const cleanup = [() => transfers.close(), ...stagingTokens.values()];
      for (const close of cleanup) {
        try {
          close();
        } catch (error) {
          finalExitCode = 1;
          process.stderr.write(
            `SQLite read-only worker cleanup failed: ${formatSqliteReadOnlyInspectionFailure(error)}\n`,
          );
        }
      }
      stagingTokens.clear();
      activeTransfer = undefined;
      process.stdin.destroy();
      if (process.connected) {
        process.disconnect?.();
      }
      process.exitCode = finalExitCode;
    };
    void activeWork.then(retire, retire);
  };
  const send = (id: number, result: unknown, failed = false, onSent?: () => void) => {
    if (stopping) {
      return;
    }
    if (!process.connected || !process.send) {
      stop(true);
      return;
    }
    // A terminal reply closes admission now, but IPC stays owned until its write drains.
    retiring ||= failed;
    try {
      process.send({ id, result }, (error) => {
        if (error || failed) {
          stop(true);
          return;
        }
        onSent?.();
        if (closeRequested && !busy) {
          stop();
        }
      });
    } catch {
      stop(true);
    }
  };
  const fail = (id: number, error: unknown) => {
    send(id, { ok: false, message: formatSqliteReadOnlyInspectionFailure(error) }, true);
  };
  process.once("disconnect", () => stop(busy, true));
  process.on("message", (message: unknown) => {
    if (stopping || retiring) {
      return;
    }
    if (message === "close") {
      if (busy) {
        closeRequested = true;
      } else {
        stop();
      }
      return;
    }
    if (
      isRecord(message) &&
      activeTransfer &&
      message.id === activeTransfer.requestId &&
      isRecord(message.transfer)
    ) {
      const { requestId, transferId, label } = activeTransfer;
      try {
        if (message.transfer.transferId !== transferId) {
          throw new Error(`${label} transfer identity changed`);
        }
        if (message.transfer.type === "next") {
          send(requestId, {
            type: "frame",
            frame: encodeSqliteAuthTransferFrame(transfers.next(transferId)),
          });
        } else if (message.transfer.type === "end") {
          transfers.end(transferId);
          activeTransfer = undefined;
          busy = false;
          send(requestId, { type: "complete" });
        } else {
          throw new Error(`Invalid ${label.toLowerCase()} transfer command`);
        }
      } catch (error) {
        fail(requestId, error);
      }
      return;
    }
    if (
      !busy &&
      isRecord(message) &&
      typeof message.id === "number" &&
      Number.isSafeInteger(message.id) &&
      Array.isArray(message.args) &&
      message.args.length === 2 &&
      (message.args[0] === "auth-profile-rows" || message.args[0] === "operation") &&
      typeof message.args[1] === "string"
    ) {
      const id = message.id;
      const pathname = message.args[1];
      const operation = message.args[0] === "operation";
      const read = operation ? message.operation : message.auth;
      busy = true;
      const execute = async () => {
        if (
          !isRecord(read) ||
          typeof read.expectedIdentity !== "string" ||
          !read.expectedIdentity.startsWith("file:") ||
          (read.expectedBirthtime !== undefined && typeof read.expectedBirthtime !== "string")
        ) {
          throw new Error(
            operation
              ? "SQLite read requires captured physical ownership"
              : "Auth profile read requires captured physical ownership",
          );
        }
        const { expectedIdentity, expectedBirthtime } = read;
        if (operation) {
          if (typeof read.command !== "string") {
            throw new Error("Invalid SQLite read-only operation encoding");
          }
          const command: unknown = deserialize(Buffer.from(read.command, "base64"));
          if (!isRecord(command) || typeof command.type !== "string" || !("input" in command)) {
            throw new Error("Invalid SQLite read-only operation");
          }
          const request = { type: command.type, input: command.input };
          await sqliteReadOnlyOperations.prepare(request.type);
          if (stopping) {
            return;
          }
          if (!sqliteReadOnlyOperations.has(request)) {
            throw new Error(`Unknown SQLite read-only operation: ${request.type}`);
          }
          assertExistingDatabaseIdentity(pathname, expectedIdentity, expectedBirthtime);
          const value = await sqliteReadOnlyOperations.execute(request, {
            path: pathname,
            env: process.env,
            assertCurrent: () => {
              if (stopping) {
                throw new Error("SQLite read-only worker is stopping");
              }
              assertExistingDatabaseIdentity(pathname, expectedIdentity, expectedBirthtime);
            },
          });
          if (stopping) {
            return;
          }
          assertExistingDatabaseIdentity(pathname, expectedIdentity, expectedBirthtime);
          const handle = transfers.start(
            [{ kind: "result", value: { operation: request.type, value } }].values(),
            { kinds: ["result"] },
          );
          activeTransfer = { requestId: id, transferId: handle.id, label: "SQLite operation" };
          send(id, { type: "start", handle });
          return;
        }
        // Domain code stays child-only; importing it from the host would reverse storage ownership.
        const { readAuthProfileRowsReadOnly } =
          await import("../agents/auth-profiles/sqlite-json.js");
        const openReadOnlyDatabase: AuthProfileReadDatabaseOpener =
          read.immutable === true
            ? (databasePath, options) =>
                openNodeSqliteDatabase(resolveImmutableSqliteFileUri(databasePath), {
                  ...options,
                  readOnly: true,
                })
            : read.artifactPreserving === true
              ? (await import("./sqlite-snapshot-source.js")).openSqliteReadOnlyDatabase
              : (databasePath, options) =>
                  openNodeSqliteDatabase(databasePath, { ...options, readOnly: true });
        if (stopping) {
          return;
        }
        assertExistingDatabaseIdentity(pathname, expectedIdentity, expectedBirthtime);
        const rows = readAuthProfileRowsReadOnly(
          pathname,
          openReadOnlyDatabase,
          readSqliteAuthSchema(read.schema),
          expectedIdentity,
          read.retainReader === true,
        );
        if (read.artifactPreserving === true) {
          rows.cacheable = false;
        }
        assertExistingDatabaseIdentity(pathname, expectedIdentity, expectedBirthtime);
        function* rowFields() {
          for (const batch of jsonFieldBatches(rows)) {
            yield { kind: "fields", value: batch };
          }
        }
        const handle = transfers.start(rowFields(), { kinds: ["fields"] });
        activeTransfer = { requestId: id, transferId: handle.id, label: "Auth profile" };
        send(id, { type: "start", handle });
      };
      activeWork = (
        isRecord(read) && read.artifactPreserving === true
          ? withArtifactPreservingStateReads(execute, { agentDatabases: true })
          : execute()
      )
        .catch((error: unknown) => fail(id, error))
        .finally(scheduleOpenClawCompileCacheFlush);
      return;
    }
    if (
      busy ||
      !message ||
      typeof message !== "object" ||
      Object.keys(message).length !== 2 ||
      !("id" in message) ||
      typeof message.id !== "number" ||
      !Number.isSafeInteger(message.id) ||
      !("args" in message) ||
      !isStringArray(message.args) ||
      (message.args[0] !== "sync" &&
        message.args[0] !== "private-fork" &&
        !isSqliteSnapshotStagingMode(message.args[0]))
    ) {
      stop(true);
      return;
    }
    busy = true;
    const id = message.id;
    const staging = isSqliteSnapshotStagingMode(message.args[0]);
    let prepared: PreparedSqliteReadOnlyLocation | undefined;
    activeWork = inspect(message.args, (snapshot) => {
      prepared = snapshot;
    })
      .then((inspected) => {
        const result: SqliteReadOnlyWorkerResult =
          Buffer.byteLength(JSON.stringify(inspected)) > SQLITE_READONLY_WORKER_MAX_BUFFER
            ? { ok: false, message: "exceeded its output buffer" }
            : inspected;
        // Failed private recovery must retire this process, never admit another read.
        send(id, result, !result.ok && !staging, () => {
          if (prepared) {
            releaseSnapshotTempDirectory(prepared.cleanupRoot ?? path.dirname(prepared.location));
          }
          busy = false;
        });
      })
      .catch((error: unknown) => fail(id, error))
      .finally(scheduleOpenClawCompileCacheFlush);
  });
  if (process.argv[4] === SQLITE_READONLY_SESSION_READY_ARG) {
    try {
      process.send?.("ready", (error) => {
        if (error) {
          stop(true);
        }
      });
    } catch {
      stop(true);
    }
  }
}

async function runOneShot(args: string[]): Promise<void> {
  const staged = args[0] === "staged-sync" || args[0] === "staged-async";
  const directory = staged ? args[2] : undefined;
  let prepared: PreparedSqliteReadOnlyLocation | undefined;
  let delivered = false;
  process.stdout.on("error", () => {
    // The write callback owns delivery failure, including a vanished parent.
  });
  try {
    // The independent token child must not retire a surviving copy's destination.
    const release = directory ? acquireSqliteSnapshotReadToken(directory) : undefined;
    let result: SqliteReadOnlyWorkerResult;
    try {
      result = await inspect(args, (snapshot) => {
        prepared = snapshot;
      });
    } finally {
      release?.();
    }
    if (!result.ok) {
      process.exitCode = 1;
    }
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(JSON.stringify(result), (error) => (error ? reject(error) : resolve()));
    });
    delivered = true;
    if (prepared) {
      releaseSnapshotTempDirectory(prepared.cleanupRoot ?? path.dirname(prepared.location));
    }
  } finally {
    if (!delivered) {
      await cleanupSnapshotOperations();
      if (directory) {
        await removeTempDirectoryAsync(directory);
      }
    }
  }
}

if (process.argv[2] === SQLITE_READONLY_CHILD_ARG) {
  // One-shot stdout is the JSON result, and sessions may inherit a JSON caller's stdout.
  routeLogsToStderr();
  useConnectionScopedSqliteDatabaseAdmissionFacts();
  if (process.argv[3] === "session" && process.send) {
    runSession();
  } else {
    void runOneShot(process.argv.slice(3)).catch((error: unknown) => {
      process.exitCode = 1;
      process.stderr.write(`${formatSqliteReadOnlyInspectionFailure(error)}\n`);
    });
  }
}
