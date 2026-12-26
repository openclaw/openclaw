import { isFallbackSummaryError } from "../../agents/model-fallback-attempt.js";
import { PreparedModelRuntimeOwnerNotPublishedError } from "../../agents/prepared-model-runtime.errors.js";
import {
  isAgentRunDirectAbortReason,
  isAgentRunResetAbortReason,
  isAgentRunRestartAbortReason,
  isAgentRunSupersededAbortReason,
  isSessionPlacementSettlementClosedError,
  resolveAgentRunAbortLifecycleFields,
  resolveAgentRunErrorLifecycleFields,
} from "../../agents/run-termination.js";
import { GatewayDrainingError } from "../../process/command-queue.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";

export function buildRestartLifecycleReplyText(): string {
  return "⚠️ Gateway is restarting. Please wait a few seconds and try again.";
}

function resolveSignalAbortReason(
  signal: AbortSignal | undefined,
): "user" | "restart" | "superseded" | undefined {
  const stopReason = resolveAgentRunAbortLifecycleFields(signal).stopReason;
  if (stopReason === "restart" || stopReason === "superseded") {
    return stopReason;
  }
  return stopReason && !isSessionPlacementSettlementClosedError(signal?.reason)
    ? "user"
    : undefined;
}

function isReplyOperationUserAbort(replyOperation?: ReplyOperation): boolean {
  return (
    (replyOperation?.result?.kind === "aborted" &&
      replyOperation.result.code === "aborted_by_user") ||
    resolveSignalAbortReason(replyOperation?.abortSignal) === "user"
  );
}

function hasReplyOperationAbort(
  replyOperation: ReplyOperation | undefined,
  code: "aborted_for_restart" | "aborted_for_supersession",
  matchesReason: (reason: unknown) => boolean,
): boolean {
  return (
    (replyOperation?.result?.kind === "aborted" && replyOperation.result.code === code) ||
    (replyOperation?.abortSignal?.aborted === true &&
      matchesReason(replyOperation.abortSignal.reason))
  );
}

export function resolveReplyOperationTerminationFields(
  error: unknown,
  signal: AbortSignal | undefined,
  replyOperation?: ReplyOperation,
) {
  if (isAgentRunResetAbortReason(replyOperation?.abortSignal?.reason)) {
    return resolveAgentRunAbortLifecycleFields(replyOperation?.abortSignal);
  }
  const ownerReason = resolveReplyOperationAbortReason(replyOperation);
  return {
    ...resolveAgentRunErrorLifecycleFields(error, signal),
    ...(ownerReason === "restart" || ownerReason === "superseded"
      ? { aborted: true as const, stopReason: ownerReason }
      : {}),
  };
}

export function isReplyOperationSuperseded(replyOperation?: ReplyOperation): boolean {
  return hasReplyOperationAbort(
    replyOperation,
    "aborted_for_supersession",
    isAgentRunSupersededAbortReason,
  );
}

export function resolveReplyOperationAbortReason(
  replyOperation?: ReplyOperation,
  error?: unknown,
  signal: AbortSignal | undefined = replyOperation?.abortSignal,
): "user" | "restart" | "superseded" | undefined {
  if (isAgentRunResetAbortReason(replyOperation?.abortSignal?.reason)) {
    return "user";
  }
  const errorStopReason = resolveAgentRunErrorLifecycleFields(error, undefined).stopReason;
  return hasReplyOperationAbort(replyOperation, "aborted_for_restart", isAgentRunRestartAbortReason)
    ? "restart"
    : isReplyOperationSuperseded(replyOperation) || isPreparedModelRuntimeSupersessionError(error)
      ? "superseded"
      : (resolveSignalAbortReason(signal) ??
        (errorStopReason === "restart"
          ? "restart"
          : errorStopReason === "superseded"
            ? "superseded"
            : isAgentRunDirectAbortReason(error) ||
                isAgentRunResetAbortReason(error) ||
                isReplyOperationUserAbort(replyOperation)
              ? "user"
              : undefined));
}

export function resolveRestartLifecycleError(error: unknown): GatewayDrainingError | undefined {
  const pending = [error];
  const seen = new Set<unknown>();
  for (const candidate of pending) {
    if (!candidate || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (candidate instanceof GatewayDrainingError) {
      return candidate;
    }
    if (isFallbackSummaryError(candidate)) {
      pending.push(...candidate.attempts.map((attempt) => attempt.error));
    }
    if (candidate instanceof Error && "cause" in candidate) {
      pending.push(candidate.cause);
    }
  }
  return undefined;
}

/**
 * True when a thrown reply-operation error is (or wraps) a prepared-model-runtime
 * generation supersession — the benign TOCTOU race where `main` re-prepares its
 * runtime and bumps the published owner generation after the heartbeat run passed
 * its point-in-time idle guards but before the model turn acquired that owner.
 *
 * This surfaces as a thrown `PreparedModelRuntimeOwnerNotPublishedError` fast-failing
 * every model-fallback candidate, not as an abort-signal supersession, so
 * `isReplyOperationSuperseded` (abort-signal based) does not catch it. Walking the
 * fallback-summary attempts and error causes lets callers classify it as a
 * preemption skip instead of a genuine agent-runner failure, while any other thrown
 * error stays a real, visible failure.
 */
export function isPreparedModelRuntimeSupersessionError(error: unknown): boolean {
  const pending = [error];
  const seen = new Set<unknown>();
  for (const candidate of pending) {
    if (!candidate || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (candidate instanceof PreparedModelRuntimeOwnerNotPublishedError) {
      return true;
    }
    if (isFallbackSummaryError(candidate)) {
      pending.push(...candidate.attempts.map((attempt) => attempt.error));
    }
    if (candidate instanceof Error && "cause" in candidate) {
      pending.push(candidate.cause);
    }
  }
  return false;
}
