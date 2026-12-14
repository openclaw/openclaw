import type {
  SessionGoal,
  SessionsGoalMutationResult,
} from "../../../packages/gateway-protocol/src/schema/sessions-goal.js";
import type { SessionEntry } from "./types.js";

export type SessionGoalOperation = { operationId: string } & (
  | {
      action: "start";
      goalId: string;
      objective: string;
      tokenBudget?: number;
      expectedCompletedGoal?: Pick<SessionGoal, "id" | "updatedAt">;
    }
  | { action: "edit"; goalId: string; objective: string }
  | { action: "replace"; goalId: string; objective: string; expectedGoalUpdatedAt: number }
  | { action: "pause" | "resume" | "block" | "complete"; goalId: string; note?: string }
  | { action: "clear"; goalId: string }
);

export type SessionGoalOperationResult = Omit<SessionsGoalMutationResult, "replayed">;

export const SESSION_GOAL_OPERATION_ERROR_CODES = [
  "session-rebound",
  "goal-rebound",
  "invalid",
] as const;

export type SessionGoalOperationErrorCode = (typeof SESSION_GOAL_OPERATION_ERROR_CODES)[number];

export class SessionGoalOperationError extends Error {
  readonly code: SessionGoalOperationErrorCode;

  constructor(code: SessionGoalOperationErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "SessionGoalOperationError";
  }
}

export type SessionGoalManagementInput = {
  sessionKey: string;
  expectedSessionId: string;
  operation: SessionGoalOperation;
};

export type SessionGoalManagementCommit = {
  result: SessionGoalOperationResult;
  sessionEntry?: SessionEntry;
  previous?: SessionEntry;
};
