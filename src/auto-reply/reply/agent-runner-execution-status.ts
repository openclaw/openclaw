import type { AgentTurnExecutionResult } from "./agent-runner-execution.types.js";

export function resolveAgentTurnExecutionStatus(
  outcome?: { kind: "aborted" | "rejected" } | { kind: "settled"; status: "ok" | "failed" },
) {
  if (outcome?.kind === "settled") {
    return outcome.status;
  }
  return outcome?.kind === "aborted" ? "cancelled" : "failed";
}

export function shouldCaptureCompletedLateExecResult(outcome: AgentTurnExecutionResult["outcome"]) {
  return (
    outcome.kind === "settled" &&
    outcome.status === "ok" &&
    !outcome.result.meta?.yielded &&
    !outcome.result.meta?.continuationPending &&
    !outcome.result.unfinishedPlanSaved &&
    outcome.result.meta?.terminalReply?.disposition === "visible"
  );
}
