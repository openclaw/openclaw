import { Type, type Static } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { SessionsListParamsSchema } from "./sessions-list.js";
import { SessionRowSchema } from "./sessions-row.js";
import { stringLiteralUnion } from "./string-literal-union.js";

/** Searches explicit agent keys, or the complete visible roster selected by scope. */
export const SessionsSearchParamsSchema = Object.assign(
  closedObject({
    agentId: Type.Optional(NonEmptyString),
    sessionKeys: Type.Optional(Type.Array(NonEmptyString, { minItems: 1, maxItems: 200 })),
    /** Agent recall filters transcript candidates, without listing the session inventory. */
    recall: Type.Optional(
      closedObject({
        requesterAgentId: NonEmptyString,
        requesterSessionKey: NonEmptyString,
        sandboxed: Type.Optional(Type.Boolean()),
        /** Pinned tool policy can restrict, never widen, current Gateway visibility. */
        visibility: Type.Optional(stringLiteralUnion(["self", "tree", "agent", "all"])),
        mainSessionKey: Type.Optional(NonEmptyString),
        restrictToSpawned: Type.Optional(Type.Boolean()),
        agentToAgent: Type.Optional(
          closedObject({
            enabled: Type.Boolean(),
            allow: Type.Optional(Type.Array(Type.String())),
          }),
        ),
      }),
    ),
    /** Search the complete visible roster selected by these membership filters. */
    scope: Type.Optional(
      closedObject(
        Type.Pick(SessionsListParamsSchema, [
          "activeMinutes",
          "activeOnly",
          "requireLastInteraction",
          "sortBy",
          "includeGlobal",
          "includeUnknown",
          "excludeSubagents",
          "excludeCron",
          "excludeSystem",
          "excludeDock",
          "configuredAgentsOnly",
          "label",
          "projectId",
          "workspaceDir",
          "group",
          "pinned",
          "boardFace",
          "hasBoard",
          "creatorId",
          "ownerId",
          "involvingMe",
          "profileRelation",
          "involvingProfileId",
          "spawnedBy",
          "agentId",
          "search",
          "archived",
        ]).properties,
      ),
    ),
    query: Type.String({ minLength: 1, maxLength: 4096 }),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
  }),
  {
    allOf: [
      {
        not: {
          required: ["scope"],
          anyOf: [
            { required: ["agentId"] },
            { required: ["sessionKeys"] },
            { required: ["recall"] },
          ],
        },
      },
      {
        not: {
          required: ["recall"],
          anyOf: [{ required: ["agentId"] }, { required: ["sessionKeys"] }],
        },
      },
    ],
  },
);

/** One full-text session transcript match with follow-up provenance. */
export const SessionsSearchHitSchema = closedObject({
  sessionKey: NonEmptyString,
  sessionId: NonEmptyString,
  messageId: NonEmptyString,
  role: stringLiteralUnion(["user", "assistant"]),
  timestamp: Type.Integer({ minimum: 0 }),
  snippet: Type.String(),
  /** Zero-based lines of indexed text covered by native matches in the displayed excerpt. */
  matchLines: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), { maxItems: 48 })),
  score: Type.Number(),
});

/** Full-text search response; indexing marks a still-running first-use reconcile. */
export const SessionsSearchResultSchema = closedObject({
  results: Type.Array(SessionsSearchHitSchema),
  /** Scope searches include only the visible rows referenced by returned matches. */
  sessions: Type.Optional(Type.Array(SessionRowSchema, { maxItems: 25 })),
  indexing: Type.Optional(Type.Boolean()),
  archivedTranscriptsExcluded: Type.Optional(Type.Integer({ minimum: 0 })),
  truncated: Type.Optional(Type.Boolean()),
});

export type SessionsSearchParams = Static<typeof SessionsSearchParamsSchema>;
export type SessionsSearchHit = Static<typeof SessionsSearchHitSchema>;
export type SessionsSearchResult = Static<typeof SessionsSearchResultSchema>;
