import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import type { AgentWorkerOperationContext } from "../../state/openclaw-agent-operation-context.js";
import { withSqliteSessionDeletionWorkerParticipant } from "./session-accessor.sqlite-deletion.js";
import { readSessionIdentitySnapshot } from "./session-accessor.sqlite-entry-store.js";
import { mutateSqliteSessionAtMessageInTransaction } from "./session-accessor.sqlite-message-cut.js";
import { prepareSessionEntryReplacementPublication } from "./session-accessor.sqlite-replacement-publication.js";
import { transferSessionEntryWorkerCandidate } from "./session-entry-patch.worker.js";
import {
  inPlaceSessionMessageCutPreflightNeedsWrite,
  refuseInPlaceSessionMessageCutInDatabase,
} from "./session-message-cut-in-place.kernel.js";
import {
  readSharedMessageCutPath,
  type SharedMessageCutPath,
} from "./session-message-cut-shared.js";
import type {
  SessionMessageCutCandidate,
  SessionMessageCutCommit,
  SessionMessageCutIntent,
  SessionMessageCutPreflight,
} from "./session-message-cut.types.js";
import { runSessionNativeBindingTransaction } from "./session-native-binding.worker.js";
import type {
  SessionForkMessageCutCommit,
  SessionForkOperations,
} from "./session-parent-fork.types.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";

export function preflightSessionMessageCut(
  input: SessionMessageCutPreflight,
  context: AgentWorkerOperationContext,
) {
  const refuse = (database: OpenClawAgentDatabase) =>
    refuseInPlaceSessionMessageCutInDatabase(
      database,
      input.sessionId,
      input.entry,
      input.intent,
      input.sourceRepositoryWorkspaceId,
    );
  const database = context.open();
  return inPlaceSessionMessageCutPreflightNeedsWrite(database, input.sessionId)
    ? context.writeTransaction(
        "session.transcript.message-cut-preflight",
        "Session history navigation",
        refuse,
      )
    : refuse(database);
}

export function commitSessionForkMessageCut(
  input: SessionForkMessageCutCommit,
  context: AgentWorkerOperationContext,
) {
  return commitSessionMessageCut(
    { agentId: input.agentId, intent: input.intent },
    context,
    input.sourceRepositoryWorkspaceId,
    input.sharedPath,
  );
}

export function prepareSessionForkMessageCut(
  input: SessionForkOperations["session.messageCut.forkPath"]["input"],
  { open }: Pick<AgentWorkerOperationContext, "open">,
) {
  const database = open();
  return runSqliteReadSnapshotSync(database.db, () => readSharedMessageCutPath(database, input));
}

export function commitSessionMessageCut(
  input: Omit<SessionMessageCutCommit, "intent"> & { intent: SessionMessageCutIntent },
  context: AgentWorkerOperationContext,
  sourceRepositoryWorkspaceId?: string,
  sharedPath?: SharedMessageCutPath,
) {
  const mutate = (database: OpenClawAgentDatabase) => {
    const intent = input.intent;
    const identityKeys = uniqueStrings([
      ...collectSessionEntryLookupKeys(intent.sourceKey),
      ...collectSessionEntryLookupKeys(intent.targetKey),
    ]);
    const previous = readSessionIdentitySnapshot(database, identityKeys);
    let projectionNeedsReconcile = false;
    const result = mutateSqliteSessionAtMessageInTransaction(
      database,
      { ...context.options, agentId: input.agentId, sessionKey: intent.sourceKey },
      intent,
      {
        sourceRepositoryWorkspaceId,
        sharedPath,
        scheduleProjectionReconcile: false,
        onProjectionReconcileNeeded: () => {
          projectionNeedsReconcile = true;
        },
      },
    );
    const candidate: SessionMessageCutCandidate = {
      kind: "session-message-cut",
      result,
      projectionNeedsReconcile,
      previousSessionIds: [...previous.values()].flatMap((entry) =>
        entry.sessionId ? [entry.sessionId] : [],
      ),
      publication:
        result.status === "created"
          ? prepareSessionEntryReplacementPublication(
              {
                previous,
                current: readSessionIdentitySnapshot(database, identityKeys),
                pendingArchiveRecovery: false,
                membershipInvalidatedKeys: [intent.targetKey],
                maintenancePlans: [],
              },
              database,
            )
          : undefined,
    };
    return candidate;
  };
  if (input.nativeBindings) {
    return runSessionNativeBindingTransaction(
      input.nativeBindings,
      context,
      "session.transcript.message-cut",
      "Session history navigation",
      (database, wrapReceipt) =>
        transferSessionEntryWorkerCandidate(database, context.admit, mutate(database), wrapReceipt),
    );
  }
  return withSqliteSessionDeletionWorkerParticipant(
    () => {},
    () =>
      context.writeTransaction(
        "session.transcript.message-cut",
        "Session history navigation",
        (database) =>
          transferSessionEntryWorkerCandidate(database, context.admit, mutate(database)),
      ),
  );
}
