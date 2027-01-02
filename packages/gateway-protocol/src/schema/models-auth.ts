import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

export const ModelsAuthStatusParamsSchema = closedObject({
  refresh: Type.Optional(Type.Boolean()),
  refreshUsage: Type.Optional(Type.Boolean()),
  agentId: Type.Optional(Type.String()),
});

export const ModelsAuthRefreshParamsSchema = closedObject({
  operation: Type.Union([Type.Literal("login"), Type.Literal("logout"), Type.Literal("update")]),
  agentId: Type.Optional(Type.String()),
  clearTransientCooldowns: Type.Optional(Type.Boolean()),
});

export const ModelsAuthSetApiKeyParamsSchema = Type.Object(
  {
    provider: Type.String({ pattern: "\\S" }),
    apiKey: Type.String({ pattern: "\\S" }),
    profileId: Type.Optional(Type.String({ pattern: "\\S" })),
    agentId: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);

export const ModelsAuthSetApiKeyResultSchema = closedObject({
  provider: NonEmptyString,
  profileId: NonEmptyString,
  warning: Type.Optional(Type.String()),
  billingRouteWarnings: Type.Optional(Type.Array(Type.String())),
});

export const ModelsAuthLogoutParamsSchema = closedObject({
  provider: NonEmptyString,
  profileIds: Type.Optional(Type.Array(NonEmptyString, { minItems: 1 })),
  credentialType: Type.Optional(Type.Literal("api_key")),
  revoke: Type.Optional(Type.Literal(true)),
  agentId: Type.Optional(Type.String()),
});

export const ModelsAuthOrderSetParamsSchema = closedObject({
  provider: NonEmptyString,
  profileIds: Type.Optional(Type.Array(NonEmptyString, { minItems: 1, uniqueItems: true })),
  agentId: Type.Optional(Type.String()),
});

export type ModelsAuthSetApiKeyParams = Static<typeof ModelsAuthSetApiKeyParamsSchema>;
export type ModelsAuthSetApiKeyResult = Static<typeof ModelsAuthSetApiKeyResultSchema>;
export type ModelsAuthStatusParams = Static<typeof ModelsAuthStatusParamsSchema>;
export type ModelsAuthLogoutParams = Static<typeof ModelsAuthLogoutParamsSchema>;
export type ModelsAuthOrderSetParams = Static<typeof ModelsAuthOrderSetParamsSchema>;
export type ModelsAuthRefreshParams = Static<typeof ModelsAuthRefreshParamsSchema>;
