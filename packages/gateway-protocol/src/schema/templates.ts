import type { Static } from "typebox";
import { Type } from "typebox";
import {
  MAX_TEMPLATE_INLINE_PERSONALITY_BYTES,
  MAX_TEMPLATE_UPLOAD_BASE64_LENGTH,
} from "../template-source-limits.js";
import { closedObject } from "./closed-object.js";
import { ErrorShapeSchema } from "./error-shape.js";
import { PluginDeclaredSurfaceSchema, PluginOperatorGrantsSchema } from "./plugins.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

const TemplatePackageName = Type.String({
  pattern: "^(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$",
});
const TemplateArtifactIntegrity = Type.String({ pattern: "^sha256-[A-Za-z0-9+/]{43}=$" });
const TemplateBundledDigest = Type.String({ pattern: "^sha256:[a-f0-9]{64}$" });
export const TemplateCatalogCoordinateSchema = closedObject({
  packageName: TemplatePackageName,
  version: NonEmptyString,
});

export const TemplatesCatalogSearchParamsSchema = closedObject({
  overview: Type.Optional(Type.Boolean()),
  includeCategoryEntries: Type.Optional(Type.Boolean()),
  query: Type.Optional(Type.String({ maxLength: 200 })),
  category: Type.Optional(Type.String({ maxLength: 40 })),
  featured: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

export const TemplatesCatalogEntrySchema = closedObject({
  packageName: TemplatePackageName,
  displayName: NonEmptyString,
  iconUrl: Type.Optional(NonEmptyString),
  summary: Type.Optional(Type.String()),
  latestVersion: Type.Optional(NonEmptyString),
  channel: Type.Union([Type.Literal("official"), Type.Literal("community")]),
  official: Type.Boolean(),
  ownerHandle: Type.Optional(NonEmptyString),
  downloads: Type.Number({ minimum: 0 }),
  installs: Type.Number({ minimum: 0 }),
  featuredAt: Type.Optional(Type.Number({ minimum: 0 })),
  updatedAtMs: Type.Number({ minimum: 0 }),
});

export const TemplatesCatalogSearchResultSchema = closedObject({
  entries: Type.Array(TemplatesCatalogEntrySchema),
  overview: Type.Optional(
    closedObject({
      featured: Type.Array(TemplatesCatalogEntrySchema),
      sections: Type.Array(
        closedObject({
          category: NonEmptyString,
          entries: Type.Array(TemplatesCatalogEntrySchema),
          additionalEntries: Type.Optional(Type.Array(TemplatesCatalogEntrySchema)),
        }),
      ),
    }),
  ),
});

const TemplateIntervalScheduleSchema = closedObject({ everyMs: Type.Integer({ minimum: 1 }) });
const catalogAutomationFields = {
  name: NonEmptyString,
  enabled: Type.Boolean(),
  message: NonEmptyString,
};

const TemplatesCatalogContentsSchema = closedObject({
  personalityMarkdown: Type.Optional(
    Type.String({ maxLength: MAX_TEMPLATE_INLINE_PERSONALITY_BYTES }),
  ),
  instructions: Type.Array(
    closedObject({
      name: NonEmptyString,
      source: NonEmptyString,
      excerpt: Type.Optional(Type.String()),
    }),
  ),
  skills: Type.Array(
    Type.Union([
      closedObject({
        name: NonEmptyString,
        source: Type.Literal("clawhub"),
        ref: TemplatePackageName,
        version: NonEmptyString,
        excerpt: Type.Optional(Type.String()),
      }),
      closedObject({
        name: NonEmptyString,
        source: Type.Literal("bundled"),
        path: NonEmptyString,
        excerpt: Type.Optional(Type.String()),
      }),
    ]),
  ),
  integrations: Type.Array(
    Type.Union([
      closedObject({
        name: NonEmptyString,
        kind: Type.Literal("plugin"),
        source: Type.Literal("clawhub"),
        ref: TemplatePackageName,
        version: NonEmptyString,
      }),
      closedObject({ name: NonEmptyString, kind: Type.Literal("mcpServer") }),
      closedObject({
        name: NonEmptyString,
        kind: Type.Literal("plugin"),
        source: Type.Literal("bundled"),
        path: NonEmptyString,
      }),
    ]),
  ),
  automations: Type.Array(
    Type.Union([
      closedObject({
        ...catalogAutomationFields,
        schedule: NonEmptyString,
        timezone: NonEmptyString,
      }),
      closedObject({ ...catalogAutomationFields, schedule: TemplateIntervalScheduleSchema }),
    ]),
  ),
});

export const TemplatesCatalogDetailParamsSchema = closedObject({
  packageName: TemplatePackageName,
  version: Type.Optional(NonEmptyString),
});
export const TemplatesCatalogDetailSchema = closedObject({
  ...TemplatesCatalogEntrySchema.properties,
  version: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  agentName: Type.Optional(NonEmptyString),
  agentDescription: Type.Optional(Type.String()),
  workspaceFiles: Type.Integer({ minimum: 0 }),
  skills: Type.Integer({ minimum: 0 }),
  plugins: Type.Integer({ minimum: 0 }),
  mcpServers: Type.Integer({ minimum: 0 }),
  scheduledJobs: Type.Integer({ minimum: 0 }),
  contents: Type.Optional(TemplatesCatalogContentsSchema),
  createdAtMs: Type.Optional(Type.Number({ minimum: 0 })),
  categories: Type.Optional(Type.Array(NonEmptyString)),
  /** The exact release's ClawHub audit; absent when no report describes this release. */
  security: Type.Optional(
    closedObject({
      verdict: Type.Optional(NonEmptyString),
      auditUrl: NonEmptyString,
    }),
  ),
});
export const TemplatesCatalogDetailResultSchema = closedObject({
  detail: TemplatesCatalogDetailSchema,
});
export const TemplatesCatalogPreviewParamsSchema = closedObject({
  ...TemplateCatalogCoordinateSchema.properties,
  kind: stringLiteralUnion(["instruction", "skill"]),
  name: NonEmptyString,
});
export const TemplatesCatalogPreviewResultSchema = closedObject({
  preview: closedObject({
    kind: stringLiteralUnion(["instruction", "skill"]),
    name: NonEmptyString,
    content: Type.String(),
  }),
});

export const TemplatesStatusParamsSchema = closedObject({
  target: Type.Optional(NonEmptyString),
});

export const TemplateResourceStatusSchema = closedObject({
  kind: stringLiteralUnion([
    "agent",
    "workspace-file",
    "skill",
    "plugin",
    "mcp-server",
    "cron-job",
  ]),
  id: NonEmptyString,
  state: NonEmptyString,
  reason: Type.Optional(NonEmptyString),
  relationship: Type.Optional(stringLiteralUnion(["managed", "referenced"])),
  origin: Type.Optional(stringLiteralUnion(["template-introduced", "pre-existing"])),
  independentOwner: Type.Optional(Type.Boolean()),
});

export const TemplateStatusEntrySchema = closedObject({
  agentId: NonEmptyString,
  name: NonEmptyString,
  version: NonEmptyString,
  sourceKind: stringLiteralUnion(["package", "development"]),
  status: stringLiteralUnion([
    "pending",
    "workspace_ready",
    "config_committed",
    "complete",
    "partial",
  ]),
  agentState: stringLiteralUnion(["present", "modified", "missing"]),
  bootstrapState: stringLiteralUnion([
    "pending",
    "complete",
    "missing",
    "modified",
    "unsafe",
    "unknown",
  ]),
  orphaned: Type.Boolean(),
  addedAtMs: Type.Integer({ minimum: 0 }),
  updatedAtMs: Type.Integer({ minimum: 0 }),
  resources: Type.Array(TemplateResourceStatusSchema),
});

export const TemplatesStatusResultSchema = closedObject({
  schemaVersion: Type.Literal("openclaw.templatesGatewayStatus.v1"),
  records: Type.Array(TemplateStatusEntrySchema),
  summary: closedObject({
    templates: Type.Integer({ minimum: 0 }),
    healthy: Type.Integer({ minimum: 0 }),
    attention: Type.Integer({ minimum: 0 }),
    managed: Type.Integer({ minimum: 0 }),
    referenced: Type.Integer({ minimum: 0 }),
  }),
});

export const TemplatePluginGrantsByIdSchema = Type.Record(
  NonEmptyString,
  PluginOperatorGrantsSchema,
);

const TemplatePluginReviewProperties = {
  actionId: NonEmptyString,
  pluginId: NonEmptyString,
  ownerAction: stringLiteralUnion(["install", "reuse"]),
  declaredCapabilities: PluginDeclaredSurfaceSchema,
  capabilityGrants: PluginOperatorGrantsSchema,
  capabilityGrantsByPluginId: TemplatePluginGrantsByIdSchema,
  reviewToken: NonEmptyString,
  riskWarning: Type.Optional(NonEmptyString),
};

export const TemplatePluginReviewSchema = Type.Union([
  closedObject({
    ...TemplatePluginReviewProperties,
    source: Type.Literal("clawhub"),
    ref: NonEmptyString,
    version: NonEmptyString,
    integrity: TemplateArtifactIntegrity,
  }),
  closedObject({
    ...TemplatePluginReviewProperties,
    source: Type.Literal("bundled"),
    path: NonEmptyString,
    digest: TemplateBundledDigest,
  }),
]);

export const TemplatePluginAcknowledgementSchema = closedObject({
  actionId: NonEmptyString,
  pluginId: NonEmptyString,
  reviewToken: NonEmptyString,
  capabilityGrants: PluginOperatorGrantsSchema,
  capabilityGrantsByPluginId: TemplatePluginGrantsByIdSchema,
  acknowledgeRiskWarning: Type.Optional(Type.Literal(true)),
});

export const TemplateSkillReviewSchema = Type.Union([
  closedObject({
    actionId: NonEmptyString,
    source: Type.Literal("clawhub"),
    ref: NonEmptyString,
    version: NonEmptyString,
    integrity: NonEmptyString,
    riskWarning: NonEmptyString,
    reviewToken: NonEmptyString,
  }),
  closedObject({
    actionId: NonEmptyString,
    source: Type.Literal("bundled"),
    path: NonEmptyString,
    name: NonEmptyString,
    digest: TemplateBundledDigest,
    riskWarning: NonEmptyString,
    reviewToken: NonEmptyString,
  }),
]);

export const TemplateSkillAcknowledgementSchema = Type.Union([
  closedObject({
    actionId: NonEmptyString,
    source: Type.Literal("clawhub"),
    ref: NonEmptyString,
    reviewToken: NonEmptyString,
    acknowledgeRiskWarning: Type.Literal(true),
  }),
  closedObject({
    actionId: NonEmptyString,
    source: Type.Literal("bundled"),
    path: NonEmptyString,
    digest: TemplateBundledDigest,
    reviewToken: NonEmptyString,
    acknowledgeRiskWarning: Type.Literal(true),
  }),
]);

export const TemplatesAddPlanParamsSchema = closedObject({
  source: Type.Union([
    TemplateCatalogCoordinateSchema,
    closedObject({ kind: Type.Literal("local"), path: NonEmptyString }),
    closedObject({
      kind: Type.Literal("upload"),
      archiveBase64: Type.String({ minLength: 4, maxLength: MAX_TEMPLATE_UPLOAD_BASE64_LENGTH }),
    }),
  ]),
  agentId: Type.Optional(NonEmptyString),
});

export const TemplatesAddReviewedApplyParamsSchema = closedObject({
  source: Type.Union([
    TemplateCatalogCoordinateSchema,
    closedObject({ kind: Type.Literal("local"), path: NonEmptyString }),
    closedObject({
      kind: Type.Literal("upload"),
      archiveBase64: Type.String({ minLength: 4, maxLength: MAX_TEMPLATE_UPLOAD_BASE64_LENGTH }),
    }),
  ]),
  agentId: Type.Optional(NonEmptyString),
  planIntegrity: Type.Optional(NonEmptyString),
  acknowledgeClawHubRisk: Type.Optional(Type.Boolean()),
  acknowledgeCapabilities: Type.Optional(Type.Array(TemplatePluginAcknowledgementSchema)),
  acknowledgeSkillWarnings: Type.Optional(Type.Array(TemplateSkillAcknowledgementSchema)),
});

export const TemplatesAddApplyParamsSchema = Type.Union([
  TemplatesAddReviewedApplyParamsSchema,
  // Chat-based Add has no reviewed plan: the Gateway creates the agent and the
  // agent's own conversation continues setup. agentId is the preferred id; the
  // Gateway answers with the unused id it chose.
  closedObject({
    mode: Type.Literal("chat"),
    source: TemplateCatalogCoordinateSchema,
    agentId: NonEmptyString,
    // Retry targets this admitted agent, even if the setup receipt was consumed.
    resume: Type.Optional(Type.Literal(true)),
    acknowledgeClawHubRisk: Type.Optional(Type.Boolean()),
  }),
]);

export const TemplatesAddStatusParamsSchema = closedObject({
  requestId: NonEmptyString,
  agentId: NonEmptyString,
});

export const TemplatesAddApplyResultSchema = closedObject({
  agentId: NonEmptyString,
  workspace: Type.Optional(NonEmptyString),
  // Operation receipts, not inferred from the proposed plan. Absent on early failure.
  outcomes: Type.Optional(
    closedObject({
      packages: Type.Array(
        closedObject({
          kind: NonEmptyString,
          id: NonEmptyString,
          status: NonEmptyString,
          relationship: NonEmptyString,
          origin: NonEmptyString,
        }),
      ),
      mcpServers: Type.Array(
        closedObject({
          name: NonEmptyString,
          status: NonEmptyString,
          relationship: NonEmptyString,
          origin: NonEmptyString,
        }),
      ),
      automations: Type.Array(
        closedObject({
          declarationId: NonEmptyString,
          schedulerJobId: Type.Optional(NonEmptyString),
          status: NonEmptyString,
          enabled: Type.Optional(Type.Boolean()),
        }),
      ),
    }),
  ),
  status: stringLiteralUnion(["complete", "partial"]),
  agentRetained: Type.Optional(Type.Literal(true)),
  initializationPending: Type.Optional(Type.Literal(true)),
  sessionKey: Type.Optional(NonEmptyString),
  readiness: closedObject({
    ready: Type.Boolean(),
    requirements: Type.Array(closedObject({ kind: NonEmptyString, owner: NonEmptyString })),
  }),
  error: Type.Optional(closedObject({ code: NonEmptyString, message: NonEmptyString })),
});

export const TemplatesAddStatusResultSchema = Type.Union([
  closedObject({ status: Type.Literal("unknown") }),
  closedObject({ status: Type.Literal("running") }),
  closedObject({ status: Type.Literal("settled"), result: TemplatesAddApplyResultSchema }),
  closedObject({ status: Type.Literal("rejected"), error: ErrorShapeSchema }),
]);

export const TemplatesUpdatePlanParamsSchema = closedObject({
  agentId: NonEmptyString,
  source: TemplateCatalogCoordinateSchema,
});

export const TemplatesUpdateApplyParamsSchema = closedObject({
  agentId: NonEmptyString,
  source: TemplateCatalogCoordinateSchema,
  planIntegrity: NonEmptyString,
  acknowledgeClawHubRisk: Type.Optional(Type.Boolean()),
  acknowledgeCapabilities: Type.Optional(Type.Array(TemplatePluginAcknowledgementSchema)),
  acknowledgeSkillWarnings: Type.Optional(Type.Array(TemplateSkillAcknowledgementSchema)),
});

export const TemplatesRemovePlanParamsSchema = closedObject({ agentId: NonEmptyString });
export const TemplatesRemoveApplyParamsSchema = closedObject({
  agentId: NonEmptyString,
  planIntegrity: NonEmptyString,
});

const TemplateMemorySourceSchema = stringLiteralUnion(["memory", "sessions"]);

const TemplateConfiguredAccessSnapshotSchema = closedObject({
  tools: closedObject({
    allowed: Type.Array(NonEmptyString),
    excluded: Type.Array(NonEmptyString),
    explicitAllow: Type.Array(NonEmptyString),
    explicitDeny: Type.Array(NonEmptyString),
  }),
  sandbox: closedObject({
    mode: stringLiteralUnion(["off", "non-main", "all"]),
    scope: stringLiteralUnion(["session", "agent", "shared"]),
    workspaceAccess: stringLiteralUnion(["none", "ro", "rw"]),
    backend: stringLiteralUnion(["docker", "ssh", "other"]),
  }),
  filesystem: closedObject({ workspaceOnly: Type.Boolean() }),
  heartbeat: closedObject({
    enabled: Type.Boolean(),
    intervalMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    activeHours: Type.Optional(
      closedObject({
        start: Type.Optional(NonEmptyString),
        end: Type.Optional(NonEmptyString),
        timezone: Type.Optional(NonEmptyString),
      }),
    ),
    isolatedSession: Type.Optional(Type.Boolean()),
  }),
  memorySearch: Type.Union([
    closedObject({ state: Type.Literal("disabled") }),
    closedObject({ state: Type.Literal("unresolved") }),
    closedObject({
      state: Type.Literal("configured"),
      rememberAcrossConversations: Type.Boolean(),
      sessionMemory: Type.Boolean(),
      indexedSources: Type.Array(TemplateMemorySourceSchema),
      searchSources: Type.Array(TemplateMemorySourceSchema),
      extraPathCount: Type.Integer({ minimum: 0 }),
    }),
  ]),
  subagentTargets: closedObject({
    allowedAgentIds: Type.Array(NonEmptyString),
    allowAnyConfiguredAgent: Type.Boolean(),
    implicitSelfAllowed: Type.Boolean(),
    requireAgentId: Type.Boolean(),
  }),
});

export const TemplateConfiguredAccessSchema = closedObject({
  coverage: Type.Literal("configuration-only"),
  current: Type.Optional(TemplateConfiguredAccessSnapshotSchema),
  desired: Type.Optional(TemplateConfiguredAccessSnapshotSchema),
  unresolved: Type.Array(
    stringLiteralUnion([
      "runtime-tools",
      "sandbox-runtime",
      "memory-runtime",
      "subagent-runtime",
      "scheduler-runtime",
    ]),
  ),
});

const TemplateScheduledDeclarationSchema = closedObject({
  enabled: Type.Boolean(),
  schedule: Type.Union([
    closedObject({ cron: NonEmptyString, timezone: NonEmptyString }),
    TemplateIntervalScheduleSchema,
  ]),
  session: stringLiteralUnion(["main", "isolated"]),
  delivery: stringLiteralUnion(["none", "last-channel", "owner"]),
  messageDigest: NonEmptyString,
});

const TemplateProposedScheduledDeclarationSchema = closedObject({
  ...TemplateScheduledDeclarationSchema.properties,
  message: NonEmptyString,
});

export const TemplateScheduledJobsSchema = closedObject({
  coverage: Type.Literal("package-declarations"),
  jobs: Type.Array(
    closedObject({
      id: NonEmptyString,
      action: NonEmptyString,
      blocked: Type.Boolean(),
      current: Type.Optional(TemplateScheduledDeclarationSchema),
      proposed: Type.Optional(TemplateProposedScheduledDeclarationSchema),
    }),
  ),
});

const TemplateOwnershipEffectSchema = closedObject({
  relationship: stringLiteralUnion(["managed", "referenced"]),
  origin: stringLiteralUnion(["template-introduced", "pre-existing"]),
  independentOwner: Type.Boolean(),
  affectedTemplateCount: Type.Integer({ minimum: 0 }),
});

const TemplateSkillArtifactSchema = Type.Union([
  closedObject({
    source: Type.Literal("clawhub"),
    ref: NonEmptyString,
    version: NonEmptyString,
    integrity: TemplateArtifactIntegrity,
  }),
  closedObject({
    source: Type.Literal("bundled"),
    path: NonEmptyString,
    name: NonEmptyString,
    digest: TemplateBundledDigest,
  }),
]);

const TemplateMcpDeclarationSchema = closedObject({
  transport: stringLiteralUnion(["stdio", "sse", "streamable-http"]),
  command: Type.Optional(NonEmptyString),
  arguments: Type.Optional(Type.Array(NonEmptyString)),
  url: Type.Optional(NonEmptyString),
  urlDigest: Type.Optional(NonEmptyString),
  queryParameterNames: Type.Optional(Type.Array(NonEmptyString)),
  environment: Type.Optional(
    Type.Array(closedObject({ name: NonEmptyString, sourceName: NonEmptyString })),
  ),
  authentication: stringLiteralUnion(["none", "oauth"]),
  toolFilter: Type.Optional(
    closedObject({
      include: Type.Optional(Type.Array(NonEmptyString)),
      exclude: Type.Optional(Type.Array(NonEmptyString)),
    }),
  ),
  timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
  connectTimeout: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
});

export const TemplateActionEffectSchema = Type.Union([
  closedObject({
    type: Type.Literal("workspace-file"),
    destination: NonEmptyString,
    source: Type.Optional(NonEmptyString),
    currentDigest: Type.Optional(NonEmptyString),
    desiredDigest: Type.Optional(NonEmptyString),
    currentPresent: Type.Optional(Type.Boolean()),
  }),
  closedObject({
    type: Type.Literal("mcp-server"),
    currentDigest: Type.Optional(NonEmptyString),
    desiredDigest: Type.Optional(NonEmptyString),
    proposed: Type.Optional(TemplateMcpDeclarationSchema),
    ownership: Type.Optional(TemplateOwnershipEffectSchema),
  }),
  closedObject({
    type: Type.Literal("ownership"),
    ...TemplateOwnershipEffectSchema.properties,
  }),
  closedObject({
    type: Type.Literal("skill-package"),
    current: Type.Optional(TemplateSkillArtifactSchema),
    desired: Type.Optional(TemplateSkillArtifactSchema),
    ownership: Type.Optional(TemplateOwnershipEffectSchema),
  }),
]);

export const TemplateManifestDisclosureSchema = closedObject({
  source: closedObject({
    packageName: TemplatePackageName,
    version: NonEmptyString,
    integrity: Type.String({ pattern: "^sha256:[a-f0-9]{64}$" }),
    byteLength: Type.Integer({ minimum: 1 }),
  }),
  manifestJson: NonEmptyString,
});

export const TemplateLifecyclePlanResultSchema = closedObject({
  schemaVersion: Type.Literal("openclaw.templatesGatewayPlan.v1"),
  operation: stringLiteralUnion(["add", "update", "remove"]),
  planIntegrity: NonEmptyString,
  target: closedObject({
    agentId: Type.Optional(NonEmptyString),
    workspace: Type.Optional(NonEmptyString),
    name: Type.Optional(NonEmptyString),
    currentVersion: Type.Optional(NonEmptyString),
    targetVersion: Type.Optional(NonEmptyString),
  }),
  actions: Type.Array(
    closedObject({
      kind: NonEmptyString,
      id: NonEmptyString,
      action: NonEmptyString,
      blocked: Type.Boolean(),
      reason: Type.Optional(NonEmptyString),
      effect: Type.Optional(TemplateActionEffectSchema),
    }),
  ),
  capabilities: Type.Array(
    closedObject({
      kind: NonEmptyString,
      id: NonEmptyString,
      action: NonEmptyString,
      reason: NonEmptyString,
    }),
  ),
  pluginReviews: Type.Array(TemplatePluginReviewSchema),
  skillReviews: Type.Array(TemplateSkillReviewSchema),
  blockers: Type.Array(
    closedObject({
      code: NonEmptyString,
      path: NonEmptyString,
      message: NonEmptyString,
    }),
  ),
  trustWarning: Type.Optional(NonEmptyString),
  manifestDisclosure: Type.Optional(TemplateManifestDisclosureSchema),
  // Local-source review text read from the same verified archive as this plan.
  reviewFiles: Type.Optional(
    Type.Array(
      closedObject({
        path: NonEmptyString,
        content: Type.Optional(Type.String()),
        workspacePaths: Type.Optional(Type.Array(NonEmptyString)),
      }),
    ),
  ),
  riskAcknowledgementRequired: Type.Boolean(),
  configuredAccess: Type.Optional(TemplateConfiguredAccessSchema),
  scheduledJobs: Type.Optional(TemplateScheduledJobsSchema),
  readiness: Type.Optional(
    closedObject({
      ready: Type.Boolean(),
      requirements: Type.Array(
        closedObject({
          kind: stringLiteralUnion(["environment", "oauth", "plugin-setup"]),
          owner: NonEmptyString,
        }),
      ),
    }),
  ),
});

export type TemplatesCatalogSearchParams = Static<typeof TemplatesCatalogSearchParamsSchema>;
export type TemplatesCatalogEntry = Static<typeof TemplatesCatalogEntrySchema>;
export type TemplatesCatalogSearchResult = Static<typeof TemplatesCatalogSearchResultSchema>;
export type TemplatesCatalogDetailParams = Static<typeof TemplatesCatalogDetailParamsSchema>;
export type TemplatesCatalogDetailResult = Static<typeof TemplatesCatalogDetailResultSchema>;
export type TemplatesCatalogPreviewParams = Static<typeof TemplatesCatalogPreviewParamsSchema>;
export type TemplatesCatalogPreviewResult = Static<typeof TemplatesCatalogPreviewResultSchema>;
export type TemplatesStatusParams = Static<typeof TemplatesStatusParamsSchema>;
export type TemplateResourceStatus = Static<typeof TemplateResourceStatusSchema>;
export type TemplateStatusEntry = Static<typeof TemplateStatusEntrySchema>;
export type TemplatesStatusResult = Static<typeof TemplatesStatusResultSchema>;
export type TemplatesAddApplyResult = Static<typeof TemplatesAddApplyResultSchema>;
export type TemplatesAddStatusResult = Static<typeof TemplatesAddStatusResultSchema>;
export type TemplatesAddStatusParams = Static<typeof TemplatesAddStatusParamsSchema>;
export type TemplatesAddApplyParams = Static<typeof TemplatesAddApplyParamsSchema>;
export type TemplatesAddReviewedApplyParams = Static<typeof TemplatesAddReviewedApplyParamsSchema>;
export type TemplatesAddPlanParams = Static<typeof TemplatesAddPlanParamsSchema>;
export type TemplatesUpdatePlanParams = Static<typeof TemplatesUpdatePlanParamsSchema>;
export type TemplatesUpdateApplyParams = Static<typeof TemplatesUpdateApplyParamsSchema>;
export type TemplatesRemovePlanParams = Static<typeof TemplatesRemovePlanParamsSchema>;
export type TemplatesRemoveApplyParams = Static<typeof TemplatesRemoveApplyParamsSchema>;
export type TemplatePluginReview = Static<typeof TemplatePluginReviewSchema>;
export type TemplatePluginAcknowledgement = Static<typeof TemplatePluginAcknowledgementSchema>;
export type TemplateSkillReview = Static<typeof TemplateSkillReviewSchema>;
export type TemplateSkillAcknowledgement = Static<typeof TemplateSkillAcknowledgementSchema>;
export type TemplateConfiguredAccess = Static<typeof TemplateConfiguredAccessSchema>;
export type TemplateScheduledJobs = Static<typeof TemplateScheduledJobsSchema>;
export type TemplateActionEffect = Static<typeof TemplateActionEffectSchema>;
export type TemplateManifestDisclosure = Static<typeof TemplateManifestDisclosureSchema>;
export type TemplateLifecyclePlanResult = Static<typeof TemplateLifecyclePlanResultSchema>;
