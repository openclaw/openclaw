import {
  applySessionGoalOperation,
  createSessionGoalOperationResult,
} from "./goals-operation-policy.js";
import {
  SessionGoalOperationError,
  type SessionGoalManagementCommit,
  type SessionGoalManagementInput,
} from "./goals-operations.types.js";
import type { SessionActorMemoryWindow } from "./session-actor-memory-state.js";
import { mergeSessionEntry } from "./types.js";

export function createSessionActorMemoryGoals(options: { state: SessionActorMemoryWindow }) {
  const { state } = options;
  return {
    mutate(input: SessionGoalManagementInput): SessionGoalManagementCommit {
      if (input.sessionKey !== state.hot.target.sessionKey) {
        throw new SessionGoalOperationError(
          "session-rebound",
          "Goal operation does not target this session actor.",
        );
      }
      const previous = state.hot.entry;
      if (!previous || previous.sessionId !== input.expectedSessionId) {
        throw new SessionGoalOperationError(
          "session-rebound",
          "Session changed; refresh before changing its Goal.",
        );
      }
      const { goal, changed } = applySessionGoalOperation(previous, input.operation, Date.now());
      // Returned values must not alias actor state.
      const result = structuredClone(
        createSessionGoalOperationResult(input.expectedSessionId, input.operation, goal),
      );
      if (!changed) {
        return { result };
      }
      const sessionEntry = mergeSessionEntry(previous, { goal });
      state.hot.entry = sessionEntry;
      return {
        result,
        sessionEntry: structuredClone(sessionEntry),
        previous: structuredClone(previous),
      };
    },
  };
}
