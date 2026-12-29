import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { stringLiteralUnion } from "./string-literal-union.js";

const TaskIdSchema = Type.String({ minLength: 1, maxLength: 128 });
const TaskTitleSchema = Type.String({ minLength: 1, maxLength: 60, pattern: "\\S" });
const TaskPromptSchema = Type.String({ minLength: 1, maxLength: 32_768, pattern: "\\S" });
const TaskTldrSchema = Type.String({ minLength: 1, maxLength: 1_024, pattern: "\\S" });
const TaskCwdSchema = Type.String({ minLength: 1, maxLength: 4_096 });
const TaskSessionKeySchema = Type.String({ minLength: 1, maxLength: 512 });
const TaskAgentIdSchema = Type.String({ minLength: 1, maxLength: 128 });
const TaskSuggestionAcceptanceModeSchema = Type.Enum(
  {
    WORKTREE: "worktree",
    LOCAL: "local",
    CLOUD: "cloud",
    SESSION: "session",
  } as const,
  { type: "string" },
);

export const TaskSuggestionSchema = closedObject({
  id: TaskIdSchema,
  title: TaskTitleSchema,
  prompt: TaskPromptSchema,
  tldr: TaskTldrSchema,
  cwd: TaskCwdSchema,
  sessionKey: TaskSessionKeySchema,
  agentId: Type.Optional(TaskAgentIdSchema),
  createdAt: Type.Integer({ minimum: 0 }),
});

export const TaskSuggestionsListParamsSchema = closedObject({
  sessionKey: Type.Optional(TaskSessionKeySchema),
  agentId: Type.Optional(TaskAgentIdSchema),
});

export const TaskSuggestionsListResultSchema = closedObject({
  suggestions: Type.Array(TaskSuggestionSchema),
});

export const TaskSuggestionsCreateParamsSchema = closedObject({
  title: TaskTitleSchema,
  prompt: TaskPromptSchema,
  tldr: TaskTldrSchema,
  cwd: TaskCwdSchema,
  sessionKey: TaskSessionKeySchema,
  agentId: Type.Optional(TaskAgentIdSchema),
});

export const TaskSuggestionsCreateResultSchema = closedObject({
  taskId: TaskIdSchema,
  suggestion: TaskSuggestionSchema,
});

export const TaskSuggestionResolutionSchema = stringLiteralUnion([
  "dismissed",
  "accepted",
  "expired",
]);

export const TaskSuggestionsAcceptParamsSchema = closedObject({
  taskId: TaskIdSchema,
  mode: Type.Optional(TaskSuggestionAcceptanceModeSchema),
  cloudProfileId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  cwd: Type.Optional(TaskCwdSchema),
});

export const TaskSuggestionsAcceptResultSchema = closedObject({
  taskId: TaskIdSchema,
  key: TaskSessionKeySchema,
});

export const TaskSuggestionsDismissParamsSchema = closedObject({
  taskId: TaskIdSchema,
  reason: Type.Optional(Type.String({ maxLength: 1_024 })),
});

export const TaskSuggestionsDismissResultSchema = closedObject({
  taskId: TaskIdSchema,
  dismissed: Type.Boolean(),
});

export const TaskSuggestionEventSchema = Type.Union([
  closedObject({ action: Type.Literal("created"), suggestion: TaskSuggestionSchema }),
  closedObject({
    action: Type.Literal("resolved"),
    taskId: TaskIdSchema,
    resolution: TaskSuggestionResolutionSchema,
  }),
]);

export type TaskSuggestion = Static<typeof TaskSuggestionSchema>;
export type TaskSuggestionEvent = Static<typeof TaskSuggestionEventSchema>;
export type TaskSuggestionResolution = Static<typeof TaskSuggestionResolutionSchema>;
export type TaskSuggestionsAcceptParams = Static<typeof TaskSuggestionsAcceptParamsSchema>;
export type TaskSuggestionsAcceptResult = Static<typeof TaskSuggestionsAcceptResultSchema>;
export type TaskSuggestionsCreateParams = Static<typeof TaskSuggestionsCreateParamsSchema>;
export type TaskSuggestionsCreateResult = Static<typeof TaskSuggestionsCreateResultSchema>;
export type TaskSuggestionsDismissParams = Static<typeof TaskSuggestionsDismissParamsSchema>;
export type TaskSuggestionsDismissResult = Static<typeof TaskSuggestionsDismissResultSchema>;
export type TaskSuggestionsListParams = Static<typeof TaskSuggestionsListParamsSchema>;
export type TaskSuggestionsListResult = Static<typeof TaskSuggestionsListResultSchema>;
