import type { WorkerOperationContext } from "../state/worker-operation-registry.js";
import { listOpenSessionInboxRowsInDatabase } from "./session-inbox.kernel.js";

export const sessionInboxOperations = {
  "sessionInbox.listOpen": (
    input: { targetSessionKey: string },
    { open }: WorkerOperationContext,
  ) => listOpenSessionInboxRowsInDatabase(open().db, input.targetSessionKey),
};
