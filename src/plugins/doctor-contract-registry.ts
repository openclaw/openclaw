import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { shouldIncludeChannelSetupFeatureForConfig } from "../channels/plugins/bundled-setup-policy.js";
import { resolveChannelAccountBindingRepairInput } from "../commands/doctor/shared/legacy-config-binding-repair-input.js";
import { HISTORICAL_WEBHOOK_CHANNELS } from "../commands/doctor/shared/legacy-webhook-pins.js";
import type { ProviderRename } from "../commands/doctor/shared/provider-rename.js";
import { GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA } from "../config/bundled-channel-config-metadata.generated.js";
import { getDeferredPluginMigrationConfigFacts } from "../config/deferred-plugin-migration-config.js";
import { discoverConfigWidePluginManifestRegistry } from "../config/io.plugin-metadata.js";
import type { LegacyConfigRule } from "../config/legacy.shared.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import type { DeferredPluginMigration } from "../infra/deferred-plugin-migrations.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { definePluginDoctorMigrationFromPlans } from "../plugin-sdk/doctor-migration-plan-adapter.js";
import { areBundledPluginsDisabled } from "./bundled-dir.js";
import { resolveBundledPluginScanDir } from "./bundled-plugin-scan.js";
import { hasPluginConfigMigrationSource } from "./config-contract-matches.js";
import { normalizePluginsConfig } from "./config-state.js";
import { findUninspectedPluginDiagnostic } from "./discovery-availability.js";
import { discoverConfiguredPluginLoadPaths } from "./discovery.js";
import {
  applyResolvedPluginDoctorCompatibilityMigrations,
  type PluginDoctorCompatibilityOptions,
  type PluginDoctorCompatibilityResult,
} from "./doctor-compatibility-migration.js";
import { resolvePluginDoctorContractArtifact } from "./doctor-contract-artifact.js";
import { loadLegacyChannelStateMigrationDetector } from "./doctor-contract-legacy-setup.js";
import {
  coercePluginDoctorContractModule,
  type PluginDoctorCompatibilityNormalizer,
  type PluginDoctorContractModule,
  type PluginDoctorRecoveryCliRegistrar,
  type PluginDoctorStateMigrationEntry,
} from "./doctor-contract-module.js";
import {
  collectRelevantDoctorPluginIds,
  collectRelevantDoctorPluginIdsForTouchedPaths,
  hasScopedProviderAuthAlias,
} from "./doctor-contract-relevance.js";
import type { DoctorSessionRouteStateOwner } from "./doctor-session-route-state-owner-types.js";
import {
  isActivatedManifestOwner,
  isManifestOwnerTrustedForInspection,
} from "./manifest-owner-policy.js";
import { loadBundledPluginManifestRegistry } from "./manifest-registry-build.js";
import type { PluginManifestRegistry } from "./manifest-registry.types.js";
import type { PluginManifestDoctorContract } from "./manifest-types.js";
import { normalizePluginPolicyId } from "./plugin-policy-id.js";
import { loadPluginManifestRegistryForPluginRegistry } from "./plugin-registry.js";
import {
  getPluginSetupModuleLoader,
  PluginSetupPreparationRequiredError,
  preparePluginSetupModuleLoader,
  withPluginSetupPreparation,
} from "./plugin-setup-module.js";
import { prepareProviderModelPolicySurfaces } from "./provider-model-routes.js";
import { loadBundledPluginPublicArtifactModuleFromCandidatesSync } from "./public-surface-loader.js";

export { collectRelevantDoctorPluginIds } from "./doctor-contract-relevance.js";

const log = createSubsystemLogger("plugins/doctor-contracts");

const deferredPluginMigrations = new AsyncLocalStorage<ReadonlySet<string>>();

/** Defer unavailable plugin repairs while retaining host-owned historical listener facts. */
export function withDeferredPluginDoctorMigrations<T>(
  pluginIds: readonly string[],
  run: () => T,
): T {
  return deferredPluginMigrations.run(new Set(pluginIds), run);
}

export function isPluginDoctorMigrationDeferred(pluginId: string): boolean {
  return isDeferredPluginDoctorMigration(deferredPluginMigrations.getStore(), pluginId);
}

function isDeferredPluginDoctorMigration(ids: ReadonlySet<string> | undefined, pluginId: string) {
  if (!ids) {
    return false;
  }
  const policyId = normalizePluginPolicyId(pluginId);
  for (const id of ids) {
    if (id === pluginId || normalizePluginPolicyId(id) === policyId) {
      return true;
    }
  }
  return false;
}

type PluginDoctorContractSurface = keyof PluginManifestDoctorContract;

export function declaresPluginDoctorContractSurface(
  declaration: PluginManifestDoctorContract | undefined,
  surface: PluginDoctorContractSurface,
): boolean {
  const value = declaration?.[surface];
  return (
    value === true ||
    (surface === "stateMigrations" && Array.isArray(value)) ||
    (surface === "recoveryCli" && Array.isArray(value) && value.length > 0)
  );
}

export type {
  PluginDoctorStateMigration,
  PluginDoctorStateMigrationDetection,
} from "./doctor-contract-module.js";

type PluginDoctorContractEntry = Omit<
  ReturnType<typeof coercePluginDoctorContractModule>,
  "summary"
> & {
  pluginId: string;
  origin?: PluginManifestRegistryRecord["origin"];
  historicalWebhookNormalizer?: PluginDoctorCompatibilityNormalizer;
};

export function isTrustedForDurableStores(record: PluginManifestRegistryRecord): boolean {
  return record.origin === "bundled" || record.trustedOfficialInstall === true;
}

type PluginManifestRegistryRecord = PluginManifestRegistry["plugins"][number];

export type PluginDoctorRegistryParams = {
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  pluginIds?: readonly string[];
  /** Candidate generation prepared by the install owner before publication. */
  manifestRegistry?: PluginManifestRegistry;
  historicalWebhookListeners?: PluginDoctorCompatibilityOptions["historicalWebhookListeners"];
  /** Port preflight inspects retained data even when its selected owner is disabled. */
  includeDisabled?: boolean;
};

export type PluginDoctorConfigContracts = {
  legacyConfigRules: (pluginIds?: readonly string[]) => LegacyConfigRule[];
  providerRenames: ProviderRename[];
  isDeferred: (pluginId: string) => boolean;
  applyCompatibilityMigrations: (
    config: OpenClawConfig,
    options?: Omit<PluginDoctorCompatibilityOptions, "historicalWebhookListeners">,
  ) => PluginDoctorCompatibilityResult;
};

type PluginDoctorContractValues = {
  configRepair: PluginDoctorConfigContracts;
  stateMigrations: PluginDoctorStateMigrationEntry[];
  sessionRouteStateOwners: DoctorSessionRouteStateOwner[];
  resolveSessionStoreAgentIds: string[];
  recoveryCli: PluginDoctorRecoveryCliRegistrar | undefined;
  inventory: PluginDoctorStateMigrationInventory;
};

type PluginDoctorReadParams<S extends keyof PluginDoctorContractValues> =
  PluginDoctorStateMigrationOptions & {
    surface: S;
    activeOnly?: boolean;
    deferredPluginMigrations?: readonly DeferredPluginMigration[];
    artifactPreservingReadOnly?: boolean;
    assertCurrent?: () => void;
    signal?: AbortSignal;
  };

/** Select once, prepare that source, then return values which never load another contract. */
export function readPluginDoctorContracts<S extends keyof PluginDoctorContractValues>(
  params: PluginDoctorReadParams<S>,
): Promise<PluginDoctorContractValues[S]>;
export async function readPluginDoctorContracts(
  initialParams: PluginDoctorReadParams<keyof PluginDoctorContractValues>,
): Promise<PluginDoctorContractValues[keyof PluginDoctorContractValues]> {
  let params = initialParams;
  // Retained config inputs do not make their owner's state migration unavailable.
  const pending =
    params.deferredPluginMigrations ??
    (params.surface !== "configRepair" || deferredPluginMigrations.getStore()
      ? undefined
      : getDeferredPluginMigrationConfigFacts(params.config));
  const deferredIds = pending
    ? new Set(pending.map(({ pluginId }) => pluginId))
    : deferredPluginMigrations.getStore();
  const read = () =>
    withPluginSetupPreparation(params, async ({ assertCurrent }) => {
      let records: readonly PluginManifestRegistryRecord[];
      try {
        records = withEngineStoreAdmission(() => {
          params = captureDoctorContractReadParams(params);
          return selectDoctorContractRecords(params);
        });
      } catch (error) {
        if (params.surface !== "inventory") {
          throw error;
        }
        // A failed discovery is not a complete empty inventory.
        return {
          ...listPluginDoctorStateMigrationInventory(params),
          unresolvedPluginIds: [],
          resolutionFailure: {
            code: "plugin-inventory-unavailable",
            message: `Could not resolve live plugin migration inventory: ${formatErrorMessage(error)}`,
          },
        };
      }
      const surface = params.surface === "inventory" ? "stateMigrations" : params.surface;
      await prepareDoctorContractRecords(
        records.filter(
          (record) =>
            (surface === "recoveryCli" ||
              !isDeferredPluginDoctorMigration(deferredIds, record.id)) &&
            (surface !== "sessionRouteStateOwners" ||
              record.sessionRouteStateOwners === undefined) &&
            (params.surface !== "inventory" ||
              !Array.isArray(record.doctorContract?.stateMigrations)),
        ),
        surface,
        assertCurrent,
        params.signal,
      );
      assertCurrent();
      if (surface === "configRepair") {
        // Only ownership repairs need setup code; diagnostics can have invalid workspace fields.
        if (resolveChannelAccountBindingRepairInput(params.config ?? {})) {
          const { resolveReadOnlyChannelPluginsForConfigAsync } =
            await import("../channels/plugins/read-only.js");
          assertCurrent();
          await resolveReadOnlyChannelPluginsForConfigAsync(params.config ?? {}, {
            env: params.env,
            workspaceDir: params.workspaceDir,
            manifestRecords: records,
            includePersistedAuthState: false,
            includeSetupFallbackPlugins: true,
          });
          assertCurrent();
        }
        await prepareProviderModelPolicySurfaces();
        assertCurrent();
      }
      return readSelectedDoctorContracts(params, records, (id) =>
        isDeferredPluginDoctorMigration(deferredIds, id),
      );
    });
  return deferredIds ? deferredPluginMigrations.run(deferredIds, read) : read();
}

function captureDoctorContractReadParams(
  params: PluginDoctorReadParams<keyof PluginDoctorContractValues>,
) {
  if (params.surface !== "configRepair" || !params.config || params.pluginIds) {
    return params;
  }
  const manifestRegistry =
    params.manifestRegistry ??
    loadPluginManifestRegistryForPluginRegistry({ ...params, includeDisabled: true });
  const pluginIds = collectDoctorConfigRepairPluginIds(params.config, undefined, manifestRegistry);
  return {
    ...params,
    manifestRegistry,
    pluginIds: params.historicalWebhookListeners
      ? [...new Set([...pluginIds, ...HISTORICAL_WEBHOOK_CHANNELS])]
      : pluginIds,
  };
}

function selectDoctorContractRecords(
  params: PluginDoctorReadParams<keyof PluginDoctorContractValues>,
) {
  if (params.inventory?.records) {
    return params.surface === "configRepair" || params.surface === "recoveryCli"
      ? params.inventory.records
      : params.inventory.records.filter((record) => !isPluginDoctorMigrationDeferred(record.id));
  }
  return params.surface === "stateMigrations" || params.surface === "inventory" || params.activeOnly
    ? resolvePluginDoctorStateMigrationRecords(params)
    : resolvePluginDoctorManifestRecords(
        params,
        params.surface === "configRepair" || params.surface === "recoveryCli",
      );
}

/** Only the two shipped update facades may reach this read without async preparation. */
function readSelectedDoctorContracts<S extends keyof PluginDoctorContractValues>(
  params: PluginDoctorReadParams<S>,
  records?: readonly PluginManifestRegistryRecord[],
  isDeferred?: (pluginId: string) => boolean,
): PluginDoctorContractValues[S];
function readSelectedDoctorContracts(
  initialParams: PluginDoctorReadParams<keyof PluginDoctorContractValues>,
  selectedRecords?: readonly PluginManifestRegistryRecord[],
  isDeferred = isPluginDoctorMigrationDeferred,
): PluginDoctorContractValues[keyof PluginDoctorContractValues] {
  const params = selectedRecords ? initialParams : captureDoctorContractReadParams(initialParams);
  const records = selectedRecords ?? selectDoctorContractRecords(params);
  switch (params.surface) {
    case "configRepair": {
      const entries = params.activeOnly
        ? loadPluginDoctorContractEntries({ records, surface: "configRepair" })
        : resolvePluginDoctorContracts({ ...params, surface: "configRepair" }, records);
      const renameOwners = new Set(
        filterPluginDoctorRecordsByScope(
          records,
          params.pluginIds ?? collectRelevantDoctorPluginIds(params.config ?? {}),
          true,
        ).map(({ id }) => id),
      );
      return {
        legacyConfigRules(pluginIds) {
          const owners =
            pluginIds &&
            new Set(filterPluginDoctorRecordsByScope(records, pluginIds, true).map(({ id }) => id));
          return entries.flatMap((entry) =>
            !owners ||
            owners.has(entry.pluginId) ||
            pluginIds?.includes(entry.pluginId) ||
            GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA.some(
              ({ channelId, pluginId }) =>
                pluginId === entry.pluginId && pluginIds?.includes(channelId),
            )
              ? entry.rules
              : [],
          );
        },
        providerRenames: entries.flatMap((entry) =>
          renameOwners.has(entry.pluginId) ? entry.providerRenames : [],
        ),
        isDeferred,
        applyCompatibilityMigrations: (config, options) =>
          applyResolvedPluginDoctorCompatibilityMigrations(config, entries, {
            ...params,
            ...options,
            isDeferred,
          }),
      };
    }
    case "stateMigrations":
      return loadPluginDoctorStateMigrationEntries(records, params);
    case "sessionRouteStateOwners":
      return listPluginDoctorSessionRouteStateOwners(records);
    case "resolveSessionStoreAgentIds":
      return listPluginDoctorSessionStoreAgentIds(
        params,
        loadPluginDoctorContractEntries({ records, surface: params.surface }),
      );
    case "recoveryCli": {
      // The CLI supplies the exact enabled artifact withheld for a pending migration.
      const record = records[0];
      if (!record || !declaresPluginDoctorContractSurface(record.doctorContract, "recoveryCli")) {
        return undefined;
      }
      const entry = loadPluginDoctorContractEntry(record, "recoveryCli");
      return entry && !("loadError" in entry) ? entry.registerRecoveryCli : undefined;
    }
    default:
      return resolveLiveDoctorInventoryFromRecords(params, records);
  }
}

async function prepareDoctorContractRecords(
  records: readonly PluginManifestRegistryRecord[],
  surface: PluginDoctorContractSurface,
  assertCurrent: () => void,
  signal?: AbortSignal,
) {
  for (const record of records) {
    signal?.throwIfAborted();
    if (
      !record.doctorContract ||
      declaresPluginDoctorContractSurface(record.doctorContract, surface)
    ) {
      const artifact = resolvePluginDoctorContractArtifact(record);
      if (artifact) {
        await preparePluginSetupModuleLoader(record, artifact.modulePath, artifact.boundaryRoot, {
          stateOperations: false,
          assertCurrent,
          signal,
        });
      }
    }
    if (
      surface === "stateMigrations" &&
      record.origin !== "bundled" &&
      record.channels.length > 0 &&
      !declaresPluginDoctorContractSurface(record.doctorContract, surface) &&
      record.setupSource
    ) {
      await preparePluginSetupModuleLoader(record, record.setupSource, record.rootDir, {
        assertCurrent,
        signal,
      });
    }
  }
}

export function restoreDoctorConfigEnvRefsWithTransform<
  Source extends { resolved: OpenClawConfig },
>(
  restore: (
    contracts: PluginDoctorConfigContracts,
    candidate: OpenClawConfig,
    source: Source | undefined,
    explicitSetPaths?: readonly (readonly string[])[],
    migrationOptions?: { appliedPluginIdMigrations?: Readonly<Record<string, string>> },
  ) => OpenClawConfig,
  candidate: OpenClawConfig,
  source: Source | undefined,
  explicitSetPaths?: readonly (readonly string[])[],
  migrationOptions: { appliedPluginIdMigrations?: Readonly<Record<string, string>> } = {},
) {
  return source
    ? restore(
        readSelectedDoctorContracts({ config: source.resolved, surface: "configRepair" }),
        candidate,
        source,
        explicitSetPaths,
        migrationOptions,
      )
    : candidate;
}

export function planLegacyConfigForUpdateChannelWithTransform<
  Identity,
  Validation,
  Result extends { config: OpenClawConfig; changes: readonly string[] } | undefined,
>(
  plan: (
    contracts: PluginDoctorConfigContracts,
    snapshot: ConfigFileSnapshot,
    includeIdentity?: Identity,
    semanticValidation?: Validation,
  ) => Result,
  snapshot: ConfigFileSnapshot,
  includeIdentity?: Identity,
  semanticValidation?: Validation,
) {
  return plan(
    readSelectedDoctorContracts({ config: snapshot.sourceConfig, surface: "configRepair" }),
    snapshot,
    includeIdentity,
    semanticValidation,
  );
}

/** Include manifest-owned legacy roots for config repair, never session ownership. */
export function collectDoctorConfigRepairPluginIds(
  raw: unknown,
  touchedPaths?: ReadonlyArray<ReadonlyArray<string>>,
  manifestRegistry?: PluginManifestRegistry,
): string[] {
  const config = asNullableRecord(raw);
  if (!config) {
    return [];
  }
  const ids = new Set(
    touchedPaths
      ? collectRelevantDoctorPluginIdsForTouchedPaths({ raw, touchedPaths })
      : collectRelevantDoctorPluginIds(raw),
  );
  const registry =
    manifestRegistry ??
    loadPluginManifestRegistryForPluginRegistry({
      config,
      includeDisabled: true,
    });
  for (const plugin of registry.plugins) {
    if (
      hasPluginConfigMigrationSource({
        root: raw,
        pathPatterns: plugin.configContracts?.compatibilityMigrationPaths,
        touchedPaths,
      })
    ) {
      ids.add(plugin.id);
    }
  }
  return [...ids].toSorted();
}

function hasDeclaredStateMigration(declaration: PluginManifestDoctorContract["stateMigrations"]) {
  return declaration === true || (Array.isArray(declaration) && declaration.length > 0);
}

function loadPluginDoctorContractEntry(
  record: PluginManifestRegistryRecord,
  surface: PluginDoctorContractSurface,
): PluginDoctorContractEntry | { loadError: string } | null {
  const declaration = record.doctorContract;
  // Declarations gate loading only; modules remain authoritative, while absence preserves loading.
  if (declaration && !declaresPluginDoctorContractSurface(declaration, surface)) {
    return null;
  }
  const contractArtifact = resolvePluginDoctorContractArtifact(record);
  if (!contractArtifact) {
    return surface === "stateMigrations" && hasDeclaredStateMigration(declaration?.stateMigrations)
      ? { loadError: "Doctor contract artifact was not found." }
      : null;
  }
  try {
    // External packages can be replaced at the same path during this process.
    // Bind Doctor callbacks to the selected inventory, like other setup contracts.
    // Doctor migration contexts open stores without an operation source, so a bundled
    // plugin's operation modules would be captured (copied) on every load and never run.
    const loader = getPluginSetupModuleLoader(
      record,
      contractArtifact.modulePath,
      contractArtifact.boundaryRoot,
      { stateOperations: false },
    );
    const { summary, ...contract } = loader.initialize(() =>
      coercePluginDoctorContractModule(
        loader(contractArtifact.modulePath) as PluginDoctorContractModule,
        record.channels,
      ),
    );
    if (
      contract.providerRenames.some(
        ({ from, to }) => !record.providers.includes(from) || !record.providers.includes(to),
      )
    ) {
      throw new Error("Provider renames must belong to the plugin's declared providers.");
    }
    return surface === "stateMigrations" || Object.values(summary).some(Boolean)
      ? { pluginId: record.id, ...contract, origin: record.origin }
      : null;
  } catch (error) {
    if (error instanceof PluginSetupPreparationRequiredError) {
      throw error;
    }
    const loadError =
      formatErrorMessage(error).trim() || "Doctor contract load gave no error message.";
    log.warn(
      `failed to load doctor contract for ${record.id} from ${contractArtifact.modulePath}: ${loadError}`,
    );
    return { loadError };
  }
}

export function resolvePluginDoctorManifestRecords(
  params: PluginDoctorRegistryParams & { artifactPreservingReadOnly?: boolean },
  includeDeferred = false,
): PluginManifestRegistryRecord[] {
  const normalizedConfig = normalizePluginsConfig(params.config?.plugins);
  return selectPluginDoctorManifestRecords(params, includeDeferred).filter((plugin) =>
    isManifestOwnerTrustedForInspection({ plugin, normalizedConfig, rootConfig: params.config }),
  );
}

function selectPluginDoctorManifestRecords(
  params: PluginDoctorRegistryParams & { artifactPreservingReadOnly?: boolean },
  includeDeferred = false,
): PluginManifestRegistryRecord[] {
  if (params?.pluginIds && params.pluginIds.length === 0) {
    return [];
  }

  const manifestRegistry =
    params.manifestRegistry ??
    loadPluginManifestRegistryForPluginRegistry({
      config: params?.config,
      workspaceDir: params?.workspaceDir,
      env: params.env ?? process.env,
      includeDisabled: true,
      artifactPreservingReadOnly: params.artifactPreservingReadOnly,
    });

  return filterPluginDoctorRecordsByScope(
    manifestRegistry.plugins,
    params.pluginIds,
    includeDeferred,
  );
}

function filterPluginDoctorRecordsByScope(
  records: readonly PluginManifestRegistryRecord[],
  pluginIds?: readonly string[],
  includeDeferred = false,
): PluginManifestRegistryRecord[] {
  const scopedPluginIds = pluginIds ? new Set(pluginIds) : null;
  const scopedConfigIds = pluginIds ? new Set(pluginIds.map(normalizePluginPolicyId)) : null;
  const scopedProviderIds = pluginIds
    ? new Set(pluginIds.map(normalizeProviderId).filter(Boolean))
    : null;
  return records.filter(
    (record) =>
      (includeDeferred || !isPluginDoctorMigrationDeferred(record.id)) &&
      !(
        scopedPluginIds &&
        !scopedPluginIds.has(record.id) &&
        !(scopedConfigIds && scopedConfigIds.has(normalizePluginPolicyId(record.id))) &&
        !(record.packageName && scopedPluginIds.has(record.packageName)) &&
        !record.legacyPluginIds?.some((pluginId) => scopedPluginIds.has(pluginId)) &&
        !record.channels.some((channelId) => scopedPluginIds.has(channelId)) &&
        !record.providers.some((providerId) => scopedPluginIds.has(providerId)) &&
        !(scopedProviderIds && hasScopedProviderAuthAlias(record, scopedProviderIds))
      ),
  );
}

function resolvePluginDoctorContracts(
  params: PluginDoctorRegistryParams & { surface: PluginDoctorContractSurface },
  records: readonly PluginManifestRegistryRecord[] = resolvePluginDoctorManifestRecords(
    params,
    params.surface === "configRepair",
  ),
): PluginDoctorContractEntry[] {
  const loadPaths = params.config?.plugins?.load?.paths ?? [];
  if (params.surface === "configRepair" && loadPaths.length > 0) {
    const warning = findUninspectedPluginDiagnostic(
      discoverConfiguredPluginLoadPaths({ loadPaths, env: params.env }).diagnostics,
    );
    if (warning) {
      log.warn(warning.message);
      return [];
    }
  }
  const includeDeferred = params.surface === "configRepair";
  const entries = loadPluginDoctorContractEntries({
    records: includeDeferred
      ? records.filter((record) => !isPluginDoctorMigrationDeferred(record.id))
      : records,
    surface: params.surface,
  });
  if (params.surface !== "configRepair") {
    return entries;
  }
  for (const { channelId, pluginId } of GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA) {
    // Deferred owners retain precedence; trusted official ones can use host listener facts.
    const owner = records.find(
      (record) => record.id === pluginId || record.channels.includes(channelId),
    );
    const supplement =
      params.historicalWebhookListeners &&
      owner?.id === pluginId &&
      owner.trustedOfficialInstall === true
        ? entries.find((entry) => entry.pluginId === pluginId && !entry.historicalWebhookListener)
        : undefined;
    const deferredOfficialOwner =
      params.historicalWebhookListeners &&
      owner?.id === pluginId &&
      owner.trustedOfficialInstall === true &&
      isPluginDoctorMigrationDeferred(pluginId);
    if (
      (isPluginDoctorMigrationDeferred(pluginId) && !params.historicalWebhookListeners) ||
      (!params.historicalWebhookListeners &&
        !Object.hasOwn(params.config?.channels ?? {}, channelId) &&
        !Object.hasOwn(params.config?.plugins?.entries ?? {}, pluginId)) ||
      (owner && !supplement && !deferredOfficialOwner) ||
      (params.pluginIds &&
        !params.pluginIds.includes(channelId) &&
        !params.pluginIds.includes(pluginId))
    ) {
      continue;
    }
    // Installed owners retain config repair; host contracts can supply historical listener facts.
    // Absent external plugins retain the core-version config migration.
    const mod = loadBundledPluginPublicArtifactModuleFromCandidatesSync<PluginDoctorContractModule>(
      {
        dirName: channelId,
        artifactCandidates: ["config-doctor-api.js"],
        env: params.env,
      },
    );
    if (!mod) {
      continue;
    }
    const { summary: _summary, ...contract } = coercePluginDoctorContractModule(mod, [channelId]);
    if (supplement && contract.historicalWebhookListener && contract.normalizeCompatibilityConfig) {
      supplement.historicalWebhookListener = contract.historicalWebhookListener;
      supplement.historicalWebhookNormalizer = contract.normalizeCompatibilityConfig;
    } else if (!owner || deferredOfficialOwner) {
      if (isPluginDoctorMigrationDeferred(pluginId)) {
        const normalize = contract.normalizeHistoricalWebhookConfig;
        if (!contract.historicalWebhookListener || !normalize) {
          continue;
        }
        entries.push({
          pluginId,
          ...contract,
          origin: owner?.origin ?? "bundled",
          rules: [],
          providerRenames: [],
          // Preserve authored endpoints through their owner without other deferred repairs.
          normalizeCompatibilityConfig: normalize,
        });
      } else {
        entries.push({ pluginId, ...contract, providerRenames: [], origin: "bundled" });
      }
    }
  }
  return entries;
}

function loadPluginDoctorContractEntries(params: {
  records: readonly PluginManifestRegistryRecord[];
  surface: PluginDoctorContractSurface;
}): PluginDoctorContractEntry[] {
  return params.records.flatMap((record) => {
    const entry = loadPluginDoctorContractEntry(record, params.surface);
    return entry && !("loadError" in entry) ? [entry] : [];
  });
}
function listPluginDoctorSessionRouteStateOwners(
  records: readonly PluginManifestRegistryRecord[],
): DoctorSessionRouteStateOwner[] {
  const owners = new Map<string, DoctorSessionRouteStateOwner>();
  const manifestOwners = records.flatMap((record) => record.sessionRouteStateOwners ?? []);
  const legacyModuleOwners = loadPluginDoctorContractEntries({
    records: records.filter((record) => record.sessionRouteStateOwners === undefined),
    surface: "sessionRouteStateOwners",
  }).flatMap((entry) => entry.sessionRouteStateOwners);
  for (const owner of [...manifestOwners, ...legacyModuleOwners]) {
    if (!owners.has(owner.id)) {
      owners.set(owner.id, owner);
    }
  }
  return [...owners.values()].toSorted((left, right) => left.id.localeCompare(right.id));
}

/** Resolve plugin-owned agent IDs whose core session stores need migration. */
function listPluginDoctorSessionStoreAgentIds(
  params: PluginDoctorRegistryParams,
  entries: readonly PluginDoctorContractEntry[],
): string[] {
  const cfg = params?.config ?? {};
  const agentIds = new Set<string>();
  for (const entry of entries) {
    let resolved: readonly string[] | undefined;
    try {
      resolved = entry.resolveSessionStoreAgentIds?.({ cfg });
    } catch {
      // A plugin-owned hint must never block core startup migration.
      continue;
    }
    for (const agentId of normalizeTrimmedStringList(resolved)) {
      agentIds.add(agentId);
    }
  }
  return [...agentIds].toSorted();
}

export class PluginDoctorStateMigrationDeclarationError extends Error {}

type PluginDoctorStateMigrationOptions = PluginDoctorRegistryParams & {
  inventory?: PluginDoctorStateMigrationInventory;
  validateDeclarations?: boolean;
  onSelectedPlugin?: (pluginId: string) => void;
  onInspectedPlugin?: (pluginId: string) => void;
  onInspectedStatelessPlugin?: (pluginId: string) => void;
  onUnavailablePlugin?: (pluginId: string, reason: string, declared: boolean) => void;
};

function loadPluginDoctorStateMigrationEntries(
  records: readonly PluginManifestRegistryRecord[],
  {
    validateDeclarations = true,
    onInspectedPlugin,
    onInspectedStatelessPlugin,
    onSelectedPlugin,
    onUnavailablePlugin,
  }: PluginDoctorStateMigrationOptions = {},
): PluginDoctorStateMigrationEntry[] {
  const entries: PluginDoctorStateMigrationEntry[] = [];
  for (const record of records) {
    onSelectedPlugin?.(record.id);
    const modern = loadPluginDoctorContractEntry(record, "stateMigrations");
    const declaration = record.doctorContract?.stateMigrations;
    if (modern && "loadError" in modern) {
      const declared = hasDeclaredStateMigration(declaration);
      if (declared && !onUnavailablePlugin) {
        throw new PluginDoctorStateMigrationDeclarationError(
          `Could not load the Doctor migration contract for plugin "${record.id}": ${modern.loadError}`,
        );
      }
      onUnavailablePlugin?.(record.id, modern.loadError, declared);
      continue;
    }
    const migrations = modern?.stateMigrations ?? [];
    // Validate the whole declaration before callers select a phase or authority.
    // Otherwise an undeclared post-session action can hide behind an empty phase.
    if (
      validateDeclarations &&
      Array.isArray(declaration) &&
      (declaration.length !== migrations.length ||
        declaration.some((action, index) => {
          const migration = migrations[index];
          return (
            action.id !== migration?.id ||
            (action.doctorOnly === true) !== (migration?.doctorOnly === true) ||
            action.phase !== migration?.phase
          );
        }))
    ) {
      throw new PluginDoctorStateMigrationDeclarationError(
        `Refused plugin migrations that do not match the immutable action order and authority declared by ${record.id}.`,
      );
    }
    if (modern?.stateMigrations.length) {
      onInspectedPlugin?.(record.id);
      for (const migration of modern.stateMigrations) {
        entries.push({
          pluginId: modern.pluginId,
          channelIds: record.channels,
          trustedForDurableStores: isTrustedForDurableStores(record),
          migration,
        });
      }
      continue;
    }
    const declaredSurface = declaration === true || Array.isArray(declaration);
    if (declaredSurface || record.channels.length === 0 || record.origin === "bundled") {
      if (modern && !hasDeclaredStateMigration(declaration)) {
        onInspectedStatelessPlugin?.(record.id);
      }
      continue;
    }

    // Released external plugins retain their own setup-entry detector through 2027.1; resolving
    // the winning manifest's validated setupSource avoids loading a shadowed bundled plugin.
    const detector = loadLegacyChannelStateMigrationDetector(record, onInspectedStatelessPlugin);
    if (!detector) {
      if (modern && !record.setupSource) {
        onInspectedStatelessPlugin?.(record.id);
      }
      continue;
    }
    onInspectedPlugin?.(record.id);
    entries.push({
      pluginId: record.id,
      channelIds: record.channels,
      trustedForDurableStores: isTrustedForDurableStores(record),
      migration: definePluginDoctorMigrationFromPlans({
        id: `${record.id}-legacy-channel-state`,
        label: `${record.id} legacy channel state`,
        resolvePlans: detector,
      }),
    });
  }
  return entries;
}

export function resolvePluginDoctorStateMigrationRecords(
  params: PluginDoctorRegistryParams & { artifactPreservingReadOnly?: boolean },
): PluginManifestRegistryRecord[] {
  if (params.pluginIds?.length === 0) {
    return [];
  }
  const registry = params.manifestRegistry ?? discoverConfigWidePluginManifestRegistry(params);
  const candidates = filterPluginDoctorRecordsByScope(registry.plugins, params.pluginIds);
  return filterPluginDoctorStateMigrationRecords(candidates, params.config, params.includeDisabled);
}

function filterPluginDoctorStateMigrationRecords(
  candidates: readonly PluginManifestRegistryRecord[],
  config?: OpenClawConfig,
  includeDisabled = false,
): PluginManifestRegistryRecord[] {
  const records: PluginManifestRegistryRecord[] = [];
  const normalizedConfig = normalizePluginsConfig(config?.plugins);
  for (const record of candidates) {
    if (deferredPluginMigrations.getStore()?.has(record.id)) {
      continue;
    }
    // Config repair intentionally includes disabled plugins; channel state must never be moved
    // after its operator has disabled the owning plugin or every configured channel.
    if (
      !includeDisabled &&
      record.channels.length > 0 &&
      !shouldIncludeChannelSetupFeatureForConfig({
        plugin: record,
        config,
        normalizedConfig,
      })
    ) {
      continue;
    }
    // Trusted bundled non-channel migrations remain available while plugins are globally disabled.
    // Disabled installed owners may be inspected; workspace owners always need activation.
    if (
      (!includeDisabled || record.origin === "workspace") &&
      record.origin !== "bundled" &&
      !isActivatedManifestOwner({ plugin: record, normalizedConfig, rootConfig: config })
    ) {
      continue;
    }
    records.push(record);
  }
  // Alias cleanup can change discovery order without changing migration owners.
  // Stabilize owner order while preserving each owner's declared action order.
  return records.toSorted((left, right) => left.id.localeCompare(right.id));
}

export type PluginDoctorStateMigrationInventory = {
  /** Live selection, retained across maintenance scopes without rediscovery. */
  records?: readonly PluginManifestRegistryRecord[];
  knownPluginIds: string[];
  sessionStoreOwnerPluginIds: string[];
  descriptors: Array<{
    pluginId: string;
    id: string;
    doctorOnly?: true;
    phase?: "after-session-repair";
  }>;
  unresolvedPluginIds: string[];
  resolutionFailure?: { code: string; message: string };
};

/**
 * Read candidate-bundled migration identities without importing Doctor contract modules.
 * Installed plugin artifacts are outside the candidate and copied-state identity boundary;
 * candidate staging must bind them before their descriptors can authorize execution.
 */
function listPluginDoctorStateMigrationInventory(params?: {
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  candidateRoot?: string;
}): PluginDoctorStateMigrationInventory {
  const sessionStoreOwnerPluginIds: string[] = [];
  const descriptors: PluginDoctorStateMigrationInventory["descriptors"] = [];
  const unresolvedPluginIds: string[] = [];
  const candidateBundledRoot = params?.candidateRoot
    ? resolveBundledPluginScanDir({
        packageRoot: path.resolve(params.candidateRoot),
        runningFromBuiltArtifact: true,
      })
    : undefined;
  const bundled = params?.candidateRoot
    ? candidateBundledRoot && !areBundledPluginsDisabled(params.env)
      ? loadBundledPluginManifestRegistry({
          env: { ...params.env, OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS: "1" },
          bundledRoot: candidateBundledRoot,
        }).plugins
      : []
    : loadBundledPluginManifestRegistry({ env: params?.env }).plugins;
  const knownPluginIds = bundled.map((record) => record.id);
  for (const record of filterPluginDoctorStateMigrationRecords(bundled, params?.config)) {
    if (record.doctorContract?.resolveSessionStoreAgentIds === true) {
      sessionStoreOwnerPluginIds.push(record.id);
    }
    const declaration = record.doctorContract?.stateMigrations;
    if (Array.isArray(declaration)) {
      descriptors.push(
        ...declaration.map((migration) => Object.assign({ pluginId: record.id }, migration)),
      );
      continue;
    }
    if (declaration === true) {
      unresolvedPluginIds.push(record.id);
    }
  }
  return { knownPluginIds, sessionStoreOwnerPluginIds, descriptors, unresolvedPluginIds };
}

/** Resolve the bundled action inventory plus every configured owner that is not identity-bound. */
export function resolvePluginDoctorStateMigrationInventory(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  candidateRoot?: string;
  artifactPreservingReadOnly?: boolean;
}): PluginDoctorStateMigrationInventory {
  const inventory = listPluginDoctorStateMigrationInventory(params);
  const hasConfiguredLoadPaths =
    params.config.plugins?.load?.paths?.some((entry) => entry.trim().length > 0) === true;
  let externallySelectedPluginIds = new Set<string>();
  try {
    externallySelectedPluginIds = new Set(
      // Selection and activation differ: a disabled external winner still shadows
      // the bundled artifact, so its bundled actions cannot authorize a copied plan.
      selectPluginDoctorManifestRecords(params)
        .filter((record) => record.origin !== "bundled")
        .map((record) => record.id),
    );
  } catch {
    // Shared-state schema repair owns unreadable registry diagnostics. Keep the bundled and
    // explicitly configured inventory stable so that refusal can close every later receipt.
  }
  const relevantPluginIds = collectRelevantDoctorPluginIds(params.config);
  const knownPluginIds = inventory.knownPluginIds.filter(
    (pluginId) => !externallySelectedPluginIds.has(pluginId),
  );
  const sessionStoreOwnerPluginIds = inventory.sessionStoreOwnerPluginIds.filter(
    (pluginId) => !externallySelectedPluginIds.has(pluginId),
  );
  const descriptors = inventory.descriptors.filter(
    (descriptor) => !externallySelectedPluginIds.has(descriptor.pluginId),
  );
  const describedPluginIds = new Set([
    ...knownPluginIds,
    ...descriptors.map((descriptor) => descriptor.pluginId),
    ...inventory.unresolvedPluginIds,
  ]);
  const unresolvedPluginIds = [
    ...inventory.unresolvedPluginIds,
    ...externallySelectedPluginIds,
    ...relevantPluginIds.filter((pluginId) => !describedPluginIds.has(pluginId)),
  ];
  if (hasConfiguredLoadPaths) {
    // A configured path can override any bundled ID. Its manifest bytes are outside the
    // candidate identity, so no bundled descriptor may authorize the selected artifact.
    unresolvedPluginIds.push("configured-load-paths");
  }
  return {
    knownPluginIds,
    sessionStoreOwnerPluginIds,
    descriptors,
    unresolvedPluginIds: [...new Set(unresolvedPluginIds)].toSorted(),
  };
}

/** Freeze the live registry's selected migration actions before state mutation. */
export type LiveDoctorInventoryParams = {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
};

function resolveLiveDoctorInventoryFromRecords(
  params: PluginDoctorRegistryParams,
  records: readonly PluginManifestRegistryRecord[],
): PluginDoctorStateMigrationInventory {
  const bundledInventory = listPluginDoctorStateMigrationInventory(params);

  const descriptors: PluginDoctorStateMigrationInventory["descriptors"] = [];
  // Keep selected records so Doctor execution can report and defer unavailable plugins.
  const loadOptions = { onUnavailablePlugin() {} };
  for (const record of records) {
    const declaration = record.doctorContract?.stateMigrations;
    if (Array.isArray(declaration)) {
      descriptors.push(
        ...declaration.map((migration) => Object.assign({ pluginId: record.id }, migration)),
      );
      continue;
    }
    descriptors.push(
      ...loadPluginDoctorStateMigrationEntries([record], loadOptions).map(
        ({ pluginId, migration }) =>
          Object.assign(
            { pluginId, id: migration.id },
            migration.doctorOnly === true ? { doctorOnly: true as const } : {},
            migration.phase === "after-session-repair" ? { phase: migration.phase } : {},
          ),
      ),
    );
  }

  return {
    records,
    knownPluginIds: [...new Set([...bundledInventory.knownPluginIds, ...records.map((r) => r.id)])],
    sessionStoreOwnerPluginIds: records
      .filter((record) => record.doctorContract?.resolveSessionStoreAgentIds === true)
      .map((record) => record.id),
    descriptors,
    unresolvedPluginIds: [],
  };
}
