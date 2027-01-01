import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

const recoveryAction = stringLiteralUnion(["resume", "retry", "takeover"]);
export type SubagentRecoveryAction = Static<typeof recoveryAction>;

const target = closedObject({
  taskRunId: NonEmptyString,
  runId: NonEmptyString,
  generation: Type.Integer({ minimum: 1 }),
  createdAt: Type.Integer({ minimum: 1 }),
});
const child = {
  key: NonEmptyString,
  agentId: NonEmptyString,
  parentKey: NonEmptyString,
  sessionId: NonEmptyString,
  lastRunId: Type.Optional(NonEmptyString),
};
export const SubagentRecoveryParamsSchema = Type.Union([
  closedObject({
    ...child,
    action: Type.Literal("inspect"),
    target: Type.Optional(target),
    operation: Type.Optional(recoveryAction),
  }),
  closedObject({ ...child, action: recoveryAction, target }),
]);
export type SubagentRecoveryParams = Static<typeof SubagentRecoveryParamsSchema>;

export const SubagentRecoveryResultSchema = closedObject({
  status: stringLiteralUnion([
    "available",
    "inspect-only",
    "accepted",
    "stale",
    "rejected",
    "unconfirmed",
  ]),
  operation: Type.Optional(recoveryAction),
  actions: Type.Array(recoveryAction),
  pending: Type.Optional(
    closedObject({ target, operation: stringLiteralUnion(["resume", "retry"]) }),
  ),
  target: Type.Optional(target),
  reason: Type.Optional(NonEmptyString),
});
export type SubagentRecoveryResult = Static<typeof SubagentRecoveryResultSchema>;
