import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.types.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import type { SessionPendingInputAuthorityFacts } from "./session-pending-input-authority.js";
import type { SessionPendingInputEndCause } from "./session-pending-input-end-cause.types.js";
import type {
  SessionPendingInputCustodyRow,
  SessionPendingInputRow,
  SessionInputCompletion,
} from "./session-pending-input.types.js";
import type { RecordingLeaf } from "./transcript-entry-anchor.js";

type PendingInputIdentity = {
  sessionKey: string;
  sessionId: string;
  idempotencyKey: string;
};

export type PendingInputRead = PendingInputStageRead | PendingInputSourceRead;

type PendingInputStageRead = PendingInputIdentity & {
  kind: "stage";
  trackCompletion: boolean;
};

export type PendingInputSourceRead = PendingInputIdentity & {
  kind: "source";
  pendingOnly: boolean;
  requesterSettleOnly?: true;
  includeCompletion?: boolean;
};

export type PendingInputSourceSnapshot = {
  kind: "source";
  current: boolean;
  pending?: SessionPendingInputRow;
  committed?: PersistedUserTurnMessage;
  committedRequesterSettle?: true;
  committedMessageSeq?: number;
  completion?: AgentRunTerminalOutcome;
};

export type PendingInputSnapshot = {
  kind: "stage";
  current: boolean;
  existing?: SessionPendingInputRow;
  previous?: SessionInputCompletion;
  committed?: { messageId: string; message: PersistedUserTurnMessage };
};

type PendingInputSettlementIdentity = PendingInputIdentity & {
  authorityAgentId?: string;
  runId: string;
  requestHash: string;
  lifecycleGeneration: string;
};

export type PendingInputMutation =
  | (PendingInputSettlementIdentity & {
      kind: "stage";
      expected: PendingInputSnapshot;
      recordingLeaf?: RecordingLeaf;
      trackCompletion: boolean;
      inputId: string;
      messageJson: string;
      originSourceJson?: string;
      absorbedIdempotencyKeys?: readonly string[];
      replacesIdempotencyKey?: string;
    })
  | (PendingInputSettlementIdentity & {
      kind: "complete";
      outcome: AgentRunTerminalOutcome;
    })
  | (PendingInputSettlementIdentity & {
      kind: "finish";
      inputId: string;
      replayGeneration?: string;
      disposition: "cancelled" | "interrupted";
      endCause: SessionPendingInputEndCause;
      legacyOwedOutput?: { expectedLifecycleRevision: string | null };
    });

export type PendingInputMutationReceipt = PendingInputIdentity & {
  kind: "pending-input-settlement";
  operation: PendingInputMutation["kind"];
  runId: string;
  requestHash: string;
  lifecycleGeneration: string;
  outcome?: AgentRunTerminalOutcome;
  withdrawnInputId?: string;
  stagedInput?: SessionPendingInputRow;
  legacyOwedOutputAppended?: boolean;
};

export type PendingInputCustodyGrant = {
  kind: "pending-input-settlement-custody";
  candidate?: SessionPendingInputCustodyRow;
  receipt: PendingInputMutationReceipt;
  authority?: SessionPendingInputAuthorityFacts;
};

export type PendingInputMutationGuard = (
  stage: "transaction" | "commit",
  facts: PendingInputCustodyGrant,
  assertSourceCurrent: () => void,
) => void;

export function readPendingInputMutationReceipt(
  facts: unknown,
): PendingInputMutationReceipt | undefined {
  if (!isRecord(facts) || facts.kind !== "pending-input-settlement") {
    return undefined;
  }
  // SAFETY: The exact paired kernel and admission own this tagged native receipt.
  return facts as PendingInputMutationReceipt;
}
