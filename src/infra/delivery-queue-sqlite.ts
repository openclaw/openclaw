import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "../state/openclaw-state-db-readonly.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  failedDeliveryQueueHealthAdmission,
  isDeliveryQueueTombstonePruneDue,
  nextDeliveryQueueTombstoneExpiryAdmission,
  type FailedDeliveryQueueHealth,
} from "./delivery-queue-cache.js";
import {
  countPendingDeliveryQueueEntriesInDatabase,
  loadDeliveryQueueEntriesInDatabase,
  prepareDeliveryQueueTerminalEntry,
  terminalizePendingDeliveryQueueEntryInDatabase,
  type TerminalizePendingDeliveryQueueEntryParams,
  type TerminalizePendingDeliveryQueueEntryResult,
} from "./delivery-queue-sqlite.kernel.js";
import type { DeliveryQueueEntryState } from "./delivery-queue-sqlite.types.js";
import {
  captureDeliveryQueueStateContext,
  resolveDeliveryQueueStateEnv,
  type DeliveryQueueStateContext,
} from "./delivery-queue-state-context.js";
import { executeDeliveryQueueOperation } from "./delivery-queue-worker-store.js";
import { peekSqliteDatabaseAdmissionForPath } from "./sqlite-database-admission.js";

export type {
  DeliveryQueueCompletionRetention,
  DeliveryQueueEntryState,
} from "./delivery-queue-sqlite.types.js";

export {
  captureDeliveryQueueStateContext,
  resolveDeliveryQueueStateEnv,
  type DeliveryQueueStateContext,
} from "./delivery-queue-state-context.js";

function openStateDatabase(stateDir?: string, context?: DeliveryQueueStateContext) {
  return openOpenClawStateDatabase({
    env: resolveDeliveryQueueStateEnv(stateDir, context),
  });
}

export async function inspectDeliveryQueueReceipt(
  queueName: string,
  id: string,
  includePending: boolean,
  context: DeliveryQueueStateContext,
) {
  const result = await executeDeliveryQueueOperation(context, undefined, {
    type: "deliveryQueue.inspectReceipt",
    input: { queueName, id, includePending },
  });
  context.workerContext.admission.assertCurrent();
  return result;
}

export function loadDeliveryQueueEntries(
  queueName: string,
  stateDir?: string,
): DeliveryQueueEntryState[] {
  return loadDeliveryQueueEntriesInDatabase(openStateDatabase(stateDir), queueName);
}

export async function countFailedDeliveryQueueEntries(
  stateDir?: string,
  context?: DeliveryQueueStateContext,
): Promise<FailedDeliveryQueueHealth> {
  const captured = context ?? captureDeliveryQueueStateContext(stateDir);
  const cached = peekSqliteDatabaseAdmissionForPath(
    captured.workerContext.admission.databasePath,
    failedDeliveryQueueHealthAdmission,
  );
  if (cached !== undefined) {
    return cached;
  }
  return executeDeliveryQueueOperation(captured, undefined, {
    type: "deliveryQueue.countFailed",
    input: undefined,
  });
}

export async function countPendingDeliveryQueueEntries(
  queueNames: readonly string[],
  stateDir?: string,
  context?: DeliveryQueueStateContext,
): Promise<number> {
  if (queueNames.length === 0) {
    return 0;
  }
  const captured = context ?? captureDeliveryQueueStateContext(stateDir);
  const count = await executeDeliveryQueueOperation(captured, undefined, {
    type: "deliveryQueue.countPending",
    input: { queueNames: [...queueNames] },
  });
  captured.workerContext.admission.assertCurrent();
  return count;
}

export function countPendingDeliveryQueueEntriesForMaintenance(
  queueNames: readonly string[],
  stateDir?: string,
  context?: DeliveryQueueStateContext,
): number {
  if (queueNames.length === 0) {
    return 0;
  }
  return countPendingDeliveryQueueEntriesInDatabase(
    openStateDatabase(stateDir, context),
    queueNames,
  );
}

export async function countPendingDeliveryQueueEntriesReadOnly(
  queueNames: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  return (
    (await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
      (database) => countPendingDeliveryQueueEntriesInDatabase(database, queueNames),
      { env },
    )) ?? 0
  );
}

export async function pruneExpiredDeliveryQueueTombstones(
  stateDir?: string,
  context?: DeliveryQueueStateContext,
): Promise<void> {
  const captured = context ?? captureDeliveryQueueStateContext(stateDir);
  const expiry = peekSqliteDatabaseAdmissionForPath(
    captured.workerContext.admission.databasePath,
    nextDeliveryQueueTombstoneExpiryAdmission,
  );
  if (!isDeliveryQueueTombstonePruneDue(expiry, Date.now())) {
    return;
  }
  await executeDeliveryQueueOperation(captured, undefined, {
    type: "deliveryQueue.pruneTombstones",
    input: undefined,
  });
}

export function terminalizePendingDeliveryQueueEntry(
  params: TerminalizePendingDeliveryQueueEntryParams & { stateDir?: string },
  context?: DeliveryQueueStateContext,
): TerminalizePendingDeliveryQueueEntryResult {
  const prepared = prepareDeliveryQueueTerminalEntry(params);
  return terminalizePendingDeliveryQueueEntryInDatabase(
    openStateDatabase(params.stateDir, context),
    prepared,
  );
}
