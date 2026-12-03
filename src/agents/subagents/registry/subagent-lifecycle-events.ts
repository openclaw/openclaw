import type { SubagentRunOutcome } from "../subagent-run-outcome.types.js";

export const SUBAGENT_TARGET_KIND_SUBAGENT = "subagent" as const;

export const SUBAGENT_ENDED_REASON_COMPLETE = "subagent-complete" as const;
export const SUBAGENT_ENDED_REASON_ERROR = "subagent-error" as const;
export const SUBAGENT_ENDED_REASON_KILLED = "subagent-killed" as const;

export type SubagentLifecycleEndedReason =
  | typeof SUBAGENT_ENDED_REASON_COMPLETE
  | typeof SUBAGENT_ENDED_REASON_ERROR
  | typeof SUBAGENT_ENDED_REASON_KILLED;

export const SUBAGENT_RESTART_INTERRUPTED_ERROR =
  "The Gateway stopped before this subagent finished. Its run did not survive the restart; inspect its saved work before retrying.";

/**
 * The one ended status of a subagent run, for every projection (wait, info, context,
 * completions, progress drafts, session rows, collectors, hooks). The ended reason wins
 * over the recorded outcome, so a stop reads as killed even without an outcome and a
 * Gateway restart reads as interrupted. Callers adapt it to their own contract.
 */
export function subagentWorkerOutcomeStatus(
  reason: SubagentLifecycleEndedReason | undefined,
  outcome: SubagentRunOutcome | undefined,
) {
  return reason === SUBAGENT_ENDED_REASON_KILLED
    ? SUBAGENT_ENDED_OUTCOME_KILLED
    : reason === SUBAGENT_ENDED_REASON_ERROR &&
        outcome?.status === "error" &&
        (outcome.error === SUBAGENT_RESTART_INTERRUPTED_ERROR ||
          outcome.error === "Gateway stopped")
      ? "interrupted"
      : (outcome?.status ?? "unknown");
}

export const SUBAGENT_ENDED_OUTCOME_OK = "ok" as const;
export const SUBAGENT_ENDED_OUTCOME_ERROR = "error" as const;
export const SUBAGENT_ENDED_OUTCOME_TIMEOUT = "timeout" as const;
export const SUBAGENT_ENDED_OUTCOME_KILLED = "killed" as const;

export type SubagentLifecycleEndedOutcome =
  | typeof SUBAGENT_ENDED_OUTCOME_OK
  | typeof SUBAGENT_ENDED_OUTCOME_ERROR
  | typeof SUBAGENT_ENDED_OUTCOME_TIMEOUT
  | typeof SUBAGENT_ENDED_OUTCOME_KILLED;
