import type { EngineConnection } from "../../infra/sql-connection.js";
import type { SqliteWorkerCommand } from "../../infra/sqlite-worker-contract.js";
import { getSqliteWorkerStateContext } from "../../infra/sqlite-worker-state-context.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { loadMutableCronStoreInWorker } from "./load.worker.js";
import { registerCronQuarantineInDatabase } from "./quarantine.kernel.js";
import { recordCronRunInDatabase } from "./run-history.kernel.js";
import { ensureCronRunReceiptSchema } from "./run-receipt-store.js";
import { executeCronStoreSaveCommand } from "./save.worker.js";
import type { CronStateWorkerOperations } from "./worker-contract.js";

type LazyWorkerSlot<T> = {
  readonly prepare: () => Promise<void> | undefined;
  readonly require: () => T;
};

function createLazyWorkerSlot<T>(
  load: () => Promise<T>,
  notPreparedMessage: string,
): LazyWorkerSlot<T> {
  const loadModule = createLazyRuntimeModule(load);
  let loaded: T | undefined;
  return {
    prepare() {
      if (loaded) {
        return undefined;
      }
      return loadModule().then((value) => {
        loaded = value;
      });
    },
    require() {
      if (!loaded) {
        throw new Error(notPreparedMessage);
      }
      return loaded;
    },
  };
}

function prepareSlots(...slots: LazyWorkerSlot<unknown>[]): () => Promise<void> | undefined {
  return () => {
    const pending = slots
      .map((slot) => slot.prepare())
      .filter((promise): promise is Promise<void> => promise !== undefined);
    return pending.length > 0 ? Promise.all(pending).then(() => undefined) : undefined;
  };
}

function runCronWriteTransaction<T>(
  database: OpenClawStateDatabase,
  operationLabel: string,
  write: (db: EngineConnection) => T,
): T {
  return runOpenClawStateWriteTransaction(
    ({ db }) => write(db),
    { database, path: database.path, env: getSqliteWorkerStateContext().environment },
    { operationLabel },
  );
}

const queue = createLazyWorkerSlot(
  () => import("./run-queue.worker.js"),
  "Cron queue worker is not prepared",
);
const receipts = createLazyWorkerSlot(
  () => import("./run-receipt.worker.js"),
  "Cron receipts worker is not prepared",
);
const finalization = createLazyWorkerSlot(
  () => import("./run-finalization.worker.js"),
  "Cron finalization worker is not prepared",
);
const recovery = createLazyWorkerSlot(
  () => import("./run-recovery.worker.js"),
  "Cron recovery worker is not prepared",
);
const maintenance = createLazyWorkerSlot(
  () => import("./runtime-maintenance.worker.js"),
  "Cron maintenance worker is not prepared",
);
const mutation = createLazyWorkerSlot(
  () => import("./guarded-mutation.worker.js"),
  "Cron mutation worker is not prepared",
);
const scratch = createLazyWorkerSlot(
  () => import("./scratch.worker.js"),
  "Cron scratch worker is not prepared",
);
const externalState = createLazyWorkerSlot(
  () => import("./external-state.worker.js"),
  "Cron external-state worker is not prepared",
);
const scheduler = createLazyWorkerSlot(
  () => import("./scheduler-state.worker.js"),
  "Cron scheduler worker is not prepared",
);
const schedulerActor = createLazyWorkerSlot(
  () => import("./scheduler-actor.worker.js"),
  "Cron scheduler actor is not prepared",
);
const proactive = createLazyWorkerSlot(
  () => import("../default-proactive-job.worker.js"),
  "Default automation provisioning worker is not prepared",
);
const memberSources = createLazyWorkerSlot(
  () => import("./member-source-role-import.worker.js"),
  "Cron member source import worker is not prepared",
);

// Scheduled and requested runs finalize later, possibly during shutdown after an update
// replaced chunks, so their finalization loads with the owner that claims them.
const prepareSchedulerActor = prepareSlots(schedulerActor, finalization);
const prepareQueue = prepareSlots(queue, finalization);

type CronCommandType = keyof CronStateWorkerOperations;
type CronCommand<K extends CronCommandType> = Extract<
  SqliteWorkerCommand<CronStateWorkerOperations>,
  { type: K }
>;
type CronCommandDescriptor<K extends CronCommandType> = {
  prepare?: () => Promise<void> | undefined;
  execute: (
    command: CronCommand<K>,
    database: OpenClawStateDatabase,
  ) => CronStateWorkerOperations[K]["output"];
};

const cronCommandDescriptors: {
  [K in CronCommandType]: CronCommandDescriptor<K>;
} = {
  "cron.importLegacyMemberSources": {
    prepare: memberSources.prepare,
    execute: (command, database) =>
      memberSources.require().importLegacyCronMemberSourcesInWorker(database, command.input),
  },
  "cron.schedulerStart": {
    prepare: prepareSchedulerActor,
    execute: (command, database) =>
      schedulerActor.require().runCronSchedulerInWorker(database, command),
  },
  "cron.schedulerTick": {
    prepare: prepareSchedulerActor,
    execute: (command, database) =>
      schedulerActor.require().runCronSchedulerInWorker(database, command),
  },
  "cron.schedulerRefresh": {
    prepare: prepareSchedulerActor,
    execute: (command, database) =>
      schedulerActor.require().runCronSchedulerInWorker(database, command),
  },
  "cron.schedulerStop": {
    prepare: prepareSchedulerActor,
    execute: (command) => schedulerActor.require().stopCronSchedulerInWorker(command.input),
  },
  "cron.requestRuns": {
    prepare: prepareQueue,
    execute: (command, database) =>
      queue.require().requestCronRunsInWorker(database, command.input),
  },
  "cron.drainQueue": {
    prepare: prepareQueue,
    execute: (command, database) => queue.require().drainCronQueueInWorker(database, command.input),
  },
  "cron.cancelRequests": {
    prepare: prepareQueue,
    execute: (command, database) =>
      queue.require().cancelCronRequestsInWorker(database, command.input),
  },
  "cron.reconcileRunSlot": {
    prepare: prepareQueue,
    execute: (command, database) =>
      queue.require().reconcileCronRunSlotInWorker(database, command.input),
  },
  "cron.provisionDefaultProactive": {
    prepare: proactive.prepare,
    execute: (command, database) =>
      proactive.require().provisionDefaultProactiveJobInWorker(database, command.input),
  },
  "cron.registerQuarantine": {
    execute: (command, database) =>
      runCronWriteTransaction(database, command.type, (db) =>
        registerCronQuarantineInDatabase(db, command.input),
      ),
  },
  "cron.recordSkippedRuns": {
    prepare: scheduler.prepare,
    execute: (command, database) =>
      scheduler.require().recordSkippedCronRunsInWorker(database, command.input),
  },
  "cron.mutateExternalState": {
    prepare: externalState.prepare,
    execute: (command, database) =>
      externalState.require().mutateCronExternalStateInWorker(database, command.input),
  },
  "cron.writeScratch": {
    prepare: scratch.prepare,
    execute: (command, database) =>
      scratch.require().writeCronScratchInWorker(database, command.input),
  },
  "cron.mutateJobs": {
    prepare: mutation.prepare,
    execute: (command, database) =>
      mutation.require().mutateCronJobsInWorker(database, command.input),
  },
  "cron.recordRun": {
    execute: (command, database) =>
      runCronWriteTransaction(database, command.type, (db) =>
        recordCronRunInDatabase(db, command.input),
      ),
  },
  "cron.finalizeRuns": {
    prepare: finalization.prepare,
    execute: (command, database) =>
      finalization.require().finalizeCronRunsInWorker(database, command.input),
  },
  "cron.markDeliveryStarted": {
    prepare: receipts.prepare,
    execute: (command, database) =>
      receipts.require().markCronDeliveryStartedInWorker(database, command.input),
  },
  "cron.bindReceiptExecution": {
    prepare: receipts.prepare,
    execute: (command, database) =>
      receipts.require().bindCronRunReceiptExecutionInWorker(database, command.input),
  },
  "cron.removeStaleFamily": {
    prepare: receipts.prepare,
    execute: (command, database) =>
      receipts.require().removeStaleCronFamilyInWorker(database, command.input),
  },
  "cron.loadMutable": {
    execute: (command, database) =>
      loadMutableCronStoreInWorker(
        database,
        command.input.storeKey,
        command.input.defaultStorePath,
        command.input.includeConfigRevisions,
      ),
  },
  "cron.recoverRuns": {
    prepare: recovery.prepare,
    execute: (command, database) =>
      recovery.require().recoverCronRunsInWorker(database, command.input),
  },
  "cron.scheduleUnowned": {
    prepare: maintenance.prepare,
    execute: (command, database) =>
      maintenance.require().scheduleUnownedCronJobsInWorker(database, command.input),
  },
  "cron.maintainHistory": {
    prepare: maintenance.prepare,
    execute: (command, database) =>
      maintenance.require().maintainCronRunHistoryInWorker(database, command.input),
  },
  "cron.recordFailureAlertOutcome": {
    prepare: maintenance.prepare,
    execute: (command, database) =>
      maintenance.require().recordCronFailureAlertOutcomeInWorker(database, command.input),
  },
  "cron.initializeRunReceipts": {
    execute: (_command, database) =>
      runCronWriteTransaction(database, "cron.run-receipt.initialize", ensureCronRunReceiptSchema),
  },
  "cron.save": {
    execute: (command, database) =>
      executeCronStoreSaveCommand(
        command,
        database,
      ) as CronStateWorkerOperations["cron.save"]["output"], // SAFETY: command.type narrowed to cron.save
  },
  "cron.saveChanges": {
    execute: (command, database) =>
      executeCronStoreSaveCommand(
        command,
        database,
      ) as CronStateWorkerOperations["cron.saveChanges"]["output"], // SAFETY: command.type narrowed to cron.saveChanges
  },
};

export function prepareCronStateWorkerCommand(type: PropertyKey): Promise<void> | undefined {
  if (typeof type !== "string" || !Object.hasOwn(cronCommandDescriptors, type)) {
    return undefined;
  }
  return cronCommandDescriptors[type as CronCommandType].prepare?.(); // SAFETY: type validated against cronCommandDescriptors
}

export function isCronStateWorkerCommand(command: {
  type: string;
  input: unknown;
}): command is SqliteWorkerCommand<CronStateWorkerOperations> {
  return Object.hasOwn(cronCommandDescriptors, command.type);
}

export function executeCronStateCommand(
  command: SqliteWorkerCommand<CronStateWorkerOperations>,
  database: OpenClawStateDatabase,
): CronStateWorkerOperations[CronCommandType]["output"] {
  if (!Object.hasOwn(cronCommandDescriptors, command.type)) {
    throw new Error("Unknown Cron shared-state worker command");
  }
  // SAFETY: descriptor keyed by command.type
  const descriptor = cronCommandDescriptors[command.type] as CronCommandDescriptor<
    typeof command.type
  >;
  return descriptor.execute(command, database);
}
