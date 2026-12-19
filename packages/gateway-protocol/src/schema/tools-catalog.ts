import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export const ToolsCatalogParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  includePlugins: Type.Optional(Type.Boolean()),
});

export const ToolCatalogProfileSchema = closedObject({
  id: stringLiteralUnion(["minimal", "coding", "messaging", "full"]),
  label: NonEmptyString,
});

export const ToolCatalogEntrySchema = closedObject({
  id: NonEmptyString,
  label: NonEmptyString,
  description: Type.String(),
  source: stringLiteralUnion(["core", "plugin"]),
  pluginId: Type.Optional(NonEmptyString),
  optional: Type.Optional(Type.Boolean()),
  risk: Type.Optional(stringLiteralUnion(["low", "medium", "high"])),
  tags: Type.Optional(Type.Array(NonEmptyString)),
  fullDescription: Type.Optional(Type.String()),
  parameters: Type.Optional(
    Type.Array(
      closedObject({
        name: NonEmptyString,
        required: Type.Boolean(),
        type: Type.Optional(NonEmptyString),
        description: Type.Optional(Type.String()),
      }),
    ),
  ),
  defaultProfiles: Type.Array(ToolCatalogProfileSchema.properties.id),
});

export const ToolCatalogGroupSchema = closedObject({
  id: NonEmptyString,
  label: NonEmptyString,
  source: stringLiteralUnion(["core", "plugin"]),
  pluginId: Type.Optional(NonEmptyString),
  tools: Type.Array(ToolCatalogEntrySchema),
});

export const ToolsCatalogResultSchema = closedObject({
  agentId: NonEmptyString,
  profiles: Type.Array(ToolCatalogProfileSchema),
  groups: Type.Array(ToolCatalogGroupSchema),
});

export type ToolsCatalogParams = Static<typeof ToolsCatalogParamsSchema>;
export type ToolCatalogProfile = Static<typeof ToolCatalogProfileSchema>;
export type ToolCatalogEntry = Static<typeof ToolCatalogEntrySchema>;
export type ToolCatalogGroup = Static<typeof ToolCatalogGroupSchema>;
export type ToolsCatalogResult = Static<typeof ToolsCatalogResultSchema>;

export const ToolsEffectiveParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  sessionKey: NonEmptyString,
});

export const ToolsEffectiveEntrySchema = closedObject({
  ...Type.Pick(ToolCatalogEntrySchema, ["id", "label", "description", "pluginId", "risk", "tags"])
    .properties,
  rawDescription: Type.String(),
  source: stringLiteralUnion(["core", "plugin", "channel", "mcp"]),
  channelId: Type.Optional(NonEmptyString),
  mcpServer: Type.Optional(NonEmptyString),
  mcpToolName: Type.Optional(NonEmptyString),
  deniedBySession: Type.Optional(Type.Literal(true)),
});

export const ToolsEffectiveGroupSchema = closedObject({
  id: ToolsEffectiveEntrySchema.properties.source,
  label: NonEmptyString,
  source: ToolsEffectiveEntrySchema.properties.source,
  tools: Type.Array(ToolsEffectiveEntrySchema),
});

export const ToolsEffectiveNoticeSchema = closedObject({
  id: NonEmptyString,
  severity: stringLiteralUnion(["info", "warning"]),
  message: Type.String(),
  servers: Type.Optional(Type.Array(NonEmptyString)),
});

export const ToolAccessDiagnosticsSchema = closedObject({
  checked: stringLiteralUnion(["local-config", "live-session"]),
  profiles: Type.Array(
    closedObject({
      profile: NonEmptyString,
      source: NonEmptyString,
      active: Type.Boolean(),
    }),
  ),
  tools: Type.Array(
    closedObject({
      id: NonEmptyString,
      status: stringLiteralUnion(["allowed", "excluded", "available", "unavailable"]),
      reasons: Type.Array(
        closedObject({
          kind: stringLiteralUnion(["profile", "deny", "allowlist", "session", "runtime"]),
          label: NonEmptyString,
          source: Type.Optional(NonEmptyString),
          profile: Type.Optional(NonEmptyString),
        }),
      ),
      alsoAllowPath: Type.Optional(NonEmptyString),
    }),
  ),
});

export const ToolsEffectiveResultSchema = closedObject({
  agentId: NonEmptyString,
  profile: NonEmptyString,
  groups: Type.Array(ToolsEffectiveGroupSchema),
  policyBlockedMcpServers: Type.Optional(Type.Array(NonEmptyString)),
  notices: Type.Optional(Type.Array(ToolsEffectiveNoticeSchema)),
  toolAccess: Type.Optional(ToolAccessDiagnosticsSchema),
});

export type ToolsEffectiveParams = Static<typeof ToolsEffectiveParamsSchema>;
export type ToolsEffectiveEntry = Static<typeof ToolsEffectiveEntrySchema>;
export type ToolsEffectiveGroup = Static<typeof ToolsEffectiveGroupSchema>;
export type ToolsEffectiveNotice = Static<typeof ToolsEffectiveNoticeSchema>;
export type ToolsEffectiveResult = Static<typeof ToolsEffectiveResultSchema>;
export type ToolAccessDiagnostics = Static<typeof ToolAccessDiagnosticsSchema>;

export const ToolUsageStatusParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  sessionKey: Type.Optional(NonEmptyString),
});

export const ToolUsageImportParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  sinceDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 90 })),
  dryRun: Type.Optional(Type.Boolean()),
});

export const ToolUsageResetParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
});

export type ToolUsageStatusParams = Static<typeof ToolUsageStatusParamsSchema>;
export type ToolUsageImportParams = Static<typeof ToolUsageImportParamsSchema>;
export type ToolUsageResetParams = Static<typeof ToolUsageResetParamsSchema>;
