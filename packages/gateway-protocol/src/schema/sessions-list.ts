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
  /** Bounded caller attribution for response diagnostics; does not affect selection. */
  source: Type.Optional(Type.Enum(SESSION_LIST_SOURCES)),
  /** Opt into shared/conditional rows (empty initially); delta:<revision> accepts window deltas. */
  ifRowsRevision: Type.Optional(Type.String({ maxLength: 64 })),
  /** Compact omits capabilities; sidebar/dashboard retain their view and membership facts. */
  rowMode: Type.Optional(stringLiteralUnion(["compact", "dashboard", "sidebar"])),
  /** Maximum rows to return; omitted Gateway RPC calls use a bounded default. */
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Activity age for sortBy: "activity"; otherwise metadata update age. */
  activeMinutes: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Strictly ascending epoch-ms bucket boundaries in the caller's local time zone. */
  activityPulseBoundaries: Type.Optional(
    Type.Array(Type.Number({ minimum: 0 }), { minItems: 2, maxItems: 64 }),
  ),
  /** Select sessions with current direct running or queued work before pagination. */
  activeOnly: Type.Optional(Type.Boolean()),
  snoozedOnly: Type.Optional(Type.Boolean()),
  /** Require a real user/channel interaction; excludes synthetic isolated heartbeat rows. */
  requireLastInteraction: Type.Optional(Type.Boolean()),
  sortBy: Type.Optional(stringLiteralUnion(["updatedAt", "lastInteractionAt", "activity"])),
  includeGlobal: Type.Optional(Type.Boolean()),
  includeUnknown: Type.Optional(Type.Boolean()),
  /** Exclude subagent sessions before facets and pagination. */
  excludeSubagents: Type.Optional(Type.Boolean()),
  /** Exclude automation roots as well as individual cron runs. */
  excludeCron: Type.Optional(Type.Boolean()),
  /** Exclude machine-created probe/system sessions using recorded provenance. */
  excludeSystem: Type.Optional(Type.Boolean()),
  /** Exclude plugin dock conversations before facets and pagination. */
  excludeDock: Type.Optional(Type.Boolean()),
  /** Limit agent-scoped rows to agents currently present in config. */
  configuredAgentsOnly: Type.Optional(Type.Boolean()),
  /**
   * Read a bounded transcript head projection to derive a title from the first user message.
   * Use `limit` to bound projection work on large stores.
   */
  includeDerivedTitles: Type.Optional(Type.Boolean()),
  /**
   * Read a bounded transcript tail projection for the latest visible user or assistant text.
   * The returned short preview excludes tool, system, reasoning, and silent rows.
   */
  includeLastMessage: Type.Optional(Type.Boolean()),
  /** Include the durable Activity recap and its canonical transcript freshness. */
  includeActivitySummary: Type.Optional(Type.Boolean()),
  label: Type.Optional(SessionLabelString),
  /** Exact project registry association stored on the session, not its repository workspace ID. */
  projectId: Type.Optional(NonEmptyString),
  /** Exact stored task cwd, falling back to the stored spawned workspace; never resolves paths. */
  workspaceDir: Type.Optional(NonEmptyString),
  /** Exact custom sidebar category; an empty string selects ungrouped sessions. */
  group: Type.Optional(Type.String()),
  /** Filter by the canonical root-session pin state. */
  pinned: Type.Optional(Type.Boolean()),
  /** Limit rows to sessions with an explicitly stored Control UI face preference. */
  boardFace: Type.Optional(stringLiteralUnion(["chat", "dashboard"])),
  /** Limit rows by whether a persisted session dashboard exists. */
  hasBoard: Type.Optional(Type.Boolean()),
  /** Filter rows by their immutable creator provenance. */
  creatorId: Type.Optional(NonEmptyString),
  /** Filter rows by their current assignable owner identity. */
  ownerId: Type.Optional(NonEmptyString),
  /** Prepend the authenticated viewer's owned rows to the normal first page. */
  ownerFirst: Type.Optional(Type.Boolean()),
  /** Limit rows to sessions owned by or previously prompted by the authenticated viewer. */
  involvingMe: Type.Optional(Type.Boolean()),
  /** Qualified human-profile relationship, independent of id-only actor filters. */
  profileRelation: Type.Optional(
    closedObject({
      profileId: NonEmptyString,
      relationship: stringLiteralUnion(["owned", "created", "involving"]),
    }),
  ),
  /** Profile association filter, applied to visible retained identities before pagination. */
  involvingProfileId: Type.Optional(NonEmptyString),
  /** Include a bounded people facet over visible matching sessions before the profile filter. */
  includePeople: Type.Optional(Type.Boolean()),
  /**
   * Include complete per-profile ownership counts over caller-visible matching sessions before
   * pagination. Open counts only unarchived sessions; running includes visible delegated work
   * and excludes queued direct-only work.
   * All list filters still apply; omit agentId for a cross-agent summary.
   */
  includeOwnerSessionCounts: Type.Optional(Type.Boolean()),
  spawnedBy: Type.Optional(NonEmptyString),
  /** Select child subagents by their presented work state before paging. Requires spawnedBy. */
  subagentView: Type.Optional(stringLiteralUnion(["working", "finished"])),
  agentId: Type.Optional(NonEmptyString),
  search: Type.Optional(Type.String()),
  /** Match session titles instead of model, provider, key, or other metadata. */
  searchTitlesOnly: Type.Optional(Type.Boolean()),
  /**
   * True lists archived sessions; "all" lists archived and active;
   * false or omitted lists active sessions.
   */
  archived: Type.Optional(Type.Union([Type.Boolean(), Type.Literal("all")])),
});

export type SessionsListParams = Static<typeof SessionsListParamsSchema>;

export const SessionsSubscribeParamsSchema = closedObject({
  ...SessionsListParamsSchema.properties,
  /** Replace this connection’s sessions.changed filter; omitted means global. */
  eventSessionKeys: Type.Optional(Type.Array(NonEmptyString, { maxItems: 4096 })),
  /** Retain full roster message bodies on this connection, including for plugins. */
  includeMessageBodies: Type.Optional(Type.Boolean()),
});

/** One canonical profile owner with at least one visible, matching unarchived session. */
export const SessionOwnerSessionCountSchema = closedObject({
  profileId: NonEmptyString,
  open: Type.Integer({ minimum: 1 }),
  running: Type.Integer({ minimum: 0 }),
});

export type SessionOwnerSessionCount = Static<typeof SessionOwnerSessionCountSchema>;
