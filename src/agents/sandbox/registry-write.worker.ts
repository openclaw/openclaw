import type { EngineConnection } from "../../infra/sql-connection.js";
import { requestSqliteWorkerOperationAdmission } from "../../infra/sqlite-worker-operation-admission.js";
import type { WorkerWriteOperationContext } from "../../state/worker-operation-registry.js";
import { readSandboxPersistentExecsInDatabase } from "./persistent-exec-store.kernel.js";
import { importSandboxRegistryRow } from "./registry-import.worker.js";
import {
  acquireSandboxRegistryLockInDatabase,
  releaseSandboxRegistryLockInDatabase,
} from "./registry-lock.kernel.js";
import { withSandboxRegistryWorkerReceipt } from "./registry-publication.js";
import {
  beginSandboxRegistryRemovalInDatabase,
  reserveSandboxRegistryInDatabase,
  writeSandboxRegistryInDatabase,
  writeSharedWorkspaceFilesMigrationInDatabase,
  writeSharedWorkspaceMigrationInDatabase,
  type SandboxRegistryCleanupOperations,
  type SandboxRegistryInsert,
  type SandboxRegistryLock,
  type SandboxRegistryOperations,
} from "./registry.kernel.js";
import {
  assertSandboxStateOwnerPathCurrent,
  type SandboxStateOwnerPath,
} from "./state-owner-path.js";

function writeRegistry<T>(
  context: WorkerWriteOperationContext,
  operationLabel: string,
  operation: (db: EngineConnection) => T,
  stateOwnerPath?: SandboxStateOwnerPath,
): T {
  return context.write(
    ({ db }) =>
      withSandboxRegistryWorkerReceipt(db, () => {
        if (stateOwnerPath) {
          assertSandboxStateOwnerPathCurrent(stateOwnerPath);
        }
        requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
        const result = operation(db);
        if (stateOwnerPath) {
          assertSandboxStateOwnerPathCurrent(stateOwnerPath);
        }
        requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
        return result;
      }),
    { operationLabel },
  );
}

export const sandboxRegistryOperations = {
  "sandboxRegistry.workspaceFilesMigration": (
    {
      stateOwnerPath,
      ...input
    }: SandboxRegistryOperations["sandboxRegistry.workspaceFilesMigration"]["input"],
    context: WorkerWriteOperationContext,
  ) =>
    writeRegistry(
      context,
      "sandboxRegistry.workspaceFilesMigration",
      (db) => writeSharedWorkspaceFilesMigrationInDatabase(db, input),
      stateOwnerPath,
    ),
  "sandboxRegistry.workspaceMigration": (
    {
      stateOwnerPath,
      ...input
    }: SandboxRegistryOperations["sandboxRegistry.workspaceMigration"]["input"],
    context: WorkerWriteOperationContext,
  ) =>
    writeRegistry(
      context,
      "sandboxRegistry.workspaceMigration",
      (db) => writeSharedWorkspaceMigrationInDatabase(db, input),
      stateOwnerPath,
    ),
  "sandboxRegistry.acquireLock": (
    input: SandboxRegistryLock,
    { writeAdmitted }: WorkerWriteOperationContext,
  ) =>
    writeAdmitted(({ db }) => acquireSandboxRegistryLockInDatabase(db, input), {
      operationLabel: "sandboxRegistry.acquireLock",
    }),
  "sandboxRegistry.releaseLock": (
    input: SandboxRegistryLock,
    { writeAdmitted }: WorkerWriteOperationContext,
  ) =>
    writeAdmitted(({ db }) => releaseSandboxRegistryLockInDatabase(db, input), {
      operationLabel: "sandboxRegistry.releaseLock",
    }),
  "sandboxRegistry.write": (
    { stateOwnerPath, ...input }: SandboxRegistryOperations["sandboxRegistry.write"]["input"],
    context: WorkerWriteOperationContext,
  ) =>
    writeRegistry(
      context,
      "sandboxRegistry.write",
      (db) => writeSandboxRegistryInDatabase(db, input),
      stateOwnerPath,
    ),
  "sandboxRegistry.reserve": (
    { stateOwnerPath, ...input }: SandboxRegistryOperations["sandboxRegistry.reserve"]["input"],
    context: WorkerWriteOperationContext,
  ) =>
    writeRegistry(
      context,
      "sandboxRegistry.reserve",
      (db) => reserveSandboxRegistryInDatabase(db, input),
      stateOwnerPath,
    ),
  "sandboxRegistry.beginRemoval": (
    {
      stateOwnerPath,
      ...input
    }: SandboxRegistryOperations["sandboxRegistry.beginRemoval"]["input"],
    context: WorkerWriteOperationContext,
  ) =>
    writeRegistry(
      context,
      "sandboxRegistry.beginRemoval",
      (db) => {
        if (
          input.preservePersistentExecs &&
          readSandboxPersistentExecsInDatabase(db, { containerName: input.entry.containerName })
            .length
        ) {
          return null;
        }
        return beginSandboxRegistryRemovalInDatabase(db, input);
      },
      stateOwnerPath,
    ),
  "sandboxRegistry.finishRemoval": (
    input: SandboxRegistryCleanupOperations["sandboxRegistry.finishRemoval"]["input"],
    context: WorkerWriteOperationContext,
  ) =>
    writeRegistry(context, "sandboxRegistry.finishRemoval", (db) =>
      writeSandboxRegistryInDatabase(db, {
        operation: "removeGeneration",
        kind: "container",
        entry: input,
      }),
    ),
  "sandboxRegistry.insertIfMissing": (
    input: SandboxRegistryInsert,
    context: WorkerWriteOperationContext,
  ) => importSandboxRegistryRow(input, { ...context.stateOptions(), database: context.open() }),
};
