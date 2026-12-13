import type {
  SessionGoalManagementCommit,
  SessionGoalManagementInput,
} from "./goals-operations.types.js";
import type {
  PendingInputHistoryQuery,
  PendingInputHistorySnapshot,
} from "./session-pending-input-history.types.js";
import type {
  PendingInputMutation,
  PendingInputMutationReceipt,
  PendingInputRead,
  PendingInputSnapshot,
  PendingInputSourceSnapshot,
} from "./session-pending-input-operations.types.js";
import type { projectPendingInputReceipts } from "./session-pending-input-value.js";

export type SessionActorMemoryPendingReads = {
  "session.pendingInput.read": {
    input: PendingInputRead;
    output: PendingInputSnapshot | PendingInputSourceSnapshot;
  };
  "session.pendingInput.history": {
    input: PendingInputHistoryQuery;
    output: PendingInputHistorySnapshot;
  };
  "session.pendingInput.receipts": {
    input: { sessionKey: string; sessionId: string; runIds: readonly string[] };
    output: ReturnType<typeof projectPendingInputReceipts>;
  };
};

export type SessionActorMemoryPendingWrites = {
  "session.pendingInput.mutate": {
    input: PendingInputMutation;
    output: PendingInputMutationReceipt;
  };

  "session.goal.mutate": { input: SessionGoalManagementInput; output: SessionGoalManagementCommit };
};
