import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

export const SessionsTitlePrepareParamsSchema = closedObject({
  agentId: NonEmptyString,
  message: Type.String({ maxLength: 1_000 }),
  model: Type.Optional(NonEmptyString),
  catalogId: Type.Optional(NonEmptyString),
  incognito: Type.Optional(Type.Boolean()),
});

export const SessionsTitleRegenerateParamsSchema = closedObject({
  key: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
});

export const SessionsTitleRegenerateResultSchema = closedObject({
  title: Type.String({ minLength: 1, maxLength: 60 }),
  needsRefinement: Type.Boolean(),
});

export type SessionsTitleRegenerateParams = Static<typeof SessionsTitleRegenerateParamsSchema>;
export type SessionsTitleRegenerateResult = Static<typeof SessionsTitleRegenerateResultSchema>;

export const SessionsTitlePrepareResultSchema = closedObject({
  needsRefinement: Type.Optional(Type.Boolean()),
  title: Type.Union([Type.String({ minLength: 1, maxLength: 60 }), Type.Null()]),
});

export type SessionsTitlePrepareParams = Static<typeof SessionsTitlePrepareParamsSchema>;
export type SessionsTitlePrepareResult = Static<typeof SessionsTitlePrepareResultSchema>;
