import { readConfigFileSnapshot, replaceConfigFile } from "../../config/config.js";
import { getDeferredPluginMigrationConfigFacts } from "../../config/deferred-plugin-migration-config.js";
import type { ConfigWriteOptions } from "../../config/io.types.js";
import { resolveConfigIncludeWriteBoundary } from "../../config/mutate.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ValidateConfigWithPluginsParams } from "../../config/validation-plugin-rules.js";
import { validateConfigObjectRawWithPlugins } from "../../config/validation.js";
import {
  readPluginDoctorContracts,
  planLegacyConfigForUpdateChannelWithTransform as planWithSynchronousDoctorContracts,
  type PluginDoctorConfigContracts,
} from "../../plugins/doctor-contract-registry.js";
import {
  prepareDoctorConfigReferenceSource,
  restoreDoctorConfigReferences,
} from "./shared/config-flow-steps.js";
import { containsAuthoredInclude } from "./shared/include-migration-ownership.js";
import { migrateLegacyConfig } from "./shared/legacy-config-migrate.js";

type ConfigSnapshot = Awaited<ReturnType<typeof readConfigFileSnapshot>>;

export const planLegacyConfigForUpdateChannel = (planWithSynchronousDoctorContracts<
  LegacyConfigUpdatePlan["includeIdentity"],
  ValidateConfigWithPluginsParams["semanticValidation"],
  LegacyConfigUpdatePlan | undefined
>).bind(undefined, planLegacyConfigWithPluginContracts);

export type LegacyConfigUpdatePlan = {
  snapshot: ConfigSnapshot;
  config: OpenClawConfig;
  nextConfig: OpenClawConfig;
  changes: string[];
  warnings?: string[];
  includeIdentity: Pick<
    ConfigWriteOptions,
    "includeFileHashesForWrite" | "includeFileTargetsForWrite"
  >;
};

export function planLegacyConfigWithPluginContracts(
  contracts: PluginDoctorConfigContracts,
  configSnapshot: ConfigSnapshot,
  includeIdentity: LegacyConfigUpdatePlan["includeIdentity"] = {},
  semanticValidation?: ValidateConfigWithPluginsParams["semanticValidation"],
): LegacyConfigUpdatePlan | undefined {
  const hasAuthoredIncludes = containsAuthoredInclude(configSnapshot.parsed);
  const migrated = migrateLegacyConfig(
    configSnapshot.sourceConfig,
    {
      sourceConfigBeforeMigrations: configSnapshot.sourceConfigBeforeMigrations,
      pluginCompatibility: contracts,
      context: {
        authoredRaw: configSnapshot.parsed,
        resolvedRaw: configSnapshot.sourceConfig,
      },
    },
    semanticValidation,
  );
  const deferred = getDeferredPluginMigrationConfigFacts(configSnapshot.sourceConfig);
  if (!migrated.config && !migrated.warnings?.length) {
    return undefined;
  }

  const nextConfig = migrated.sourceConfig ?? migrated.config ?? configSnapshot.sourceConfig;
  const validated =
    migrated.config && !migrated.partiallyValid && !deferred?.length
      ? { ok: true as const, config: migrated.config }
      : validateConfigObjectRawWithPlugins(migrated.config ?? nextConfig, { semanticValidation });
  if (!validated.ok) {
    const seen = new Set(
      configSnapshot.issues.map((issue) => JSON.stringify([issue.path, issue.message])),
    );
    configSnapshot.issues = [
      ...configSnapshot.issues,
      ...validated.issues.filter((issue) => !seen.has(JSON.stringify([issue.path, issue.message]))),
    ];
    return undefined;
  }

  if (
    hasAuthoredIncludes &&
    !resolveConfigIncludeWriteBoundary({ snapshot: configSnapshot, nextConfig })
  ) {
    return undefined;
  }

  return {
    snapshot: configSnapshot,
    config: validated.config,
    nextConfig,
    changes: migrated.changes,
    ...(migrated.warnings?.length ? { warnings: migrated.warnings } : {}),
    includeIdentity: {
      includeFileHashesForWrite: { ...includeIdentity.includeFileHashesForWrite },
      includeFileTargetsForWrite: { ...includeIdentity.includeFileTargetsForWrite },
    },
  };
}

export async function repairLegacyConfigForUpdateChannel(params: {
  configSnapshot: ConfigSnapshot;
  plan?: LegacyConfigUpdatePlan;
  configWriteOptions?: ConfigWriteOptions;
  jsonMode: boolean;
}): Promise<{ snapshot: ConfigSnapshot; repaired: boolean; warnings?: string[] }> {
  const contracts = await readPluginDoctorContracts({
    config: params.configSnapshot.sourceConfig,
    surface: "configRepair",
  });
  const plan = params.plan ?? planLegacyConfigWithPluginContracts(contracts, params.configSnapshot);
  if (!plan) {
    return { snapshot: params.configSnapshot, repaired: false };
  }
  const diagnostics = plan.warnings?.length ? { warnings: plan.warnings } : {};
  if (plan.changes.length === 0) {
    return { snapshot: params.configSnapshot, repaired: false, ...diagnostics };
  }
  if (params.plan && containsAuthoredInclude(plan.snapshot.parsed)) {
    const paths = plan.snapshot.includedPaths ?? [];
    if (
      paths.length === 0 ||
      paths.some(
        (includePath) =>
          !plan.includeIdentity.includeFileHashesForWrite?.[includePath] ||
          !plan.includeIdentity.includeFileTargetsForWrite?.[includePath],
      )
    ) {
      throw new Error("Legacy config plan is missing include write identities.");
    }
  }
  await replaceConfigFile({
    sourceConfig: restoreDoctorConfigReferences(
      contracts,
      plan.nextConfig,
      prepareDoctorConfigReferenceSource(plan.snapshot),
    ),
    baseHash: plan.snapshot.hash,
    writeOptions: {
      ...(params.plan ? plan.includeIdentity : params.configWriteOptions),
      expectedConfigPath: plan.snapshot.path,
      auditOrigin: "doctor",
      allowConfigSizeDrop: true,
      skipOutputLogs: params.jsonMode,
    },
  });

  const snapshot = await readConfigFileSnapshot();
  return { snapshot, repaired: snapshot.valid, ...diagnostics };
}
