import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { AgentActivityItemSchema } from "./logs-chat.js";
import { PluginJsonValueSchema } from "./plugin-json-value.js";
import { NonEmptyString } from "./primitives.js";
import { SessionCatalogProfileRelationSchema } from "./session-catalog-query.js";
import { SessionParticipantSchema } from "./session-participant.js";
import { SessionCreatedActorSchema } from "./sessions-row.js";
import { stringLiteralUnion } from "./string-literal-union.js";
export type {
  SessionCatalogProfileRelation,
  SessionCatalogSourceProfileRelation,
} from "./session-catalog-query.js";

const SessionCatalogErrorSchema = closedObject({ code: NonEmptyString, message: NonEmptyString });

export const SessionCatalogLocatorSchema = closedObject({
  catalogId: NonEmptyString,
  hostId: NonEmptyString,
  threadId: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  sourceHomeId: Type.Optional(NonEmptyString),
});

export const SessionCatalogCapabilitiesSchema = closedObject({
  profileRelation: Type.Optional(Type.Literal(true)),
  continueSession: Type.Boolean(),
  archive: Type.Boolean(),
  createSession: Type.Optional(
    closedObject({
      model: NonEmptyString,
      startTerminal: Type.Optional(Type.Boolean()),
    }),
  ),
  openTerminal: Type.Optional(Type.Boolean()),
  startTerminal: Type.Optional(Type.Boolean()),
});

export const SessionCatalogShareRouteSchema = closedObject({
  kind: Type.Literal("thread-id-prefix"),
  routeSegment: Type.String({ pattern: "^[a-z][a-z0-9-]*$" }),
  hostId: NonEmptyString,
  identifierAlphabet: Type.Literal("lowercase-hex"),
  fullLength: Type.Literal(32),
  minPrefixLength: Type.Literal(12),
  lookup: Type.Literal("catalog-list-search-by-thread-id-prefix"),
  ambiguity: Type.Literal("multiple-results-or-next-cursor"),
});

const RouteSegment = SessionCatalogShareRouteSchema.properties.routeSegment;

export const SessionsCatalogRouteParamsSchema = Type.Union([
  closedObject({ routeSegment: RouteSegment }),
  closedObject({ catalogId: NonEmptyString }),
]);
const RouteMethod = Type.Optional(NonEmptyString);
export const SessionsCatalogRouteResultSchema = Type.Union([
  closedObject({
    catalogId: NonEmptyString,
    routeSegment: RouteSegment,
    methods: closedObject({
      list: NonEmptyString,
      read: NonEmptyString,
      resolve: RouteMethod,
      continue: RouteMethod,
    }),
  }),
  Type.Null(),
]);

export const SessionCatalogDescriptorSchema = closedObject({
  id: NonEmptyString,
  label: NonEmptyString,
  capabilities: SessionCatalogCapabilitiesSchema,
  requiresFreshList: Type.Optional(Type.Literal(true)),
});

export const SessionCatalogPullRequestSummarySchema = closedObject({
  numbers: Type.Array(Type.Integer({ minimum: 1 }), {
    minItems: 1,
    maxItems: 20,
    uniqueItems: true,
  }),
  state: stringLiteralUnion(["open", "draft", "merged", "closed"]),
});

export const SessionCatalogSessionSchema = closedObject({
  previewImageDigest: Type.Optional(Type.String({ pattern: "^sha256:[0-9a-f]{64}$" })),
  originalUrl: Type.Optional(Type.String({ maxLength: 4096 })),
  threadId: NonEmptyString,
  sourceHomeId: Type.Optional(NonEmptyString),
  exportPolicy: Type.Optional(
    closedObject({
      origin: stringLiteralUnion(["native-local", "imported", "federated"]),
      automatic: Type.Boolean(),
      stableHostThreadIdentity: Type.Optional(Type.Literal(true)),
    }),
  ),
  name: Type.Optional(Type.String()),
  color: Type.Optional(Type.String()),
  cwd: Type.Optional(Type.String()),
  status: NonEmptyString,
  waitingForUserInput: Type.Optional(Type.Boolean()),
  createdAt: Type.Optional(Type.Number()),
  updatedAt: Type.Optional(Type.Number()),
  recencyAt: Type.Optional(Type.Number()),
  source: Type.Optional(Type.String()),
  modelProvider: Type.Optional(Type.String()),
  cliVersion: Type.Optional(Type.String()),
  gitBranch: Type.Optional(Type.String()),
  customGroup: Type.Optional(Type.String()),
  pullRequest: Type.Optional(SessionCatalogPullRequestSummarySchema),
  archived: Type.Boolean(),
  sessionKey: Type.Optional(NonEmptyString),
  createdActor: Type.Optional(SessionCreatedActorSchema),
  canContinue: Type.Boolean(),
  continuationUnavailableReason: Type.Optional(Type.String({ minLength: 1, maxLength: 384 })),
  continuationUnavailableReasonCode: Type.Optional(stringLiteralUnion(["source-handoff-required"])),
  canArchive: Type.Boolean(),
  canOpenTerminal: Type.Optional(Type.Boolean()),
});

export const SessionCatalogHostSchema = closedObject({
  profileRelation: Type.Optional(SessionCatalogProfileRelationSchema),
  hostId: NonEmptyString,
  label: NonEmptyString,
  kind: stringLiteralUnion(["gateway", "node"]),
  connected: Type.Boolean(),
  pending: Type.Optional(Type.Boolean()),
  nodeId: Type.Optional(NonEmptyString),
  canStartTerminal: Type.Optional(Type.Boolean()),
  sessions: Type.Array(SessionCatalogSessionSchema),
  nextCursor: Type.Optional(Type.String()),
  error: Type.Optional(SessionCatalogErrorSchema),
});

export const SessionCatalogSchema = closedObject({
  ...SessionCatalogDescriptorSchema.properties,
  shareRoute: Type.Optional(SessionCatalogShareRouteSchema),
  hosts: Type.Array(SessionCatalogHostSchema),
  pending: Type.Optional(Type.Boolean()),
  error: Type.Optional(SessionCatalogErrorSchema),
});

const SessionsCatalogListCommonProperties = {
  profileRelation: Type.Optional(SessionCatalogProfileRelationSchema),
  agentId: Type.Optional(NonEmptyString),
  progressId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  allowPartialResults: Type.Optional(Type.Boolean()),
  search: Type.Optional(Type.String()),
  limitPerHost: Type.Optional(Type.Integer({ minimum: 1 })),
  hostIds: Type.Optional(Type.Array(NonEmptyString)),
};

export const SessionsCatalogListParamsSchema = closedObject({
  catalogId: Type.Optional(NonEmptyString),
  metadataOnly: Type.Optional(Type.Boolean()),
  cursors: Type.Optional(Type.Record(NonEmptyString, Type.String())),
  ...SessionsCatalogListCommonProperties,
});

export const SessionsCatalogListResultSchema = closedObject({
  catalogs: Type.Array(SessionCatalogSchema),
});

const SessionsCatalogHostEventCatalogSchema = closedObject({
  ...SessionCatalogSchema.properties,
  hosts: Type.Array(SessionCatalogHostSchema, { minItems: 1, maxItems: 1 }),
});

export const SessionsCatalogHostEventSchema = closedObject({
  progressId: Type.String({ minLength: 1, maxLength: 128 }),
  agentId: NonEmptyString,
  catalog: SessionsCatalogHostEventCatalogSchema,
});

export const SessionCatalogTranscriptItemSchema = closedObject({
  id: Type.Optional(Type.String()),
  type: stringLiteralUnion([
    "userMessage",
    "agentMessage",
    "reasoning",
    "toolCall",
    "toolResult",
    "other",
  ]),
  text: Type.Optional(Type.String()),
  timestamp: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  sender: Type.Optional(SessionParticipantSchema),
  phase: Type.Optional(stringLiteralUnion(["commentary", "final_answer", "partial_answer"])),
  activity: Type.Optional(AgentActivityItemSchema),
  toolDetails: Type.Optional(PluginJsonValueSchema),
  toolName: Type.Optional(Type.String()),
  toolCallId: Type.Optional(Type.String()),
  toolInput: Type.Optional(PluginJsonValueSchema),
  toolInputOmitted: Type.Optional(Type.Boolean()),
  isError: Type.Optional(Type.Boolean()),
  exitCode: Type.Optional(Type.Integer()),
  truncated: Type.Optional(Type.Boolean()),
  raw: Type.Optional(PluginJsonValueSchema),
});

const catalogFileDigest = Type.String({ pattern: "^sha256:[0-9a-f]{64}$" });
const catalogAttachment = closedObject({
  name: Type.String({ minLength: 1, maxLength: 255 }),
  mimeType: Type.String({ minLength: 1, maxLength: 127 }),
  sizeBytes: Type.Integer({ minimum: 1, maximum: 524288 }),
  digest: catalogFileDigest,
});

export const SessionsCatalogReadParamsSchema = closedObject({
  downloadAttachmentDigest: Type.Optional(catalogFileDigest),
  includePreviewImage: Type.Optional(Type.Literal(true)),
  profileRelation: Type.Optional(SessionCatalogProfileRelationSchema),
  ...SessionCatalogLocatorSchema.properties,
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
  cursor: Type.Optional(Type.String()),
});

export const SessionsCatalogReadResultSchema = closedObject({
  attachments: Type.Optional(Type.Array(catalogAttachment, { maxItems: 16 })),
  downloadedAttachment: Type.Optional(
    closedObject({
      digest: catalogFileDigest,
      data: Type.String({ minLength: 4, maxLength: 699052 }),
    }),
  ),
  previewImage: Type.Optional(
    closedObject({
      name: Type.String({ minLength: 1, maxLength: 255 }),
      mimeType: Type.Literal("image/png"),
      digest: Type.String({ pattern: "^sha256:[0-9a-f]{64}$" }),
      data: Type.String({ minLength: 4, maxLength: 699052 }),
    }),
  ),

  hostId: NonEmptyString,
  label: Type.Optional(Type.String()),
  threadId: NonEmptyString,
  items: Type.Array(SessionCatalogTranscriptItemSchema),
  nextCursor: Type.Optional(Type.String()),
});

export const SessionsCatalogContinueParamsSchema = SessionCatalogLocatorSchema;

export const SessionsCatalogContinueResultSchema = closedObject({ sessionKey: NonEmptyString });

export const SessionsCatalogResolveResultSchema = Type.Union([
  closedObject({ sessionKey: NonEmptyString, sessionId: NonEmptyString }),
  Type.Null(),
]);

export const SessionsCatalogImportParamsSchema = closedObject({
  profileRelation: Type.Optional(SessionCatalogProfileRelationSchema),
  ...SessionCatalogLocatorSchema.properties,
  displayName: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 500,
      description:
        "Prepared presentation title for a newly created imported session. Ignored when updating an existing import.",
    }),
  ),
});

export const SessionsCatalogImportResultSchema = closedObject({
  sessionKey: NonEmptyString,
  importedItems: Type.Integer({ minimum: 0 }),
  totalItems: Type.Integer({ minimum: 0 }),
  complete: Type.Boolean(),
  created: Type.Boolean(),
});

export const SessionsCatalogArchiveParamsSchema = closedObject({
  ...SessionCatalogLocatorSchema.properties,
  confirmNoOtherRunner: Type.Literal(true),
});

export const SessionsCatalogArchiveResultSchema = closedObject({ ok: Type.Literal(true) });

export const SessionsCatalogStartTerminalParamsSchema = closedObject({
  catalogId: NonEmptyString,
  hostId: Type.Optional(NonEmptyString),
  agentId: NonEmptyString,
  cwd: Type.String({ minLength: 1, maxLength: 4096 }),
  initialMessage: Type.Optional(Type.String({ maxLength: 16384 })),
});

export const SessionsCatalogStartTerminalResultSchema = closedObject({
  sessionId: NonEmptyString,
  agentId: NonEmptyString,
  shell: NonEmptyString,
  cwd: NonEmptyString,
  confined: Type.Boolean(),
  title: Type.Optional(NonEmptyString),
});

export type SessionCatalogCapabilities = Static<typeof SessionCatalogCapabilitiesSchema>;
export type SessionCatalogShareRoute = Static<typeof SessionCatalogShareRouteSchema>;
export type SessionCatalogLocator = Static<typeof SessionCatalogLocatorSchema>;
export type SessionCatalogDescriptor = Static<typeof SessionCatalogDescriptorSchema>;
export type SessionCatalogPullRequestSummary = Static<
  typeof SessionCatalogPullRequestSummarySchema
>;
export type SessionCatalogSession = Static<typeof SessionCatalogSessionSchema>;
export type SessionCatalogHost = Static<typeof SessionCatalogHostSchema>;
export type SessionCatalog = Static<typeof SessionCatalogSchema>;
export type SessionsCatalogListParams = Static<typeof SessionsCatalogListParamsSchema>;
export type SessionsCatalogListResult = Static<typeof SessionsCatalogListResultSchema>;
export type SessionsCatalogHostEvent = Static<typeof SessionsCatalogHostEventSchema>;
export type SessionCatalogTranscriptItem = Static<typeof SessionCatalogTranscriptItemSchema>;
export type SessionsCatalogRouteParams = Static<typeof SessionsCatalogRouteParamsSchema>;
export type SessionsCatalogRouteResult = Static<typeof SessionsCatalogRouteResultSchema>;
export type SessionCatalogRouteMethods = NonNullable<SessionsCatalogRouteResult>["methods"];
export type SessionsCatalogReadParams = Static<typeof SessionsCatalogReadParamsSchema>;
export type SessionsCatalogReadResult = Static<typeof SessionsCatalogReadResultSchema>;
export type SessionsCatalogContinueParams = Static<typeof SessionsCatalogContinueParamsSchema>;
export type SessionsCatalogContinueResult = Static<typeof SessionsCatalogContinueResultSchema>;
export type SessionsCatalogResolveResult = Static<typeof SessionsCatalogResolveResultSchema>;
export type SessionsCatalogImportParams = Static<typeof SessionsCatalogImportParamsSchema>;
export type SessionsCatalogImportResult = Static<typeof SessionsCatalogImportResultSchema>;
export type SessionsCatalogArchiveParams = Static<typeof SessionsCatalogArchiveParamsSchema>;
export type SessionsCatalogArchiveResult = Static<typeof SessionsCatalogArchiveResultSchema>;
export type SessionsCatalogStartTerminalParams = Static<
  typeof SessionsCatalogStartTerminalParamsSchema
>;
export type SessionsCatalogStartTerminalResult = Static<
  typeof SessionsCatalogStartTerminalResultSchema
>;
