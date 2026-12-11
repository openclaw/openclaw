import { Type } from "typebox";
import { CHAT_WORK_CONTEXT_DETAIL_LIMITS, CHAT_WORK_CONTEXT_LIMITS } from "../chat-work-context.js";
import { closedObject } from "./closed-object.js";

export const ChatWorkContextSchema = closedObject({
  page: Type.String({ minLength: 1, maxLength: CHAT_WORK_CONTEXT_LIMITS.page }),
  title: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.title })),
  sessionKey: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.sessionKey })),
  sessionId: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.sessionId })),
  agentId: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.agentId })),
  workspace: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.workspace })),
  file: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.file })),
  selection: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.selection })),
  detail: Type.Optional(
    Type.Record(
      Type.String({ pattern: "^[\\s\\S]*$" }),
      Type.String({ maxLength: CHAT_WORK_CONTEXT_DETAIL_LIMITS.value }),
      {
        maxProperties: CHAT_WORK_CONTEXT_DETAIL_LIMITS.fields,
        propertyNames: Type.String({
          minLength: 1,
          maxLength: CHAT_WORK_CONTEXT_DETAIL_LIMITS.key,
        }),
      },
    ),
  ),
});
