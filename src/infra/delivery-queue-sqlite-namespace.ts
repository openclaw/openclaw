import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import {
  replacePendingDeliveryQueueEntryInDatabase,
  movePendingDeliveryQueueEntryNamespaceInDatabase,
} from "./delivery-queue-sqlite-namespace.kernel.js";
import {
  resolveDeliveryQueueStateEnv,
  type DeliveryQueueStateContext,
} from "./delivery-queue-sqlite.js";

type MovePendingDeliveryQueueEntryNamespaceParams = Parameters<
  typeof movePendingDeliveryQueueEntryNamespaceInDatabase
>[1] & {
  stateDir?: string;
};

export function replacePendingDeliveryQueueEntry(
  params: Parameters<typeof replacePendingDeliveryQueueEntryInDatabase>[1] & {
    stateDir?: string;
  },
  context?: DeliveryQueueStateContext,
): boolean {
  return runOpenClawStateWriteTransaction(
    (database) => replacePendingDeliveryQueueEntryInDatabase(database, params),
    { env: resolveDeliveryQueueStateEnv(params.stateDir, context) },
    { operationLabel: "replace pending delivery queue entry" },
  );
}

export function movePendingDeliveryQueueEntryNamespace(
  params: MovePendingDeliveryQueueEntryNamespaceParams,
  context?: DeliveryQueueStateContext,
): "moved" | "source-changed" | "destination-exists" | "staging-missing" {
  return runOpenClawStateWriteTransaction(
    (database) => movePendingDeliveryQueueEntryNamespaceInDatabase(database, params),
    { env: resolveDeliveryQueueStateEnv(params.stateDir, context) },
    { operationLabel: "migrate delivery queue namespace" },
  );
}
