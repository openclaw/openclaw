import type { Selectable } from "kysely";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.types.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import type {
  SessionPendingInputs,
  SessionInputCompletions,
} from "../../state/openclaw-agent-db.generated.js";
import type { SessionPendingInputEndCause } from "./session-pending-input-end-cause.types.js";
import type { SessionPendingInputState } from "./session-pending-input-receipt.types.js";
import type { SessionMentionInvitation } from "./session-sharing-authority.types.js";
import type { InternalSessionEntry } from "./types.js";

export type SessionPendingInput = {
  id: string;
  runId: string;
  message: PersistedUserTurnMessage;
  acceptedAt: number;
  state: SessionPendingInputState;
  endCause?: SessionPendingInputEndCause;
};
export type SessionPendingInputPage = {
  items: SessionPendingInput[];
  total: number;
  nextBefore?: number;
};
export type SessionPendingInputRow = Selectable<SessionPendingInputs>;
export type SessionPendingInputCustodyRow = Omit<
  SessionPendingInputRow,
  "message_json" | "origin_source_json"
>;
export type SessionPendingInputWorkerFacts = {
  agentId?: string;
  databaseAgentId?: string;
  inputId: string;
  transcriptInputId: string;
  sessionId: string;
  sessionKey: string;
  databasePath: string;
  idempotencyKey: string;
  lifecycleGeneration: string;
  messageJson: string;
  deferredChatRecovery?: InternalSessionEntry["resumeAfterRestart"];
  redeliveredMedia?: readonly ({ path: string; url?: string; workspaceDir?: string } | undefined)[];
  mentionInvitation?: SessionMentionInvitation;
  preparedAuthority?: true;
  sources?: readonly SessionPendingInputWorkerFacts[];
};

export type SessionPendingInputWorkerReceipt = {
  transcriptInputId: string;
  consumedInputIds: string[];
};

export type SessionPendingInputAppend = {
  inputId: string;
  message: PersistedUserTurnMessage;
  alreadyPromoted: boolean;
  requesterRecovery?: {
    runId: string;
    originSourceJson: string;
    independentSessionOnly: boolean;
    directAgentRequest?: boolean;
    deferredChatRecovery?: InternalSessionEntry["resumeAfterRestart"];
    sourcePolicy: unknown;
  };
  mentionInvitations?: readonly SessionMentionInvitation[];
  sourceInputIds?: readonly string[];
  stageRelocation?: (destinationInputId: string) => void;
};

export type SessionInputCompletion = Selectable<SessionInputCompletions> & {
  outcome: AgentRunTerminalOutcome;
};
