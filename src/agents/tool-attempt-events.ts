import { createHash, randomUUID } from "node:crypto";
import type { WorkerToolAttempt } from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import type { DiagnosticToolTerminalReason } from "../infra/diagnostic-events.js";
import type { ExecAutoReviewDecision, ExecAutoReviewInput } from "../infra/exec-auto-review.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { resolveAgentRunAbortLifecycleFields } from "./run-termination.js";
import {
  readToolErrorField,
  readToolResultDetails,
  readToolResultStatus,
} from "./tool-result-error.js";

const MAX_EXEC_AUTO_REVIEW_ID_LENGTH = 256;

type ToolAttemptOutcome = Extract<WorkerToolAttempt, { phase: "attempt_completed" }>["outcome"];
type ToolResultTerminalDiagnostic =
  | { type: "tool.execution.completed" }
  | { type: "tool.execution.blocked" }
  | { type: "tool.execution.error"; terminalReason: DiagnosticToolTerminalReason };

type ToolEventScope = {
  runId?: string | null;
  sessionId?: string | null;
  sessionKey?: string;
};

export function formatExecAutoReviewId(toolCallId: string): string {
  const direct = `guardian:${toolCallId}`;
  if (direct.length <= MAX_EXEC_AUTO_REVIEW_ID_LENGTH) {
    return direct;
  }
  return `guardian:sha256:${createHash("sha256").update(toolCallId).digest("hex")}`;
}

export function wantsToolAttemptEvents(): boolean {
  return (
    getActivePluginRegistry()?.agentEventSubscriptions.some(({ subscription }) =>
      subscription.streams?.includes("exec_audit"),
    ) ?? false
  );
}

export function publishExecReview(
  scope: ToolEventScope,
  toolCallId: string | undefined,
  reviewTrigger: ExecAutoReviewInput["reason"],
  decision: ExecAutoReviewDecision["decision"],
): void {
  if (!scope.runId || !scope.sessionId || !toolCallId || !wantsToolAttemptEvents()) {
    return;
  }
  emitAgentEvent({
    runId: scope.runId,
    sessionId: scope.sessionId,
    sessionKey: scope.sessionKey,
    stream: "exec_audit",
    data: {
      phase: "review",
      name: "exec",
      toolCallId,
      reviewId: formatExecAutoReviewId(toolCallId),
      reviewTrigger,
      decision,
    },
  });
}

function classifyResultOutcome(
  name: string,
  diagnostic: ToolResultTerminalDiagnostic,
  result: unknown,
  signal?: AbortSignal,
): ToolAttemptOutcome {
  const details = readToolResultDetails(result);
  const abortFields = resolveAgentRunAbortLifecycleFields(signal);
  if (
    details?.errorCode === "tool_outcome_unknown" ||
    (diagnostic.type === "tool.execution.error" && diagnostic.terminalReason === "timed_out") ||
    (abortFields.aborted && abortFields.stopReason === "timeout")
  ) {
    return "unknown";
  }
  if (
    abortFields.aborted ||
    (diagnostic.type === "tool.execution.error" && diagnostic.terminalReason === "cancelled")
  ) {
    return "cancelled";
  }
  if (diagnostic.type === "tool.execution.blocked") {
    return "blocked";
  }
  if (name === "exec") {
    // Pending approvals, backgrounded commands, and indeterminate node outcomes are not complete.
    const status = readToolResultStatus(result);
    if (
      status === "approval-pending" ||
      status === "running" ||
      details?.reason === "outcome-unknown"
    ) {
      return "unknown";
    }
    if (details?.failureKind === "auto-review-denied") {
      return "blocked";
    }
  }
  return diagnostic.type === "tool.execution.completed" ? "succeeded" : "failed";
}

function hasUnknownOutcomeErrorCode(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  if (readToolErrorField(err, "errorCode") === "tool_outcome_unknown") {
    return true;
  }
  const cause = readToolErrorField(err, "cause");
  return (
    typeof cause === "object" &&
    cause !== null &&
    readToolErrorField(cause, "errorCode") === "tool_outcome_unknown"
  );
}

export function prepareToolAttempt(
  scope: ToolEventScope & { reportToolAttempt?: (event: WorkerToolAttempt) => void },
  name: string,
  toolCallId: string | undefined,
) {
  const { runId, sessionId, sessionKey, reportToolAttempt } = scope;
  if (!runId || !sessionId || !toolCallId || (!reportToolAttempt && !wantsToolAttemptEvents())) {
    return undefined;
  }
  const identity = { name, toolCallId, attemptId: randomUUID() };
  const report =
    reportToolAttempt ??
    ((data: WorkerToolAttempt) => {
      emitAgentEvent({ runId, sessionId, sessionKey, stream: "exec_audit", data });
    });
  let started = false;
  const emitCompleted = (outcome: ToolAttemptOutcome) => {
    started = false;
    report({ ...identity, phase: "attempt_completed", outcome });
  };
  return {
    attemptId: identity.attemptId,
    start() {
      started = true;
      report({ ...identity, phase: "attempt_started" });
    },
    finishResult(diagnostic: ToolResultTerminalDiagnostic, result: unknown, signal?: AbortSignal) {
      if (started) {
        emitCompleted(classifyResultOutcome(name, diagnostic, result, signal));
      }
    },
    finishError(terminalReason: DiagnosticToolTerminalReason, err: unknown) {
      if (started) {
        emitCompleted(
          terminalReason === "timed_out" || hasUnknownOutcomeErrorCode(err)
            ? "unknown"
            : terminalReason === "cancelled"
              ? "cancelled"
              : "failed",
        );
      }
    },
  };
}
