import type {
  WorkerOperationContext,
  WorkerWriteOperationContext,
} from "../state/worker-operation-registry.js";
import {
  listOpenSessionInboxRowsInDatabase,
  listOpenSessionInboxTargetsInDatabase,
  markSessionInboxRowsInDatabase,
  pruneDeliveredSessionInboxRowsInDatabase,
  type SessionInboxMark,
} from "./session-inbox.kernel.js";

export const sessionInboxOperations = {
  "sessionInbox.listOpen": (
    input: { targetSessionKey: string },
    { open }: WorkerOperationContext,
  ) => listOpenSessionInboxRowsInDatabase(open().db, input.targetSessionKey),
  "sessionInbox.listOpenTargets": (
    _input: Record<string, never>,
    { open }: WorkerOperationContext,
  ) => listOpenSessionInboxTargetsInDatabase(open().db),
  "sessionInbox.mark": (input: SessionInboxMark, context: WorkerWriteOperationContext) =>
    context.write(({ db }) => markSessionInboxRowsInDatabase(db, input)),
  "sessionInbox.prune": (_input: Record<string, never>, context: WorkerWriteOperationContext) =>
    context.write(({ db }) => pruneDeliveredSessionInboxRowsInDatabase(db)),
};
