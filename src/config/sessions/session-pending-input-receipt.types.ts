import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.types.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import type { SessionPendingInputEndCause } from "./session-pending-input-end-cause.types.js";

export type SessionPendingInputState = "queued" | "interrupted" | "cancelled";

export type SessionPendingInputReceipt = {
  state: "queued" | "consumed";
  inputId: string;
  message: PersistedUserTurnMessage;
  run: <T>(operation: () => T) => T;
  runAsync?: <T>(operation: () => T) => Promise<Awaited<T>>;
  assertLifetimeCurrent?: () => void;
  validateCommittedReplay?: () => Promise<string | undefined>;
  finish: (
    disposition: Exclude<SessionPendingInputState, "queued">,
    endCause: SessionPendingInputEndCause,
  ) => void;
  release: () => void;
  relinquish: () => void;
  completion?: AgentRunTerminalOutcome;
  /** @deprecated Await completeAsync. Removal is pending until published plugins have migrated. */
  complete?: (outcome: AgentRunTerminalOutcome) => AgentRunTerminalOutcome;
  completeAsync?: (outcome: AgentRunTerminalOutcome) => Promise<AgentRunTerminalOutcome>;
  stopQueuedInput?: (assertCurrent: () => void) => Promise<boolean>;
  settled?: () => Promise<void>;
};
