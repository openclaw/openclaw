import { Type, type TSchema } from "typebox";
import { closedObject } from "./closed-object.js";

export const MAX_DATE_TIMESTAMP_MS = 8_640_000_000_000_000;
export const CronDateTimestampMsSchema = Type.Integer({
  minimum: 0,
  maximum: MAX_DATE_TIMESTAMP_MS,
});

export const CronMessageEditTargetsSchema = Type.Array(
  closedObject({
    channel: Type.String({ minLength: 1, pattern: "\\S" }),
    accountId: Type.String({ minLength: 1, pattern: "\\S" }),
    target: Type.String({ minLength: 1, pattern: "\\S" }),
    messageId: Type.String({ minLength: 1, pattern: "\\S" }),
  }),
);

export function cronAgentTurnPayloadSchema<
  TMessage extends TSchema,
  TModel extends TSchema,
  TFallbacks extends TSchema,
  TToolsAllow extends TSchema,
  TThinking extends TSchema,
  TTimeout extends TSchema,
  TTokenBudget extends TSchema,
>(params: {
  message: TMessage;
  model: TModel;
  fallbacks: TFallbacks;
  toolsAllow: TToolsAllow;
  thinking: TThinking;
  timeoutSeconds: TTimeout;
  tokenBudget: TTokenBudget;
}) {
  return closedObject({
    kind: Type.Literal("agentTurn"),
    message: params.message,
    model: Type.Optional(params.model),
    fallbacks: Type.Optional(params.fallbacks),
    thinking: Type.Optional(params.thinking),
    timeoutSeconds: Type.Optional(params.timeoutSeconds),
    tokenBudget: Type.Optional(params.tokenBudget),
    allowUnsafeExternalContent: Type.Optional(Type.Boolean()),
    lightContext: Type.Optional(Type.Boolean()),
    skipIfScratchEmpty: Type.Optional(Type.Boolean()),
    includeReasoning: Type.Optional(Type.Boolean()),
    toolsAllow: Type.Optional(params.toolsAllow),
    toolsAllowIsDefault: Type.Optional(Type.Boolean()),
  });
}

export function cronCommandPayloadSchema<
  TArgv extends TSchema,
  TToolsAllow extends TSchema,
  TTimeout extends TSchema,
>(params: { argv: TArgv; toolsAllow: TToolsAllow; timeoutSeconds: TTimeout }) {
  return closedObject({
    kind: Type.Literal("command"),
    argv: params.argv,
    cwd: Type.Optional(Type.String({ minLength: 1 })),
    env: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.String())),
    input: Type.Optional(Type.String()),
    timeoutSeconds: Type.Optional(params.timeoutSeconds),
    noOutputTimeoutSeconds: Type.Optional(Type.Number({ minimum: 0 })),
    outputMaxBytes: Type.Optional(Type.Integer({ minimum: 1 })),
    toolsAllow: Type.Optional(params.toolsAllow),
    toolsAllowIsDefault: Type.Optional(Type.Boolean()),
  });
}

export function cronScriptPayloadSchema<
  TScript extends TSchema,
  TToolsAllow extends TSchema,
  TTimeout extends TSchema,
>(params: { script: TScript; toolsAllow: TToolsAllow; timeoutSeconds: TTimeout }) {
  return closedObject({
    kind: Type.Literal("script"),
    script: params.script,
    timeoutSeconds: Type.Optional(params.timeoutSeconds),
    toolBudget: Type.Optional(Type.Integer({ minimum: 1 })),
    toolsAllow: Type.Optional(params.toolsAllow),
    toolsAllowIsDefault: Type.Optional(Type.Boolean()),
  });
}
