import { Type, type Static } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString, SessionLabelString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export const SESSION_LIST_SOURCES = [
  "sidebar",
  "dashboard",
  "activity",
  "sessions-page",
  "chat-pane",
  "agent-roster",
  "command-palette",
  "skill-workshop",
  "workboard-lifecycle",
  "sessions-search",
] as const;

export const SessionsListParamsSchema = closedObject({
  source: Type.Optional(Type.Enum(SESSION_LIST_SOURCES)),
  ifRowsRevision: Type.Optional(Type.String({ maxLength: 64 })),
  rowMode: Type.Optional(stringLiteralUnion(["compact", "dashboard", "sidebar"])),
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  activeMinutes: Type.Optional(Type.Integer({ minimum: 1 })),
  activityPulseBoundaries: Type.Optional(
    Type.Array(Type.Number({ minimum: 0 }), { minItems: 2, maxItems: 64 }),
  ),
  activeOnly: Type.Optional(Type.Boolean()),
  snoozedOnly: Type.Optional(Type.Boolean()),
  requireLastInteraction: Type.Optional(Type.Boolean()),
  sortBy: Type.Optional(stringLiteralUnion(["updatedAt", "lastInteractionAt", "activity"])),
  includeGlobal: Type.Optional(Type.Boolean()),
  includeUnknown: Type.Optional(Type.Boolean()),
  excludeSubagents: Type.Optional(Type.Boolean()),
  excludeSubagentKeys: Type.Optional(Type.Boolean()),
  excludeCron: Type.Optional(Type.Boolean()),
  excludeCronKeys: Type.Optional(Type.Boolean()),
  excludeSystem: Type.Optional(Type.Boolean()),
  excludeDock: Type.Optional(Type.Boolean()),
  excludeSideChats: Type.Optional(Type.Boolean()),
  configuredAgentsOnly: Type.Optional(Type.Boolean()),
  includeDerivedTitles: Type.Optional(Type.Boolean()),
  includeLastMessage: Type.Optional(Type.Boolean()),
  includeActivitySummary: Type.Optional(Type.Boolean()),
  label: Type.Optional(SessionLabelString),
  projectId: Type.Optional(NonEmptyString),
  workspaceDir: Type.Optional(NonEmptyString),
  group: Type.Optional(Type.String()),
  environmentId: Type.Optional(NonEmptyString),
  pinned: Type.Optional(Type.Boolean()),
  boardFace: Type.Optional(stringLiteralUnion(["chat", "dashboard"])),
  hasBoard: Type.Optional(Type.Boolean()),
  creatorId: Type.Optional(NonEmptyString),
  ownerId: Type.Optional(NonEmptyString),
  ownerFirst: Type.Optional(Type.Boolean()),
  involvingMe: Type.Optional(Type.Boolean()),
  profileRelation: Type.Optional(
    closedObject({
      profileId: NonEmptyString,
      relationship: stringLiteralUnion(["owned", "created", "involving"]),
    }),
  ),
  involvingProfileId: Type.Optional(NonEmptyString),
  includePeople: Type.Optional(Type.Boolean()),
  includeOwnerSessionCounts: Type.Optional(Type.Boolean()),
  unreadAgentsOnly: Type.Optional(Type.Boolean()),
  includeAgentActivity: Type.Optional(Type.Boolean()),
  spawnedBy: Type.Optional(NonEmptyString),
  sidebarChildren: Type.Optional(Type.Boolean()),
  subagentView: Type.Optional(stringLiteralUnion(["working", "finished"])),
  subagentRequesterAgentId: Type.Optional(NonEmptyString),
  agentId: Type.Optional(NonEmptyString),
  search: Type.Optional(Type.String()),
  searchTitlesOnly: Type.Optional(Type.Boolean()),
  archived: Type.Optional(Type.Union([Type.Boolean(), Type.Literal("all")])),
});

export type SessionsListParams = Static<typeof SessionsListParamsSchema>;

export const SessionsSubscribeParamsSchema = closedObject({
  ...SessionsListParamsSchema.properties,
  includeMessageBodies: Type.Optional(Type.Boolean()),
});

export const SessionOwnerSessionCountSchema = closedObject({
  profileId: NonEmptyString,
  open: Type.Integer({ minimum: 1 }),
  running: Type.Integer({ minimum: 0 }),
});

export type SessionOwnerSessionCount = Static<typeof SessionOwnerSessionCountSchema>;
