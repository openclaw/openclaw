import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";
import { ExternalSupervisorGuidanceSchema, UpdateRunRecordSchema } from "./update-runs.js";

const ConfigSchemaLookupPathString = Type.String({
  minLength: 1,
  maxLength: 1024,
  pattern: "^[A-Za-z0-9_./\\[\\]\\-*]+$",
});

const ConfigDeliveryContextSchema = closedObject({
  channel: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
  accountId: Type.Optional(Type.String()),
  threadId: Type.Optional(Type.Union([Type.String(), Type.Number()])),
});

export const ConfigGetParamsSchema = closedObject({});

export const ConfigSetParamsSchema = closedObject({
  raw: NonEmptyString,
  baseHash: Type.Optional(NonEmptyString),
});

const ConfigApplyLikeParamProperties = {
  raw: NonEmptyString,
  baseHash: Type.Optional(NonEmptyString),
  sessionKey: Type.Optional(Type.String()),
  deliveryContext: Type.Optional(ConfigDeliveryContextSchema),
  note: Type.Optional(Type.String()),
  restartDelayMs: Type.Optional(Type.Integer({ minimum: 0 })),
} as const;

export const ConfigApplyParamsSchema = closedObject(ConfigApplyLikeParamProperties);
export const ConfigPatchParamsSchema = closedObject({
  ...ConfigApplyLikeParamProperties,
  replacePaths: Type.Optional(Type.Array(NonEmptyString, { maxItems: 256 })),
  response: Type.Optional(Type.Literal("summary")),
});

export const ConfigSchemaParamsSchema = closedObject({});

export const ConfigSchemaLookupParamsSchema = closedObject({
  path: ConfigSchemaLookupPathString,
});

export const UpdateStatusParamsSchema = closedObject({
  includeSupervisorGuidance: Type.Optional(Type.Boolean()),
  refreshCheckout: Type.Optional(Type.Boolean()),
});

const UpdateCommitSchema = closedObject({
  sha: NonEmptyString,
  subject: Type.String({ maxLength: 120 }),
});

export const UpdateAvailableSchema = closedObject({
  currentVersion: NonEmptyString,
  latestVersion: NonEmptyString,
  channel: NonEmptyString,
  currentSha: Type.Optional(NonEmptyString),
  upstreamRef: Type.Optional(NonEmptyString),
  upstreamSha: Type.Optional(NonEmptyString),
  repositoryUrl: Type.Optional(NonEmptyString),
  commitsBehind: Type.Optional(Type.Integer({ minimum: 0 })),
  commits: Type.Optional(Type.Array(UpdateCommitSchema, { maxItems: 5 })),
});

const GitInstallMetadataProperties = {
  currentSha: Type.Optional(NonEmptyString),
  upstreamSha: Type.Optional(NonEmptyString),
  repositoryUrl: Type.Optional(NonEmptyString),
  commitAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
  installedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
} as const;

const GitUpdateStatusSchema = Type.Union([
  closedObject({ ...GitInstallMetadataProperties, status: Type.Literal("current") }),
  closedObject({
    ...GitInstallMetadataProperties,
    status: Type.Literal("behind"),
    commitsBehind: Type.Integer({ minimum: 1 }),
  }),
  closedObject({
    ...GitInstallMetadataProperties,
    status: Type.Literal("ahead"),
    commitsAhead: Type.Integer({ minimum: 1 }),
  }),
  closedObject({
    ...GitInstallMetadataProperties,
    status: Type.Literal("diverged"),
    commitsAhead: Type.Integer({ minimum: 1 }),
    commitsBehind: Type.Integer({ minimum: 1 }),
  }),
  closedObject({
    ...GitInstallMetadataProperties,
    status: Type.Literal("unavailable"),
    reason: stringLiteralUnion([
      "fetch-failed",
      "no-upstream",
      "no-upstream-sha",
      "comparison-failed",
      "git-unavailable",
    ]),
  }),
]);

const ImmutableGenerationSha = Type.String({ pattern: "^[a-f0-9]{40}$" });
const ImmutableOperationId = Type.String({ format: "uuid" });

const UpdateImmutableInstallSchema = closedObject({
  root: NonEmptyString,
  currentSha: ImmutableGenerationSha,
  currentPath: NonEmptyString,
  activationEnabled: Type.Optional(Type.Boolean()),
  releaseRetention: Type.Optional(
    closedObject({
      version: Type.Literal(1),
      mode: Type.Literal("inspect"),
      keepVerifiedGenerations: Type.Literal(3),
      pins: Type.Array(closedObject({ sha: ImmutableGenerationSha, identity: NonEmptyString })),
      generations: Type.Array(
        closedObject({
          sha: ImmutableGenerationSha,
          path: NonEmptyString,
          identity: NonEmptyString,
          buildDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
          publishedRevision: Type.Integer({ minimum: 0 }),
          verifiedRevision: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
        }),
      ),
    }),
  ),
  activation: Type.Optional(
    closedObject({
      operationId: ImmutableOperationId,
      phase: stringLiteralUnion([
        "prepared",
        "draining",
        "stopping",
        "stopped",
        "publishing",
        "starting",
        "verifying",
        "rollback-stopping",
        "rollback-publishing",
        "rollback-starting",
        "rolled-back",
        "recovery-required",
      ]),
      previousSha: ImmutableGenerationSha,
      candidateSha: ImmutableGenerationSha,
      failure: Type.Optional(NonEmptyString),
      recoveryCommand: Type.Optional(NonEmptyString),
    }),
  ),
  lastActivation: Type.Optional(
    closedObject({
      operationId: ImmutableOperationId,
      outcome: stringLiteralUnion(["succeeded", "rolled-back"]),
      selectedSha: ImmutableGenerationSha,
      verifiedAtMs: Type.Integer({ minimum: 0 }),
      gateway: Type.Optional(
        closedObject({
          pid: Type.Integer({ minimum: 1 }),
          bootId: NonEmptyString,
          version: NonEmptyString,
          buildId: NonEmptyString,
        }),
      ),
    }),
  ),
  prepared: Type.Optional(
    closedObject({
      sha: ImmutableGenerationSha,
      path: NonEmptyString,
      buildDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
      preparedAtMs: Type.Integer({ minimum: 0 }),
    }),
  ),
});

const UpdateHostInstallSchema = closedObject({
  kind: Type.Literal("host"),
  owner: Type.Optional(
    closedObject({
      schemaVersion: Type.Literal(1),
      owner: stringLiteralUnion([
        "macos-app",
        "desktop-app",
        "container-image",
        "immutable-deployer",
      ]),
      displayName: Type.String({ pattern: "\\S" }),
      updateHint: Type.String({ pattern: "\\S" }),
    }),
  ),
  git: Type.Optional(Type.Never()),
  immutable: Type.Optional(Type.Never()),
});

export const UpdateScheduleStateSchema = closedObject({
  channel: NonEmptyString,
  autoEnabled: Type.Boolean(),
  install: Type.Optional(
    Type.Union([
      closedObject({
        kind: stringLiteralUnion(["package", "git", "immutable", "unknown"]),
        git: Type.Optional(GitUpdateStatusSchema),
        immutable: Type.Optional(UpdateImmutableInstallSchema),
      }),
      UpdateHostInstallSchema,
    ]),
  ),
  target: Type.Optional(
    Type.Union([
      closedObject({
        kind: Type.Literal("package"),
        version: NonEmptyString,
      }),
      closedObject({
        kind: Type.Literal("git"),
        upstreamRef: NonEmptyString,
        upstreamSha: NonEmptyString,
        commitsBehind: Type.Integer({ minimum: 0 }),
      }),
    ]),
  ),
  campaign: Type.Optional(
    closedObject({
      id: NonEmptyString,
      state: stringLiteralUnion(["waiting-for-idle", "countdown", "applying"]),
      announcedAtMs: Type.Integer({ minimum: 0 }),
      applyAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
      holdUntilMs: Type.Optional(Type.Integer({ minimum: 0 })),
      forceAtMs: Type.Integer({ minimum: 0 }),
      updatedAtMs: Type.Integer({ minimum: 0 }),
    }),
  ),
});

export const UpdateStatusResultSchema = closedObject({
  sentinel: Type.Unknown(),
  updateAvailable: Type.Union([UpdateAvailableSchema, Type.Null()]),
  activeRun: Type.Optional(UpdateRunRecordSchema),
  lastRun: Type.Optional(UpdateRunRecordSchema),
  effectiveChannel: Type.Optional(stringLiteralUnion(["stable", "extended-stable", "beta", "dev"])),
  schedule: Type.Optional(UpdateScheduleStateSchema),
  externalSupervisorGuidance: Type.Optional(ExternalSupervisorGuidanceSchema),
});

export const UpdateHoldParamsSchema = closedObject({});

export const UpdateHoldResultSchema = closedObject({
  ok: Type.Boolean(),
  schedule: Type.Optional(UpdateScheduleStateSchema),
});

export const UpdateRunParamsSchema = closedObject({
  includeSupervisorGuidance: Type.Optional(Type.Boolean()),
  acceptCapabilities: Type.Optional(Type.Boolean()),
  checkout: Type.Optional(
    Type.Union([
      closedObject({ gitCommonDir: Type.String({ minLength: 1 }) }),
      closedObject({ packageRoot: Type.String({ minLength: 1 }) }),
    ]),
  ),
  requester: Type.Optional(
    closedObject({
      channel: Type.Optional(Type.String()),
      accountId: Type.Optional(Type.String()),
      senderId: Type.Optional(Type.String()),
    }),
  ),
  sessionKey: Type.Optional(Type.String()),
  deliveryContext: Type.Optional(ConfigDeliveryContextSchema),
  note: Type.Optional(Type.String()),
  continuationMessage: Type.Optional(Type.String()),
  restartDelayMs: Type.Optional(Type.Integer({ minimum: 0 })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
  target: Type.Optional(
    closedObject({
      kind: Type.Literal("git"),
      upstreamRef: Type.String({
        minLength: 1,
        pattern: "^[^\\s\\u0000-\\u001f\\u007f-\\u009f]+$",
      }),
      upstreamSha: Type.String({ pattern: "^[a-fA-F0-9]{40}$" }),
    }),
  ),
});

export const UpdateReportParamsSchema = Type.Union([
  closedObject({
    action: Type.Literal("preview"),
    attemptId: Type.String({ minLength: 1, maxLength: 256 }),
  }),
  closedObject({
    action: Type.Literal("submit"),
    attemptId: Type.String({ minLength: 1, maxLength: 256 }),
    previewDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  }),
]);

const UpdateReportUrlSchema = Type.String({ minLength: 1, maxLength: 16_384 });

export const UpdateReportResultSchema = Type.Union([
  closedObject({
    status: Type.Literal("ready"),
    attemptId: Type.String({ minLength: 1, maxLength: 256 }),
    body: Type.String({ maxLength: 16_000 }),
    previewDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    title: Type.String({ minLength: 1, maxLength: 200 }),
  }),
  closedObject({
    status: Type.Literal("created"),
    message: Type.Optional(Type.String({ maxLength: 512 })),
    url: UpdateReportUrlSchema,
  }),
  closedObject({
    status: Type.Literal("fallback"),
    fallbackUrl: UpdateReportUrlSchema,
    message: Type.String({ maxLength: 512 }),
  }),
  closedObject({
    status: Type.Literal("pending"),
    message: Type.String({ maxLength: 512 }),
  }),
  closedObject({
    status: Type.Literal("retryable"),
    message: Type.String({ maxLength: 512 }),
  }),
  closedObject({
    status: Type.Literal("duplicate"),
    fallbackUrl: Type.Optional(UpdateReportUrlSchema),
    message: Type.String({ maxLength: 512 }),
    url: Type.Optional(UpdateReportUrlSchema),
  }),
]);

const ConfigUiHintSchema = closedObject({
  label: Type.Optional(Type.String()),
  help: Type.Optional(Type.String()),
  docsUrl: Type.Optional(Type.String()),
  tags: Type.Optional(Type.Array(Type.String())),
  group: Type.Optional(Type.String()),
  groups: Type.Optional(
    Type.Array(
      closedObject({
        id: NonEmptyString,
        title: NonEmptyString,
        order: Type.Optional(Type.Integer()),
        properties: Type.Array(NonEmptyString),
      }),
    ),
  ),
  order: Type.Optional(Type.Integer()),
  advanced: Type.Optional(Type.Boolean()),
  sensitive: Type.Optional(Type.Boolean()),
  placeholder: Type.Optional(Type.String()),
  multiline: Type.Optional(Type.Boolean()),
  inheritedDefault: Type.Optional(Type.Boolean()),
  presentation: Type.Optional(Type.Literal("phone-number")),
  itemTemplate: Type.Optional(Type.Unknown()),
});

export const ConfigSchemaResponseSchema = closedObject({
  schema: Type.Unknown(),
  uiHints: Type.Record(Type.String(), ConfigUiHintSchema),
  version: NonEmptyString,
  generatedAt: NonEmptyString,
});

const ConfigSchemaLookupChildSchema = closedObject({
  key: NonEmptyString,
  path: NonEmptyString,
  type: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
  required: Type.Boolean(),
  hasChildren: Type.Boolean(),
  reloadKind: Type.Optional(stringLiteralUnion(["restart", "hot", "none"])),
  hint: Type.Optional(ConfigUiHintSchema),
  hintPath: Type.Optional(Type.String()),
});

export const ConfigSchemaLookupResultSchema = closedObject({
  path: NonEmptyString,
  schema: Type.Unknown(),
  reloadKind: ConfigSchemaLookupChildSchema.properties.reloadKind,
  hint: Type.Optional(ConfigUiHintSchema),
  hintPath: Type.Optional(Type.String()),
  children: Type.Array(ConfigSchemaLookupChildSchema),
});

export type ConfigGetParams = Static<typeof ConfigGetParamsSchema>;
export type ConfigSetParams = Static<typeof ConfigSetParamsSchema>;
export type ConfigApplyParams = Static<typeof ConfigApplyParamsSchema>;
export type ConfigPatchParams = Static<typeof ConfigPatchParamsSchema>;
export type ConfigSchemaParams = Static<typeof ConfigSchemaParamsSchema>;
export type ConfigSchemaLookupParams = Static<typeof ConfigSchemaLookupParamsSchema>;
export type ConfigSchemaResponse = Static<typeof ConfigSchemaResponseSchema>;
export type ConfigSchemaLookupResult = Static<typeof ConfigSchemaLookupResultSchema>;
export type UpdateStatusParams = Static<typeof UpdateStatusParamsSchema>;
export type UpdateAvailable = Static<typeof UpdateAvailableSchema>;
export type UpdateImmutableInstall = Static<typeof UpdateImmutableInstallSchema>;
export type UpdateScheduleState = Static<typeof UpdateScheduleStateSchema>;
export type UpdateStatusResult = Static<typeof UpdateStatusResultSchema>;
export type UpdateHoldParams = Static<typeof UpdateHoldParamsSchema>;
export type UpdateHoldResult = Static<typeof UpdateHoldResultSchema>;
export type UpdateRunParams = Static<typeof UpdateRunParamsSchema>;
export type UpdateReportParams = Static<typeof UpdateReportParamsSchema>;
export type UpdateReportResult = Static<typeof UpdateReportResultSchema>;
