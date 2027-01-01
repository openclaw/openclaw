import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { AutomationPauseSchema } from "./sessions-patch.js";

export const SessionsDeleteParamsSchema = closedObject({
  key: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  deleteTranscript: Type.Optional(Type.Boolean()),
  purge: Type.Optional(Type.Boolean()),
  expectedSessionId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  expectedLifecycleRevision: Type.Optional(NonEmptyString),
  expectedSessionUpdatedAt: Type.Optional(Type.Number({ minimum: 0 })),
  emitLifecycleHooks: Type.Optional(Type.Boolean()),
  archivedOnly: Type.Optional(Type.Boolean()),
});

export const WORKTREE_PRESERVATION_REASONS = [
  "owner-mismatch",
  "busy",
  "foreign-lock",
  "snapshot-failed",
  "cleanup-failed",
] as const;

export const WorktreePreservationReasonSchema = Type.Enum(WORKTREE_PRESERVATION_REASONS, {
  type: "string",
});

export const PreservedSessionWorktreeSchema = closedObject({
  id: NonEmptyString,
  branch: NonEmptyString,
  path: NonEmptyString,
  reason: WorktreePreservationReasonSchema,
});

export const SessionsDeleteResultSchema = closedObject({
  ok: Type.Literal(true),
  key: NonEmptyString,
  deleted: Type.Boolean(),
  automationPause: Type.Optional(AutomationPauseSchema),
  archived: Type.Array(NonEmptyString),
  purgeStatus: Type.Optional(Type.Enum(["purged", "already-absent"], { type: "string" })),
  worktreePreserved: Type.Optional(PreservedSessionWorktreeSchema),
});

export type SessionsDeleteParams = Static<typeof SessionsDeleteParamsSchema>;
export type WorktreePreservationReason = Static<typeof WorktreePreservationReasonSchema>;
export type PreservedSessionWorktree = Static<typeof PreservedSessionWorktreeSchema>;
export type SessionsDeleteResult = Static<typeof SessionsDeleteResultSchema>;
