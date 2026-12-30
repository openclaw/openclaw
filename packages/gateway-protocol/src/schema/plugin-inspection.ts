import { Type, type TSchema } from "typebox";
import { closedObject } from "./closed-object.js";
import type { PluginDeclaredSurfaceGroup } from "./plugin-declared-surface-groups.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export const PluginHookGrantSchema = closedObject({
  effective: Type.Boolean(),
  configured: Type.Optional(Type.Boolean()),
});

export const PluginInspectSourceSchema = closedObject({
  kind: stringLiteralUnion([
    "bundled",
    "clawhub",
    "npm",
    "git",
    "path",
    "archive",
    "marketplace",
    "official-catalog",
  ]),
  spec: Type.Optional(NonEmptyString),
  packageName: Type.Optional(NonEmptyString),
  integrity: Type.Optional(NonEmptyString),
  integrityKind: Type.Optional(stringLiteralUnion(["ssri", "sha256", "git-commit"])),
});

export const PluginDeclaredSurfaceSchema = closedObject({
  channels: Type.Array(NonEmptyString),
  providers: Type.Array(NonEmptyString),
  tools: Type.Array(NonEmptyString),
  contracts: Type.Array(NonEmptyString),
  hooks: Type.Array(NonEmptyString),
  mcpServers: Type.Array(NonEmptyString),
  cliCommands: Type.Array(NonEmptyString),
  cliBackends: Type.Array(NonEmptyString),
  skills: Type.Array(NonEmptyString),
  dangerousConfigFlags: Type.Array(NonEmptyString),
} satisfies Record<PluginDeclaredSurfaceGroup, TSchema>);

export const PluginOperatorGrantsSchema = closedObject({
  hooks: closedObject({
    allowPromptInjection: PluginHookGrantSchema,
    allowConversationAccess: PluginHookGrantSchema,
  }),
  llm: Type.Optional(
    closedObject({
      allowModelOverride: Type.Optional(Type.Boolean()),
      allowedModels: Type.Optional(Type.Array(NonEmptyString)),
      allowedCompletionModels: Type.Optional(Type.Array(NonEmptyString)),
      allowAuthProfileOverride: Type.Optional(Type.Boolean()),
      allowAgentIdOverride: Type.Optional(Type.Boolean()),
    }),
  ),
  subagent: Type.Optional(
    closedObject({
      allowModelOverride: Type.Optional(Type.Boolean()),
      allowedModels: Type.Optional(Type.Array(NonEmptyString)),
    }),
  ),
});

export const PluginInstallTrustSchema = closedObject({
  disposition: stringLiteralUnion(["clean", "review-recommended", "review-required", "blocked"]),
  reasons: Type.Optional(Type.Array(Type.String())),
  checkedAt: Type.Optional(NonEmptyString),
  acknowledgedAt: Type.Optional(NonEmptyString),
  pending: Type.Optional(Type.Boolean()),
  stale: Type.Optional(Type.Boolean()),
});

export const PluginInstalledComponentsSchema = closedObject({
  mapped: Type.Array(NonEmptyString),
  skills: Type.Array(NonEmptyString),
  skillDetails: Type.Optional(
    Type.Array(
      closedObject({
        name: NonEmptyString,
        description: Type.Optional(Type.String()),
      }),
    ),
  ),
  mcpServers: Type.Array(NonEmptyString),
  commands: Type.Array(NonEmptyString),
  hooks: Type.Array(NonEmptyString),
  lspServers: Type.Array(NonEmptyString),
  unavailable: closedObject({
    capabilities: Type.Array(NonEmptyString),
    mcpServers: Type.Array(NonEmptyString),
    lspServers: Type.Array(NonEmptyString),
  }),
});

export const PluginDecisionProviderStatusSchema = closedObject({
  providerId: NonEmptyString,
  pluginId: NonEmptyString,
  configured: Type.Boolean(),
  credentialReady: Type.Optional(Type.Boolean()),
  callable: Type.Boolean(),
  runtimeGeneration: NonEmptyString,
  recentSuccessAt: Type.Optional(Type.Integer({ minimum: 0 })),
  activeRequests: Type.Integer({ minimum: 0 }),
  successCount: Type.Integer({ minimum: 0 }),
  totalLatencyMs: Type.Number({ minimum: 0 }),
  usage: closedObject({
    inputTokens: Type.Number({ minimum: 0 }),
    outputTokens: Type.Number({ minimum: 0 }),
  }),
  reasons: Type.Partial(
    closedObject({
      "credentials-unavailable": Type.Integer({ minimum: 0 }),
      authentication: Type.Integer({ minimum: 0 }),
      "rate-limited": Type.Integer({ minimum: 0 }),
      transport: Type.Integer({ minimum: 0 }),
      "unsupported-input": Type.Integer({ minimum: 0 }),
      "invalid-response": Type.Integer({ minimum: 0 }),
      disabled: Type.Integer({ minimum: 0 }),
      "not-configured": Type.Integer({ minimum: 0 }),
      retiring: Type.Integer({ minimum: 0 }),
      overloaded: Type.Integer({ minimum: 0 }),
      "circuit-open": Type.Integer({ minimum: 0 }),
      deadline: Type.Integer({ minimum: 0 }),
    }),
    { additionalProperties: false },
  ),
});
