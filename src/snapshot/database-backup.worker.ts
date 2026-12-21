import { readBackupEngine } from "../infra/database-engine/physical-store.js";
import { withDatabasePortConnection } from "../infra/database-engine/port-provider.js";
import { readPostgresStoreMetadata } from "../infra/database-engine/postgres-store-metadata.js";
import { serveWorkerTasks } from "../infra/worker-task-server.js";
import {
  discardPostgresNamespace,
  fingerprintPostgresDatabase,
  fingerprintPostgresUpdateDatabase,
  pruneOrphanedPostgresCaptures,
} from "./database-backup-core.worker.js";
import { PostgresRecoveryDatabaseMismatchError } from "./database-backup-errors.js";
import {
  capturePostgresBackupInWorker,
  preparePostgresRestoreInWorker,
  preflightPostgresUpgradeInWorker,
  clonePostgresUpgradeInWorker,
  retirePostgresUpgradeInWorker,
  refreshPostgresUpdateRecoveryInWorker,
  type BackupTask,
  type BackupReply,
} from "./database-backup.operations.js";
import { readPostgresConnectionIdentity } from "./postgres-generation.js";

serveWorkerTasks<BackupReply, BackupTask>((task, _channel, control) => {
  if (task.operation === "preflight-upgrade") {
    return control.runNativeSection(() => preflightPostgresUpgradeInWorker(task.params));
  }
  if (task.operation === "clone-upgrade") {
    return control.runNativeSection(() =>
      clonePostgresUpgradeInWorker({ ...task.params, assertCurrent: control.throwIfCancelled }),
    );
  }
  if (task.operation === "refresh-update") {
    return control.runNativeSection(() =>
      refreshPostgresUpdateRecoveryInWorker({
        ...task.params,
        assertCurrent: control.throwIfCancelled,
      }),
    );
  }
  if (task.operation === "fingerprint-update") {
    const anchor = readBackupEngine(task.params.sourcePath);
    if (anchor.engine !== "postgres") {
      throw new Error("PostgreSQL anchor disappeared.");
    }
    return withDatabasePortConnection(task.params.config, (client) =>
      fingerprintPostgresUpdateDatabase({
        client,
        anchor,
        includeImage: task.params.includeImage,
        captureOwner: task.params.captureOwner,
      }),
    );
  }
  if (task.operation === "retire-upgrade") {
    return control.runNativeSection(async () => {
      try {
        await retirePostgresUpgradeInWorker({
          ...task.params,
          assertCurrent: control.throwIfCancelled,
        });
      } catch (error) {
        control.throwIfCancelled();
        if (error instanceof PostgresRecoveryDatabaseMismatchError) {
          return { retirement: "database-mismatch" as const };
        }
        throw error;
      }
      return undefined;
    });
  }
  if (task.operation === "discard") {
    return control.runNativeSection(() =>
      withDatabasePortConnection(task.params.config, async (client) => {
        for (const namespace of task.params.namespaces) {
          control.throwIfCancelled();
          await discardPostgresNamespace(client, namespace);
        }
      }),
    );
  }
  if (
    task.operation === "fingerprint" ||
    task.operation === "family" ||
    task.operation === "prune"
  ) {
    const anchor = readBackupEngine(task.params.sourcePath);
    if (anchor.engine !== "postgres") {
      throw new Error("PostgreSQL anchor disappeared.");
    }
    if (task.operation === "prune") {
      const { directoryPrefix } = task.params;
      return withDatabasePortConnection(task.params.config, (client) =>
        pruneOrphanedPostgresCaptures(client, { storeId: anchor.storeId, directoryPrefix }),
      );
    }
    if (task.operation === "fingerprint") {
      return withDatabasePortConnection(task.params.config, (client) =>
        fingerprintPostgresDatabase({
          client,
          anchor,
          databaseIdentity: task.params.databaseIdentity,
        }),
      );
    }
    const { config, databaseIdentity, pluginOwners } = task.params;
    return withDatabasePortConnection(config, async (client) => {
      if (
        databaseIdentity !== undefined &&
        (await readPostgresConnectionIdentity(client)) !== databaseIdentity
      ) {
        control.throwIfCancelled();
        return { family: "database-mismatch" as const };
      }
      const { store, version } = await readPostgresStoreMetadata(client, anchor);
      const { loadDatabasePortDescriptor } =
        await import("../infra/database-engine/port-provider-descriptor.js");
      return (await loadDatabasePortDescriptor(store, config, { version, pluginOwners })).id;
    });
  }
  return control.runNativeSection<BackupReply>(() =>
    task.operation === "capture"
      ? capturePostgresBackupInWorker({ ...task.params, assertCurrent: control.throwIfCancelled })
      : preparePostgresRestoreInWorker({
          ...task.params,
          assertCurrent: control.throwIfCancelled,
        }),
  );
});
