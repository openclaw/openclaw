import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString, SessionLabelString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export const SessionsResolveParamsSchema = closedObject({
  key: Type.Optional(NonEmptyString),
  sessionId: Type.Optional(NonEmptyString),
  label: Type.Optional(SessionLabelString),
  reference: Type.Optional(
    closedObject({ key: NonEmptyString, slug: Type.Optional(NonEmptyString) }),
  ),
  shortId: Type.Optional(NonEmptyString),
  slugHint: Type.Optional(NonEmptyString),
  agentId: Type.Optional(NonEmptyString),
  spawnedBy: Type.Optional(NonEmptyString),
  includeGlobal: Type.Optional(Type.Boolean()),
  includeUnknown: Type.Optional(Type.Boolean()),
  allowMissing: Type.Optional(Type.Boolean()),
});

export type SessionsResolveParams = Static<typeof SessionsResolveParamsSchema>;

export const SessionsResolveCandidateSchema = closedObject({
  key: NonEmptyString,
  agentId: NonEmptyString,
  displayName: Type.Optional(Type.String()),
  boardFace: Type.Optional(stringLiteralUnion(["chat", "dashboard"])),
  boardPresentation: Type.Optional(stringLiteralUnion(["split", "expanded"])),
});

export const SessionsResolveResultSchema = Type.Union([
  closedObject({ ok: Type.Literal(true), ...SessionsResolveCandidateSchema.properties }),
  closedObject({
    ok: Type.Literal(false),
    candidates: Type.Optional(Type.Array(SessionsResolveCandidateSchema, { maxItems: 10 })),
  }),
]);

export type SessionsResolveCandidate = Static<typeof SessionsResolveCandidateSchema>;
export type SessionsResolveResult = Static<typeof SessionsResolveResultSchema>;
