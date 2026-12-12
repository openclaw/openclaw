// Parses a Gateway dedupe replay into the agent-job terminal snapshot `agent.wait` reads.
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { buildAgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { normalizeAgentRunTerminalReplySnapshot } from "../../agents/agent-run-terminal-reply.js";
import { formatErrorMessageForDisplay } from "../../infra/error-diagnostics.js";
import { isNonTerminalAgentRunStatus } from "../../shared/agent-run-status.js";
import type { DedupeEntry } from "../server-shared.js";
import type { AgentJobTerminalSnapshot } from "./types.js";

export type DedupeObservation =
  | { state: "active" }
  | { state: "terminal"; snapshot: Omit<AgentJobTerminalSnapshot, "pendingError"> }
  | { state: "untracked" };

export function parseDedupeObservation(
  entry: DedupeEntry,
  execution?: Pick<AgentJobTerminalSnapshot, "status" | "startedAt" | "endedAt" | "stopReason">,
): DedupeObservation {
  const payload = asOptionalRecord(entry.payload);
  const status = typeof payload?.status === "string" ? payload.status : undefined;
  if (isNonTerminalAgentRunStatus(status)) {
    return { state: "active" };
  }

  const terminalStatus =
    status === "completed"
      ? "ok"
      : status === "ok" || status === "timeout" || status === "error"
        ? status
        : entry.ok
          ? undefined
          : "error";
  if (!terminalStatus) {
    return { state: "untracked" };
  }

  const result = asOptionalRecord(payload?.result);
  const resultMeta = asOptionalRecord(result?.meta);
  const terminalReply = normalizeAgentRunTerminalReplySnapshot(
    payload?.terminalReply ?? resultMeta?.terminalReply,
  );
  const startedAt = asFiniteNumber(payload?.startedAt) ?? execution?.startedAt;
  // Successful publication confirms the execution; a publication failure has its own outcome.
  const completed = terminalStatus === "ok" && execution?.status === "ok" ? execution : undefined;
  const endedAt = asFiniteNumber(payload?.endedAt) ?? completed?.endedAt ?? entry.ts;
  const stopReason =
    readNonBlankString(payload?.stopReason) ??
    readNonBlankString(resultMeta?.stopReason) ??
    completed?.stopReason;
  const livenessState =
    readNonBlankString(payload?.livenessState) ?? readNonBlankString(resultMeta?.livenessState);
  const steerTargetRunId = readNonBlankString(payload?.steerTargetRunId);
  const errorMessage =
    typeof payload?.error === "string"
      ? payload.error
      : typeof payload?.summary === "string"
        ? payload.summary
        : entry.error?.message;
  const terminalOutcome = buildAgentRunTerminalOutcome({
    status: terminalStatus,
    startedAt,
    endedAt,
    // RPC errors stay native for retry policy; agent.wait is an operator-facing projection.
    error:
      errorMessage === undefined
        ? undefined
        : formatErrorMessageForDisplay(entry.error, errorMessage),
    stopReason,
    livenessState,
    timeoutPhase: payload?.timeoutPhase ?? resultMeta?.timeoutPhase,
    providerStarted: payload?.providerStarted ?? resultMeta?.providerStarted,
  });
  return {
    state: "terminal",
    snapshot: {
      status: terminalOutcome.status,
      startedAt,
      endedAt,
      error: terminalOutcome.status === "ok" ? undefined : terminalOutcome.error,
      stopReason,
      livenessState,
      ...(payload?.yielded === true || resultMeta?.yielded === true ? { yielded: true } : {}),
      ...(terminalOutcome.timeoutPhase ? { timeoutPhase: terminalOutcome.timeoutPhase } : {}),
      ...(terminalOutcome.providerStarted !== undefined
        ? { providerStarted: terminalOutcome.providerStarted }
        : {}),
      ...(terminalReply ? { terminalReply } : {}),
      ...(terminalOutcome.status === "ok" && steerTargetRunId ? { steerTargetRunId } : {}),
      // Only the run's own `ok` replay carries its reply; a sticky timeout keeps none.
      ...(terminalOutcome.status === "ok" && Array.isArray(result?.payloads)
        ? { payloads: result.payloads }
        : {}),
    },
  };
}
