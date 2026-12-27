import type { Static } from "typebox";
import { Type } from "typebox";
import { AgentDatabaseAdmissionRefusalSchema } from "./agent-database-admission.js";
import {
  AgentCreatedViaSchema,
  AgentKindSchema,
  AgentOwnershipSchema,
} from "./agent-summary-enums.js";
import { AgentsListPlacementProperties } from "./agents-list-session-placement.js";
import { closedObject } from "./closed-object.js";
import {
  GatewayAgentRuntimeSchema,
  GatewayThinkingLevelOptionSchema,
} from "./model-runtime-options.js";
import { NonEmptyString, Sha256String } from "./primitives.js";
import { RecommendedPromptsSchema } from "./recommended-prompts.js";
import { GitHubSetupHandleSchema } from "./secrets.js";
import { SessionPermissionModeSchema } from "./sessions-row.js";
import { SkillsDetailResultSchema } from "./skill-detail.js";
import { SkillWorkshopDraftSchema } from "./skill-workshop-drafts.js";

export {
  AgentsAvatarGenerateParamsSchema,
  AgentsAvatarGenerateResultSchema,
} from "./agents-avatar-generate.js";
export type {
  AgentsAvatarGenerateParams,
  AgentsAvatarGenerateResult,
} from "./agents-avatar-generate.js";
export { SkillsDetailResultSchema } from "./skill-detail.js";
export { AgentKindSchema, AgentOwnershipSchema };
export {
  AgentsCreateParamsSchema,
  AgentsCreateResultSchema,
  type AgentsCreateParams,
  type AgentsCreateResult,
} from "./agents-create.js";
export { AgentsListParamsSchema, type AgentsListParams } from "./agents-list-session-placement.js";

export * from "./skills-search.js";
export { SkillWorkshopDraftSchema } from "./skill-workshop-drafts.js";
export type { SkillWorkshopDraft } from "./skill-workshop-drafts.js";

export {
  ProviderPresentationSchema,
  ModelChoiceSchema,
  ModelRuntimeChoiceSchema,
  ModelCatalogProviderOutcomeSchema,
  ModelsListParamsSchema,
  ModelsListResultSchema,
} from "./model-catalog.js";
export type {
  ProviderPresentation,
  ModelChoice,
  ModelRuntimeChoice,
  ModelCatalogProviderOutcome,
  ModelsListParams,
  ModelsListResult,
} from "./model-catalog.js";

export const AgentSummarySchema = closedObject({
  id: NonEmptyString,
  utilityModel: Type.Optional(NonEmptyString),
  status: Type.Optional(Type.Literal("degraded")),
  admissionRefusal: Type.Optional(AgentDatabaseAdmissionRefusalSchema),
  kind: Type.Optional(AgentKindSchema),
  createdVia: Type.Optional(AgentCreatedViaSchema),
  creatorAgentId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  createdAt: Type.Optional(Type.Integer({ minimum: 0 })),
  name: Type.Optional(NonEmptyString),
  description: Type.Optional(NonEmptyString),
  recommendedPrompts: Type.Optional(RecommendedPromptsSchema),
  identity: Type.Optional(
    closedObject({
      name: Type.Optional(NonEmptyString),
      theme: Type.Optional(NonEmptyString),
      emoji: Type.Optional(NonEmptyString),
      avatar: Type.Optional(NonEmptyString),
      avatarUrl: Type.Optional(NonEmptyString),
    }),
  ),
  workspace: Type.Optional(NonEmptyString),
  workspaceGit: Type.Optional(Type.Boolean()),
  model: Type.Optional(
    closedObject({
      primary: Type.Optional(NonEmptyString),
      fallbacks: Type.Optional(Type.Array(NonEmptyString)),
    }),
  ),
  agentRuntime: Type.Optional(GatewayAgentRuntimeSchema),
  thinkingLevels: Type.Optional(Type.Array(GatewayThinkingLevelOptionSchema)),
  thinkingOptions: Type.Optional(Type.Array(NonEmptyString)),
  thinkingDefault: Type.Optional(NonEmptyString),
  thinkingInheritedDefault: Type.Optional(NonEmptyString),
  defaultPermissionMode: Type.Optional(SessionPermissionModeSchema),
  newSessionPermissionMode: Type.Optional(SessionPermissionModeSchema),
});

export const AgentsListResultSchema = closedObject({
  ...AgentsListPlacementProperties,
  defaultId: NonEmptyString,
  ownership: Type.Optional(AgentOwnershipSchema),
  selectionRequired: Type.Optional(Type.Boolean()),
  mainKey: NonEmptyString,
  scope: Type.Union([Type.Literal("per-sender"), Type.Literal("global")]),
  agents: Type.Array(AgentSummarySchema),
});

export const AgentsUpdateParamsSchema = closedObject({
  agentId: NonEmptyString,
  name: Type.Optional(NonEmptyString),
  workspace: Type.Optional(NonEmptyString),
  model: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  agentRuntime: Type.Optional(NonEmptyString),
  emoji: Type.Optional(Type.String()),
  avatar: Type.Optional(Type.String()),
});

export const AgentsUpdateResultSchema = closedObject({
  ok: Type.Literal(true),
  agentId: NonEmptyString,
});

export const AgentsDeleteParamsSchema = closedObject({
  agentId: NonEmptyString,
  deleteFiles: Type.Optional(Type.Boolean()),
});

export const AgentsDeleteResultSchema = closedObject({
  ok: Type.Literal(true),
  agentId: NonEmptyString,
  removedBindings: Type.Integer({ minimum: 0 }),
  removed: Type.Optional(
    Type.Array(
      closedObject({
        path: NonEmptyString,
        method: Type.Union([Type.Literal("trash"), Type.Literal("missing")]),
      }),
    ),
  ),
  failed: Type.Optional(
    Type.Array(
      closedObject({
        path: NonEmptyString,
        reason: NonEmptyString,
      }),
    ),
  ),
  purgeFailed: Type.Optional(Type.Literal(true)),
});

export const ModelsProbeParamsSchema = closedObject({
  provider: NonEmptyString,
  profileId: Type.Optional(NonEmptyString),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
  agentId: Type.Optional(Type.String()),
});

export const ModelsProbeBatchParamsSchema = closedObject({
  agentId: NonEmptyString,
  agentDir: NonEmptyString,
  providers: Type.Array(NonEmptyString),
  modelCandidates: Type.Array(NonEmptyString),
  provider: Type.Optional(NonEmptyString),
  profileIds: Type.Optional(Type.Array(NonEmptyString)),
  timeoutMs: Type.Number({ exclusiveMinimum: 0 }),
  concurrency: Type.Integer({ minimum: 1 }),
  maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
});

export const AuthProbeStatusSchema = Type.Union([
  Type.Literal("skipped"),
  Type.Literal("ok"),
  Type.Literal("auth"),
  Type.Literal("rate_limit"),
  Type.Literal("billing"),
  Type.Literal("timeout"),
  Type.Literal("format"),
  Type.Literal("unknown"),
  Type.Literal("no_model"),
]);

export const ModelsProbeTargetResultSchema = closedObject({
  profileId: Type.Optional(NonEmptyString),
  label: NonEmptyString,
  status: AuthProbeStatusSchema,
  latencyMs: Type.Optional(Type.Integer({ minimum: 0 })),
  error: Type.Optional(Type.String()),
});

export const ModelsProbeResultSchema = closedObject({
  provider: NonEmptyString,
  status: AuthProbeStatusSchema,
  latencyMs: Type.Optional(Type.Integer({ minimum: 0 })),
  error: Type.Optional(Type.String()),
  results: Type.Array(ModelsProbeTargetResultSchema),
});

export const SkillsStatusParamsSchema = closedObject({
  projection: Type.Optional(Type.Literal("names")),
  agentId: Type.Optional(NonEmptyString),
  sessionKey: Type.Optional(NonEmptyString),
  refresh: Type.Optional(Type.Boolean()),
});

export const SkillsStatusNamesResultSchema = closedObject({
  skills: Type.Array(closedObject({ name: Type.String() })),
});

export const SkillsBinsParamsSchema = closedObject({});

export const SkillsBinsResultSchema = closedObject({
  bins: Type.Array(NonEmptyString),
});

const SkillUploadIdempotencyKeyString = Type.String({
  minLength: 1,
  maxLength: 2048,
});
const SkillUploadDataBase64String = Type.String({
  minLength: 1,
  maxLength: 5_592_408,
});

export const SkillsUploadBeginParamsSchema = closedObject({
  kind: Type.Literal("skill-archive"),
  slug: NonEmptyString,
  sizeBytes: Type.Integer({ minimum: 1 }),
  sha256: Type.Optional(Sha256String),
  force: Type.Optional(Type.Boolean()),
  idempotencyKey: Type.Optional(SkillUploadIdempotencyKeyString),
});

export const SkillsUploadChunkParamsSchema = closedObject({
  uploadId: NonEmptyString,
  offset: Type.Integer({ minimum: 0 }),
  dataBase64: SkillUploadDataBase64String,
});

export const SkillsUploadCommitParamsSchema = closedObject({
  uploadId: NonEmptyString,
  sha256: Type.Optional(Sha256String),
});

const CLAWHUB_SKILL_REF_DESCRIPTION =
  "ClawHub skill reference: `@owner/slug`, `skills-sh:owner/repo/slug`, or a bare `slug` when no publisher is known.";

export const SkillsInstallParamsSchema = Type.Union([
  closedObject({
    agentId: Type.Optional(NonEmptyString),
    name: NonEmptyString,
    installId: NonEmptyString,
    dangerouslyForceUnsafeInstall: Type.Optional(
      Type.Boolean({
        deprecated: true,
        description:
          "Deprecated compatibility field. Current servers ignore it; install policy is controlled by security.installPolicy.",
      }),
    ),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1000 })),
  }),
  closedObject({
    agentId: Type.Optional(NonEmptyString),
    source: Type.Literal("clawhub"),
    slug: Type.String({ minLength: 1, description: CLAWHUB_SKILL_REF_DESCRIPTION }),
    version: Type.Optional(NonEmptyString),
    force: Type.Optional(Type.Boolean()),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1000 })),
  }),
  closedObject({
    agentId: Type.Optional(NonEmptyString),
    source: Type.Literal("upload"),
    uploadId: NonEmptyString,
    slug: NonEmptyString,
    force: Type.Optional(Type.Boolean()),
    sha256: Type.Optional(Sha256String),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1000 })),
  }),
]);

export const SkillsUpdateParamsSchema = Type.Union([
  closedObject({
    skillKey: NonEmptyString,
    enabled: Type.Optional(Type.Boolean()),
    apiKey: Type.Optional(Type.String()),
    env: Type.Optional(Type.Record(NonEmptyString, Type.String())),
  }),
  closedObject({
    agentId: Type.Optional(NonEmptyString),
    source: Type.Literal("clawhub"),
    slug: Type.Optional(NonEmptyString),
    all: Type.Optional(Type.Boolean()),
    force: Type.Optional(Type.Boolean()),
  }),
]);

export const SkillsDetailParamsSchema = closedObject({
  slug: Type.String({ minLength: 1, description: CLAWHUB_SKILL_REF_DESCRIPTION }),
  version: Type.Optional(NonEmptyString),
});

export const SkillsSecurityVerdictsParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
});

export const SkillsSecurityVerdictsResultSchema = closedObject({
  schema: Type.Literal("openclaw.skills.security-verdicts.v1"),
  items: Type.Array(
    closedObject({
      registry: NonEmptyString,
      ok: Type.Boolean(),
      decision: NonEmptyString,
      reasons: Type.Array(Type.String()),
      requestedSlug: NonEmptyString,
      requestedOwnerHandle: Type.Optional(NonEmptyString),
      requestedVersion: NonEmptyString,
      slug: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
      version: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
      displayName: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      publisherHandle: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      publisherDisplayName: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      createdAt: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
      checkedAt: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
      skillUrl: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      securityAuditUrl: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      securityStatus: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      securityPassed: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
      error: Type.Optional(
        closedObject({
          code: Type.Optional(Type.String()),
          message: Type.Optional(Type.String()),
        }),
      ),
    }),
  ),
});

export const SkillsFileGetParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  path: NonEmptyString,
});

export const SkillsFileGetResultSchema = closedObject({
  path: NonEmptyString,
  name: NonEmptyString,
  content: Type.String(),
});

export const SkillsSkillCardParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  skillKey: NonEmptyString,
});

export const SkillsSkillCardResultSchema = closedObject({
  schema: Type.Literal("openclaw.skills.skill-card.v1"),
  skillKey: NonEmptyString,
  path: NonEmptyString,
  sizeBytes: Type.Integer({ minimum: 0 }),
  content: Type.String(),
});

const SkillWorkshopChangeActionSchema = Type.Union([
  Type.Literal("create"),
  Type.Literal("patch"),
  Type.Literal("write_file"),
  Type.Literal("remove_file"),
  Type.Literal("archive"),
  Type.Literal("restore"),
]);
const SkillWorkshopActorSchema = Type.Union([
  Type.Literal("agent"),
  Type.Literal("review"),
  Type.Literal("curator"),
  Type.Literal("user"),
]);
const TimestampMsSchema = Type.Number({ minimum: 0 });

export const SkillWorkshopChangeSchema = closedObject({
  id: NonEmptyString,
  agentId: NonEmptyString,
  skillName: NonEmptyString,
  action: SkillWorkshopChangeActionSchema,
  actor: SkillWorkshopActorSchema,
  summary: Type.String(),
  versionId: Type.Optional(NonEmptyString),
  sessionKey: Type.Optional(NonEmptyString),
  runId: Type.Optional(NonEmptyString),
  createdAtMs: TimestampMsSchema,
});

export const SkillWorkshopSkillSummarySchema = closedObject({
  name: NonEmptyString,
  description: Type.String(),
  updatedAtMs: TimestampMsSchema,
  sizeBytes: Type.Integer({ minimum: 0 }),
  files: Type.Array(NonEmptyString),
  useCount: Type.Optional(Type.Integer({ minimum: 0 })),
  lastUsedAtMs: Type.Optional(TimestampMsSchema),
});

export const SkillWorkshopArchivedSkillSchema = closedObject({
  name: NonEmptyString,
  live: Type.Boolean(),
  versions: Type.Array(
    closedObject({
      id: NonEmptyString,
      action: SkillWorkshopChangeActionSchema,
      createdAtMs: TimestampMsSchema,
    }),
  ),
});

export const SkillsWorkshopListParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
});

export const SkillsWorkshopListResultSchema = closedObject({
  agentId: NonEmptyString,
  mode: Type.Union([Type.Literal("off"), Type.Literal("propose"), Type.Literal("auto")]),
  root: NonEmptyString,
  skills: Type.Array(SkillWorkshopSkillSummarySchema),
  archived: Type.Array(SkillWorkshopArchivedSkillSchema),
  drafts: Type.Optional(Type.Array(SkillWorkshopDraftSchema)),
});

export const SkillsWorkshopChangesParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
  beforeMs: Type.Optional(TimestampMsSchema),
});

export const SkillsWorkshopChangesResultSchema = closedObject({
  changes: Type.Array(SkillWorkshopChangeSchema),
});

export const SkillsWorkshopReadParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  name: NonEmptyString,
  filePath: Type.Optional(NonEmptyString),
  versionId: Type.Optional(NonEmptyString),
  draftId: Type.Optional(NonEmptyString),
});

export const SkillsWorkshopReadResultSchema = closedObject({
  name: NonEmptyString,
  filePath: NonEmptyString,
  content: Type.String(),
  files: Type.Array(NonEmptyString),
});

export const SkillsWorkshopArchiveParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  name: NonEmptyString,
  reason: Type.Optional(Type.String({ minLength: 1, maxLength: 1_000 })),
  undoRestoreChangeId: Type.Optional(NonEmptyString),
});

export const SkillsWorkshopRestoreParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  name: NonEmptyString,
  versionId: Type.Optional(NonEmptyString),
});

export const SkillsWorkshopChangeResultSchema = closedObject({
  change: SkillWorkshopChangeSchema,
});

export const SkillsWorkshopUndoParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  runId: NonEmptyString,
});

export const SkillsWorkshopUndoResultSchema = closedObject({
  status: Type.Union([Type.Literal("undone"), Type.Literal("already-undone")]),
  changes: Type.Array(SkillWorkshopChangeSchema),
});

export const GitHubIdentityScopeSchema = Type.Union([
  Type.Literal("system"),
  Type.Literal("agent"),
]);

export const ToolsGitHubStatusParamsSchema = closedObject({
  agentId: NonEmptyString,
  selectedScope: GitHubIdentityScopeSchema,
});

export const GitHubIdentitySourceSchema = Type.Union([
  Type.Literal("system-detected"),
  Type.Literal("system-configured"),
  Type.Literal("agent-override"),
]);

const GitHubAuthorValueSchema = Type.String({ minLength: 1, pattern: "\\S" });
export const GitHubAuthorSchema = closedObject({
  name: Type.Optional(GitHubAuthorValueSchema),
  email: Type.Optional(GitHubAuthorValueSchema),
});

export const GitHubIdentityFactsSchema = closedObject({
  stale: Type.Optional(Type.Boolean()),
  source: GitHubIdentitySourceSchema,
  credentialKind: Type.Union([
    Type.Literal("native"),
    Type.Literal("managed-pat"),
    Type.Literal("managed-oauth"),
    Type.Literal("app-installation"),
  ]),
  credentialState: Type.Union([
    Type.Literal("available"),
    Type.Literal("unavailable"),
    Type.Literal("configured_unavailable"),
    Type.Literal("unverified"),
    Type.Literal("rate_limited"),
  ]),
  account: Type.Union([
    closedObject({
      login: NonEmptyString,
    }),
    Type.Null(),
  ]),
  gitAuthor: closedObject({
    name: Type.Union([Type.String(), Type.Null()]),
    email: Type.Union([Type.String(), Type.Null()]),
  }),
  evidence: Type.Union([
    Type.Literal("github-api"),
    Type.Literal("none"),
    Type.Literal("unverified"),
    Type.Literal("rate-limited"),
  ]),
  accessExpiresAtMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  refreshState: Type.Union([
    Type.Literal("not_applicable"),
    Type.Literal("available"),
    Type.Literal("expired"),
    Type.Literal("unavailable"),
    Type.Literal("refreshing"),
    Type.Literal("failed"),
  ]),
  oauthScopes: Type.Array(Type.String({ minLength: 1, maxLength: 128, pattern: "\\S" }), {
    maxItems: 32,
  }),
  repositoryGrants: Type.Literal("unknown"),
});

export const GitHubSelectedIdentitySchema = closedObject({
  scope: GitHubIdentityScopeSchema,
  configured: Type.Boolean(),
  identity: Type.Union([GitHubIdentityFactsSchema, Type.Null()]),
});

export const ToolsGitHubStatusResultSchema = closedObject({
  agentId: NonEmptyString,
  selectedScope: GitHubIdentityScopeSchema,
  selected: GitHubSelectedIdentitySchema,
  effective: GitHubIdentityFactsSchema,
});

export const ToolsGitHubManagedConfigureParamsSchema = closedObject({
  scope: GitHubIdentityScopeSchema,
  agentId: NonEmptyString,
  mode: Type.Literal("managed"),
  secretName: GitHubSetupHandleSchema,
  gitAuthor: Type.Optional(GitHubAuthorSchema),
});

export const ToolsGitHubInheritConfigureParamsSchema = closedObject({
  scope: GitHubIdentityScopeSchema,
  agentId: NonEmptyString,
  mode: Type.Literal("inherit"),
});

export const ToolsGitHubConfigureParamsSchema = Type.Union([
  ToolsGitHubManagedConfigureParamsSchema,
  ToolsGitHubInheritConfigureParamsSchema,
]);

const GitHubDeviceRequestIdSchema = Type.String({
  pattern: "^github-device-[a-f0-9]{32}$",
});

export const ToolsGitHubAuthorizeStartParamsSchema = closedObject({
  scope: GitHubIdentityScopeSchema,
  agentId: NonEmptyString,
});

export const ToolsGitHubAuthorizeStartResultSchema = closedObject({
  requestId: GitHubDeviceRequestIdSchema,
  userCode: Type.String({ pattern: "^[A-Z0-9]{4}-[A-Z0-9]{4}$" }),
  verificationUri: Type.Literal("https://github.com/login/device"),
  expiresInMs: Type.Integer({ minimum: 1, maximum: 900_000 }),
  pollAfterMs: Type.Integer({ minimum: 1_000, maximum: 60_000 }),
});

export const ToolsGitHubAuthorizePollParamsSchema = closedObject({
  requestId: GitHubDeviceRequestIdSchema,
});

export const ToolsGitHubAuthorizePendingResultSchema = closedObject({
  status: Type.Literal("pending"),
  retryAfterMs: Type.Integer({ minimum: 1, maximum: 60_000 }),
});

export const ToolsGitHubAuthorizeSlowDownResultSchema = closedObject({
  status: Type.Literal("slow_down"),
  retryAfterMs: Type.Integer({ minimum: 1, maximum: 60_000 }),
});

export const ToolsGitHubAuthorizeAccessDeniedResultSchema = closedObject({
  status: Type.Literal("access_denied"),
});

export const ToolsGitHubAuthorizeExpiredResultSchema = closedObject({
  status: Type.Literal("expired"),
});

export const ToolsGitHubAuthorizeIncorrectDeviceCodeResultSchema = closedObject({
  status: Type.Literal("incorrect_device_code"),
});

export const ToolsGitHubAuthorizeNetworkErrorResultSchema = closedObject({
  status: Type.Literal("network_error"),
  retryAfterMs: Type.Integer({ minimum: 1, maximum: 60_000 }),
});

export const ToolsGitHubAuthorizeFailedResultSchema = closedObject({
  status: Type.Literal("failed"),
  reason: Type.Union([Type.Literal("identity_changed"), Type.Literal("setup_failed")]),
});

export const ToolsGitHubAuthorizeSuccessResultSchema = closedObject({
  status: Type.Literal("success"),
  githubStatus: ToolsGitHubStatusResultSchema,
});

export const ToolsGitHubAuthorizePollResultSchema = Type.Union([
  ToolsGitHubAuthorizePendingResultSchema,
  ToolsGitHubAuthorizeSlowDownResultSchema,
  ToolsGitHubAuthorizeAccessDeniedResultSchema,
  ToolsGitHubAuthorizeExpiredResultSchema,
  ToolsGitHubAuthorizeIncorrectDeviceCodeResultSchema,
  ToolsGitHubAuthorizeNetworkErrorResultSchema,
  ToolsGitHubAuthorizeFailedResultSchema,
  ToolsGitHubAuthorizeSuccessResultSchema,
]);

export const ToolsGitHubAuthorizeCancelParamsSchema = closedObject({
  requestId: GitHubDeviceRequestIdSchema,
});

export const ToolsGitHubAuthorizeCancelResultSchema = closedObject({
  cancelled: Type.Boolean(),
});

export const ToolsInvokeParamsSchema = closedObject({
  name: NonEmptyString,
  args: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  sessionKey: Type.Optional(NonEmptyString),
  agentId: Type.Optional(NonEmptyString),
  confirm: Type.Optional(Type.Boolean()),
  idempotencyKey: Type.Optional(NonEmptyString),
  conversationReadOrigin: Type.Optional(Type.Literal("direct-operator")),
});

export const ToolsInvokeErrorSchema = closedObject({
  code: NonEmptyString,
  message: NonEmptyString,
  details: Type.Optional(Type.Unknown()),
});

export const ToolsInvokeResultSchema = closedObject({
  ok: Type.Boolean(),
  toolName: NonEmptyString,
  output: Type.Optional(Type.Unknown()),
  requiresApproval: Type.Optional(Type.Boolean()),
  approvalId: Type.Optional(NonEmptyString),
  source: Type.Optional(
    Type.Union([
      Type.Literal("core"),
      Type.Literal("plugin"),
      Type.Literal("mcp"),
      Type.Literal("channel"),
      Type.String(),
    ]),
  ),
  error: Type.Optional(ToolsInvokeErrorSchema),
});

export type AgentKind = Static<typeof AgentKindSchema>;
export type AgentSummary = Static<typeof AgentSummarySchema>;
export type GatewayAgentRuntime = Static<typeof GatewayAgentRuntimeSchema>;
export type AgentsUpdateParams = Static<typeof AgentsUpdateParamsSchema>;
export type AgentsUpdateResult = Static<typeof AgentsUpdateResultSchema>;
export type AgentsDeleteParams = Static<typeof AgentsDeleteParamsSchema>;
export type AgentsDeleteResult = Static<typeof AgentsDeleteResultSchema>;
export type AgentsListResult = Static<typeof AgentsListResultSchema>;
export type AuthProbeStatus = Static<typeof AuthProbeStatusSchema>;
export type ModelsProbeBatchParams = Static<typeof ModelsProbeBatchParamsSchema>;
export type ModelsProbeParams = Static<typeof ModelsProbeParamsSchema>;
export type ModelsProbeTargetResult = Static<typeof ModelsProbeTargetResultSchema>;
export type ModelsProbeResult = Static<typeof ModelsProbeResultSchema>;
export type SkillsStatusParams = Static<typeof SkillsStatusParamsSchema>;
export type GitHubIdentityFacts = Static<typeof GitHubIdentityFactsSchema>;
export type GitHubSelectedIdentity = Static<typeof GitHubSelectedIdentitySchema>;
export type ToolsGitHubStatusParams = Static<typeof ToolsGitHubStatusParamsSchema>;
export type ToolsGitHubStatusResult = Static<typeof ToolsGitHubStatusResultSchema>;
export type ToolsGitHubManagedConfigureParams = Static<
  typeof ToolsGitHubManagedConfigureParamsSchema
>;
export type ToolsGitHubInheritConfigureParams = Static<
  typeof ToolsGitHubInheritConfigureParamsSchema
>;
export type ToolsGitHubConfigureParams = Static<typeof ToolsGitHubConfigureParamsSchema>;
export type ToolsGitHubAuthorizeStartParams = Static<typeof ToolsGitHubAuthorizeStartParamsSchema>;
export type ToolsGitHubAuthorizeStartResult = Static<typeof ToolsGitHubAuthorizeStartResultSchema>;
export type ToolsGitHubAuthorizePollParams = Static<typeof ToolsGitHubAuthorizePollParamsSchema>;
export type ToolsGitHubAuthorizePollResult = Static<typeof ToolsGitHubAuthorizePollResultSchema>;
export type ToolsGitHubAuthorizeCancelParams = Static<
  typeof ToolsGitHubAuthorizeCancelParamsSchema
>;
export type ToolsGitHubAuthorizeCancelResult = Static<
  typeof ToolsGitHubAuthorizeCancelResultSchema
>;
export type ToolsInvokeParams = Static<typeof ToolsInvokeParamsSchema>;
export type ToolsInvokeResult = Static<typeof ToolsInvokeResultSchema>;
export type SkillsBinsParams = Static<typeof SkillsBinsParamsSchema>;
export type SkillsBinsResult = Static<typeof SkillsBinsResultSchema>;
export type SkillsDetailParams = Static<typeof SkillsDetailParamsSchema>;
export type SkillsDetailResult = Static<typeof SkillsDetailResultSchema>;
export type SkillWorkshopChange = Static<typeof SkillWorkshopChangeSchema>;
export type SkillWorkshopSkillSummary = Static<typeof SkillWorkshopSkillSummarySchema>;
export type SkillWorkshopArchivedSkill = Static<typeof SkillWorkshopArchivedSkillSchema>;
export type SkillsWorkshopListParams = Static<typeof SkillsWorkshopListParamsSchema>;
export type SkillsWorkshopListResult = Static<typeof SkillsWorkshopListResultSchema>;
export type SkillsWorkshopChangesParams = Static<typeof SkillsWorkshopChangesParamsSchema>;
export type SkillsWorkshopChangesResult = Static<typeof SkillsWorkshopChangesResultSchema>;
export type SkillsWorkshopReadParams = Static<typeof SkillsWorkshopReadParamsSchema>;
export type SkillsWorkshopReadResult = Static<typeof SkillsWorkshopReadResultSchema>;
export type SkillsWorkshopArchiveParams = Static<typeof SkillsWorkshopArchiveParamsSchema>;
export type SkillsWorkshopRestoreParams = Static<typeof SkillsWorkshopRestoreParamsSchema>;
export type SkillsWorkshopChangeResult = Static<typeof SkillsWorkshopChangeResultSchema>;
export type SkillsWorkshopUndoParams = Static<typeof SkillsWorkshopUndoParamsSchema>;
export type SkillsWorkshopUndoResult = Static<typeof SkillsWorkshopUndoResultSchema>;
export type SkillsSecurityVerdictsParams = Static<typeof SkillsSecurityVerdictsParamsSchema>;
export type SkillsSecurityVerdictsResult = Static<typeof SkillsSecurityVerdictsResultSchema>;
export type SkillsFileGetParams = Static<typeof SkillsFileGetParamsSchema>;
export type SkillsFileGetResult = Static<typeof SkillsFileGetResultSchema>;
export type SkillsSkillCardParams = Static<typeof SkillsSkillCardParamsSchema>;
export type SkillsSkillCardResult = Static<typeof SkillsSkillCardResultSchema>;
export type SkillsUploadBeginParams = Static<typeof SkillsUploadBeginParamsSchema>;
export type SkillsUploadChunkParams = Static<typeof SkillsUploadChunkParamsSchema>;
export type SkillsUploadCommitParams = Static<typeof SkillsUploadCommitParamsSchema>;
export type SkillsInstallParams = Static<typeof SkillsInstallParamsSchema>;
export type SkillsUpdateParams = Static<typeof SkillsUpdateParamsSchema>;
