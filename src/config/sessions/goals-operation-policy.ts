import { createHash } from "node:crypto";
import {
  SessionGoalOperationError,
  type SessionGoalOperation,
  type SessionGoalOperationResult,
} from "./goals-operations.types.js";
import {
  SessionGoalTransitionError,
  buildCreatedSessionGoal,
  buildUpdatedSessionGoalObjective,
  buildUpdatedSessionGoalStatus,
} from "./goals-transitions.js";
import type { InternalSessionEntry as SessionEntry, SessionGoal } from "./types.js";

/** A retried goal-mode send carries the same idempotency key, so it names the same goal. */
export function deriveSessionGoalStartId(sessionId: string, idempotencyKey: string): string {
  const hex = createHash("sha256")
    .update(`openclaw.session-goal-start\0${sessionId}\0${idempotencyKey}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const STATUS_BY_ACTION = {
  pause: "paused",
  resume: "active",
  block: "blocked",
  complete: "complete",
} as const;

/**
 * One compare-and-set against the current row. An operation whose outcome the row already
 * shows succeeds without a write, so a retried request never turns into a refusal.
 */
export function applySessionGoalOperation(
  entry: SessionEntry,
  operation: SessionGoalOperation,
  now: number,
): { goal: SessionGoal | undefined; changed: boolean } {
  const current = entry.goal;
  try {
    if (operation.action === "start") {
      if (current?.id === operation.goalId) {
        return { goal: current, changed: false };
      }
      const expected = operation.expectedCompletedGoal;
      if (
        expected &&
        (!current ||
          current.id !== expected.id ||
          current.updatedAt !== expected.updatedAt ||
          current.status !== "complete")
      ) {
        throw new SessionGoalOperationError(
          "goal-rebound",
          "The completed goal changed. Review it before starting a new objective.",
        );
      }
      return {
        goal: { ...buildCreatedSessionGoal(entry, operation, now), id: operation.goalId },
        changed: true,
      };
    }
    if (operation.action === "clear" && !current) {
      return { goal: undefined, changed: false };
    }
    if (!current || current.id !== operation.goalId) {
      throw new SessionGoalOperationError(
        "goal-rebound",
        "Goal changed or was cleared; refresh before trying again.",
      );
    }
    if (operation.action === "clear") {
      return { goal: undefined, changed: true };
    }
    if (operation.action === "edit" || operation.action === "replace") {
      if (current.objective === operation.objective) {
        return { goal: current, changed: false };
      }
      if (operation.action === "replace" && current.updatedAt !== operation.expectedGoalUpdatedAt) {
        throw new SessionGoalOperationError(
          "goal-rebound",
          "Goal changed before replacement; review its current objective.",
        );
      }
      return {
        goal: buildUpdatedSessionGoalObjective(entry, operation.objective, now),
        changed: true,
      };
    }
    const status = STATUS_BY_ACTION[operation.action];
    if (
      current.status === status &&
      (operation.note === undefined || operation.note === current.lastStatusNote)
    ) {
      return { goal: current, changed: false };
    }
    return {
      goal: buildUpdatedSessionGoalStatus(entry, { status, note: operation.note }, now),
      changed: true,
    };
  } catch (error) {
    if (error instanceof SessionGoalTransitionError) {
      throw new SessionGoalOperationError("invalid", error.message);
    }
    throw error;
  }
}

export function createSessionGoalOperationResult(
  sessionId: string,
  operation: SessionGoalOperation,
  goal: SessionGoal | undefined,
): SessionGoalOperationResult {
  return {
    operationId: operation.operationId,
    action: operation.action,
    sessionId,
    goalId: goal?.id ?? operation.goalId,
    status: operation.action === "clear" ? "cleared" : "updated",
    ...(goal ? { goal } : {}),
  };
}
