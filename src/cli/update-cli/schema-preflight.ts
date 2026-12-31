import { isDeepStrictEqual } from "node:util";
import type { LegacyConfigUpdatePlan } from "../../commands/doctor/legacy-config-repair.js";
import { cloneEnvWithPlatformSemantics } from "../../config/env-vars.js";
import { createConfigIO } from "../../config/io.js";
import { isConfigValidationFailedError } from "../../config/io.write-errors.js";
import { resolveConfigPath } from "../../config/paths.js";
import { resolveConfiguredAgentDatabaseCandidatePaths } from "../../config/sessions/targets.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createUpdatePreflightFailure } from "../../infra/update-preflight-details.js";
import { preflightOpenClawDatabaseSchemaContexts } from "../../state/openclaw-database-preflight-contexts.js";
import {
  OPENCLAW_DATABASE_SCHEMA_DOCS_URL,
  type IncompatibleOpenClawDatabase,
  type IndeterminateOpenClawDatabase,
  type OpenClawDatabaseSchemaPreflight,
} from "../../state/openclaw-database-preflight.js";
import type { OpenClawSchemaVersions } from "../../state/openclaw-schema-versions.js";
import { isArtifactPreservingStateRead } from "../../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { UpdatePreMutationError } from "./shared.js";
import { createUpdateConfigFailure } from "./update-command-config-failure.js";

type TargetDatabaseSchemaContext = {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
};

export type TargetDatabaseSchemaContextOptions = {
  legacyConfigPlan?: LegacyConfigUpdatePlan;
} & (
  | {
      validateConfigForAdmission: (
        snapshot: ConfigFileSnapshot,
      ) => Promise<OpenClawConfig | undefined>;
      configValidation?: never;
    }
  | {
      validateConfigForAdmission?: never;
      configValidation?: "candidate";
    }
);

export function assertReadableGitMetadata(
  metadataUnreadable: string | undefined,
  code: Parameters<typeof createUpdatePreflightFailure>[0] = "target-git-metadata",
): void {
  if (metadataUnreadable) {
    const failure = createUpdatePreflightFailure(code, metadataUnreadable);
    throw new UpdatePreMutationError("target-metadata-preflight", failure.message, {
      failureFacts: failure.failureFacts,
    });
  }
}

export function updateConfigSource(snapshot: ConfigFileSnapshot) {
  return {
    path: snapshot.path,
    exists: snapshot.exists,
    raw: snapshot.raw,
    hash: snapshot.hash,
    includedPaths: snapshot.includedPaths ?? [],
    includeProvenance: snapshot.includeProvenance ?? [],
    sourceConfig: snapshot.sourceConfig,
  };
}

export function isCandidateAdmissionContextCovered(
  env: NodeJS.ProcessEnv,
  admissionEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    resolveConfigPath(env) === resolveConfigPath(admissionEnv) &&
    resolveOpenClawStateSqlitePath(env) === resolveOpenClawStateSqlitePath(admissionEnv)
  );
}

export function formatSchemaRefusalLines(
  schemas: {
    incompatible: readonly IncompatibleOpenClawDatabase[];
    indeterminate: readonly IndeterminateOpenClawDatabase[];
  },
  dryRun = false,
): string[] {
  const prefix = dryRun ? "Would refuse update" : "Update refused";
  return [
    ...schemas.incompatible.map((database) => {
      const agent = database.agentId ? ` (agent ${database.agentId})` : "";
      return `${prefix}: ${database.kind} database${agent} ${database.path} has schema ${database.foundVersion}; target supports ${database.supportedVersion}; writer build ${database.writerAppVersion ?? "unknown"}.`;
    }),
    ...schemas.indeterminate.map(
      (database) =>
        `${prefix}: could not inspect ${database.kind} database ${database.path}: ${database.reason}; check database access and free disk space, then retry the update.`,
    ),
    OPENCLAW_DATABASE_SCHEMA_DOCS_URL,
    "Installing manually via npm bypasses this guard; back up first and verify compatibility.",
  ];
}

export async function captureTargetDatabaseSchemaContext(
  env: NodeJS.ProcessEnv,
  options?: TargetDatabaseSchemaContextOptions,
) {
  const configValidation =
    options?.configValidation === "candidate" && isCandidateAdmissionContextCovered(env)
      ? ("candidate" as const)
      : undefined;
  const inspectionEnv = cloneEnvWithPlatformSemantics(env);
  const readEnv = cloneEnvWithPlatformSemantics(env);
  const { snapshot, writeOptions } = await createConfigIO({
    env: inspectionEnv,
    observe: false,
    pluginValidation: "core-only",
  }).readConfigFileSnapshotForWrite();
  const planned = options?.legacyConfigPlan;
  const before = planned?.snapshot;
  let legacyConfigPlan =
    before &&
    isDeepStrictEqual(updateConfigSource(before), updateConfigSource(snapshot)) &&
    (["includeFileHashesForWrite", "includeFileTargetsForWrite"] as const).every((key) =>
      isDeepStrictEqual(planned.includeIdentity[key] ?? {}, writeOptions[key] ?? {}),
    )
      ? planned
      : undefined;
  if (before?.path === snapshot.path && !legacyConfigPlan && !snapshot.valid) {
    const { planLegacyConfigForUpdateChannel } =
      await import("../../commands/doctor/legacy-config-repair.js");
    legacyConfigPlan = planLegacyConfigForUpdateChannel(snapshot, writeOptions);
  }
  const validateConfigForAdmission = options?.validateConfigForAdmission;
  if (validateConfigForAdmission && !isArtifactPreservingStateRead()) {
    throw new Error("Candidate config projection requires artifact-preserving admission.");
  }
  let admissionConfig: OpenClawConfig | undefined;
  try {
    admissionConfig =
      validateConfigForAdmission && !legacyConfigPlan
        ? await validateConfigForAdmission(snapshot)
        : undefined;
  } catch (error) {
    if (!isConfigValidationFailedError(error)) {
      throw error;
    }
    throw createUpdateConfigFailure(
      { ...snapshot, issues: error.issues },
      undefined,
      inspectionEnv,
    );
  }
  if (
    ((!snapshot.valid || validateConfigForAdmission) &&
      !legacyConfigPlan &&
      !admissionConfig &&
      configValidation !== "candidate") ||
    snapshot.readError
  ) {
    throw createUpdateConfigFailure(snapshot, undefined, inspectionEnv);
  }
  return {
    env: inspectionEnv,
    config:
      configValidation === "candidate"
        ? snapshot.sourceConfig
        : (legacyConfigPlan?.config ?? admissionConfig ?? snapshot.sourceConfig ?? snapshot.config),
    configSnapshot: snapshot,
    readEnv,
    ...(legacyConfigPlan ? { legacyConfigPlan } : {}),
    ...(admissionConfig && !isDeepStrictEqual(admissionConfig, snapshot.sourceConfig)
      ? { configProjectedForAdmission: true }
      : {}),
    ...(configValidation ? { configValidation } : {}),
  };
}

export async function checkTargetDatabaseSchemasForContexts(
  supportedVersions: OpenClawSchemaVersions | undefined,
  contexts: readonly TargetDatabaseSchemaContext[],
  onAgentDatabaseChecked?: (candidates: number) => Promise<void>,
): Promise<OpenClawDatabaseSchemaPreflight> {
  if (!supportedVersions) {
    return { incompatible: [], indeterminate: [] };
  }
  const { resolveDatabaseEngineSelection } = await import("../../infra/database-engine/config.js");
  const inspectionContexts = await Promise.all(
    contexts.map(async (context) => {
      try {
        return {
          env: context.env,
          databaseEngineSelection: await resolveDatabaseEngineSelection(
            context.config,
            context.env,
          ),
          configuredAgentDatabaseCandidatePaths: resolveConfiguredAgentDatabaseCandidatePaths(
            context.config,
            { env: context.env },
          ),
        };
      } catch (error) {
        throw new UpdatePreMutationError(
          "database-schema-preflight",
          `Update refused: could not inspect configured database paths: ${formatErrorMessage(error)}`,
        );
      }
    }),
  );
  return preflightOpenClawDatabaseSchemaContexts({
    contexts: inspectionContexts,
    onAgentDatabaseChecked,
    supportedVersions,
    preserveSourceArtifacts: isArtifactPreservingStateRead(),
  });
}

export function hasSchemaRefusal(schemas: OpenClawDatabaseSchemaPreflight): boolean {
  return schemas.incompatible.length > 0 || schemas.indeterminate.length > 0;
}
