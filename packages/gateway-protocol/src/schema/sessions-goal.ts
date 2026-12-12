import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

/**
 * Adversarial completion-verification state for one session goal.
 *
 * `checkedRevision` binds the outcome to the exact goal revision it judged; a
 * recorded outcome is never reused for another revision. `unverified` covers
 * errors, timeouts, and malformed verifier output and never authorizes
 * completion.
 */
export const SessionGoalVerificationSchema = closedObject({
  outcome: Type.Union([
    Type.Literal("pass"),
    Type.Literal("fail"),
    Type.Literal("unknown"),
    Type.Literal("unverified"),
  ]),
  checkedAt: Type.Number(),
  checkedRevision: NonEmptyString,
  missingPoints: Type.Array(Type.String()),
  evidence: Type.Optional(Type.Array(Type.String())),
  risks: Type.Optional(Type.Array(Type.String())),
  /** Reason an outcome is `unverified`; never a passing authorization. */
  error: Type.Optional(Type.String()),
  /** Verifier runs counted against the current attempt budget, including errors. */
  attempts: Type.Number(),
});

/**
 * Explicit, durable wait recorded on an active goal (opt-in `goal_wait`).
 *
 * The goal stays `active` while `untilMs` is in the future: the continuation
 * gate suppresses automatic turns until then and enqueues exactly one wake
 * after, clearing the wait in the same write. The counters are the wait budget
 * of the current automation window; an explicit resume starts a fresh window.
 */
export const SessionGoalWaitSchema = closedObject({
  /** Absolute deadline, epoch milliseconds. */
  untilMs: Type.Number(),
  /** Why the agent is waiting; bounded single line, never the objective. */
  reason: Type.String({ minLength: 1, maxLength: 200 }),
  /** Free-text awaited condition, echoed in the wake prompt. */
  expect: Type.Optional(Type.String({ maxLength: 200 })),
  /** How the deadline was supplied: an absolute instant or a bounded duration. */
  kind: Type.Union([Type.Literal("until"), Type.Literal("duration")]),
  /** When the wait was set. */
  setAtMs: Type.Number(),
  /** Waits counted against this goal's automation window. */
  waitCount: Type.Number(),
  /** Total waited milliseconds within this automation window. */
  totalWaitMs: Type.Number(),
});

/** One-time "needs attention" marker recorded when automation stops on its own. */
export const SessionGoalAttentionSchema = closedObject({
  reason: Type.Union([
    Type.Literal("continuation-budget"),
    Type.Literal("verification-attempts"),
    Type.Literal("wait-budget"),
  ]),
  at: Type.Number(),
  detail: Type.Optional(Type.String()),
});

export const SessionGoalSchema = closedObject({
  schemaVersion: Type.Literal(1),
  id: NonEmptyString,
  objective: Type.String(),
  status: stringLiteralUnion([
    "active",
    "paused",
    "blocked",
    "usage_limited",
    "budget_limited",
    "complete",
  ]),
  createdAt: Type.Number(),
  updatedAt: Type.Number(),
  tokenStart: Type.Number(),
  tokenStartFresh: Type.Optional(Type.Boolean()),
  tokensUsed: Type.Number(),
  tokenBudget: Type.Optional(Type.Number()),
  continuationTurns: Type.Number(),
  /**
   * Waits counted against this goal's automation window; reset by an explicit
   * resume. Optional: goals persisted before the opt-in wait existed carry
   * neither counter, and the receipts embedding them must stay readable.
   */
  waitCount: Type.Optional(Type.Number()),
  /** Total waited milliseconds of this automation window; reset by a resume. */
  totalWaitMs: Type.Optional(Type.Number()),
  /** Per-goal opt-in for adversarial completion verification; set at creation only. */
  verifyCompletion: Type.Optional(Type.Boolean()),
  /** Latest verifier outcome, or absent when verification never ran. */
  verification: Type.Optional(SessionGoalVerificationSchema),
  /** Present once automatic continuation stopped and a human should decide. */
  attention: Type.Optional(SessionGoalAttentionSchema),
  /** Active explicit wait, when the model is deliberately waiting on a condition. */
  wait: Type.Optional(SessionGoalWaitSchema),
  /** Reason of the immediately preceding wait; rejects a chained wait without new evidence. */
  lastWaitReason: Type.Optional(Type.String({ maxLength: 200 })),
  lastStatusNote: Type.Optional(Type.String()),
  pausedAt: Type.Optional(Type.Number()),
  blockedAt: Type.Optional(Type.Number()),
  completedAt: Type.Optional(Type.Number()),
  usageLimitedAt: Type.Optional(Type.Number()),
  budgetLimitedAt: Type.Optional(Type.Number()),
});

export type SessionGoal = Static<typeof SessionGoalSchema>;
export type SessionGoalWait = Static<typeof SessionGoalWaitSchema>;
export type SessionGoalVerification = Static<typeof SessionGoalVerificationSchema>;
export type SessionGoalAttention = Static<typeof SessionGoalAttentionSchema>;
export type SessionGoalStatus = SessionGoal["status"];
export type SessionGoalVerificationOutcome = SessionGoalVerification["outcome"];

const GoalOperationIdentity = {
  sessionKey: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  sessionId: Type.Optional(NonEmptyString),
  goalId: NonEmptyString,
  operationId: Type.String({ minLength: 1, maxLength: 128 }),
  issuedAtMs: Type.Integer({ minimum: 0 }),
};

export const SessionsGoalUpdateParamsSchema = Type.Union([
  closedObject({
    ...GoalOperationIdentity,
    sessionId: NonEmptyString,
    action: Type.Literal("replace"),
    objective: Type.String({ minLength: 1, maxLength: 16_000 }),
    expectedGoalUpdatedAt: Type.Number(),
    expectedRunId: NonEmptyString,
  }),
  closedObject({
    ...GoalOperationIdentity,
    action: Type.Literal("edit"),
    objective: Type.String({ minLength: 1, maxLength: 16_000 }),
  }),
  closedObject({
    ...GoalOperationIdentity,
    action: stringLiteralUnion(["pause", "resume", "complete", "block"]),
    note: Type.Optional(Type.String({ maxLength: 2_000 })),
  }),
]);
export const SessionsGoalClearParamsSchema = closedObject(GoalOperationIdentity);
export const SessionsGoalMutationResultSchema = closedObject({
  operationId: NonEmptyString,
  action: stringLiteralUnion([
    "start",
    "edit",
    "replace",
    "pause",
    "resume",
    "complete",
    "block",
    "clear",
  ]),
  sessionId: NonEmptyString,
  goalId: NonEmptyString,
  goal: Type.Optional(SessionGoalSchema),
  runId: Type.Optional(NonEmptyString),
  replayed: Type.Optional(Type.Literal(true)),
  status: stringLiteralUnion(["started", "updated", "cleared"]),
});

export type SessionsGoalUpdateParams = Static<typeof SessionsGoalUpdateParamsSchema>;
export type SessionsGoalClearParams = Static<typeof SessionsGoalClearParamsSchema>;
export type SessionsGoalMutationResult = Static<typeof SessionsGoalMutationResultSchema>;
