import type { Static } from "typebox";
import { Type } from "typebox";
import { CHAT_INPUT_RUN_ID_MAX_CHARS } from "./chat-history-constants.js";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

const runId = Type.String({ minLength: 1, maxLength: CHAT_INPUT_RUN_ID_MAX_CHARS });

export const ChatBackgroundParamsSchema = closedObject({
  sessionKey: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  sessionId: NonEmptyString,
  runId,
});
export const ChatBackgroundListResultSchema = closedObject({
  runs: Type.Array(
    closedObject({ runId, label: Type.String(), canStop: Type.Optional(Type.Boolean()) }),
  ),
});
export const ChatBackgroundResultSchema = closedObject({
  ...ChatBackgroundListResultSchema.properties,
  moved: Type.Boolean(),
});

export type ChatBackgroundParams = Static<typeof ChatBackgroundParamsSchema>;
export type ChatBackgroundListResult = Static<typeof ChatBackgroundListResultSchema>;
export type ChatBackgroundResult = Static<typeof ChatBackgroundResultSchema>;
