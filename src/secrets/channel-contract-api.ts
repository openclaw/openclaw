/** Loads channel secret contract APIs from bundled and external plugin artifacts. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfigWidePluginManifestRegistry } from "../config/io.plugin-metadata.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { openRootFileSync } from "../infra/boundary-file-read.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import { shouldRejectHardlinkedPluginFiles } from "../plugins/hardlink-policy.js";
import {
  isActivatedManifestOwner,
  isManifestOwnerTrustedForInspection,
} from "../plugins/manifest-owner-policy.js";
import type { PluginManifestRecord, PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { pluginCacheExistsSync } from "../plugins/plugin-cache-files.js";
import { getPluginCacheRoot } from "../plugins/plugin-cache.js";
import { getCachedPluginModuleLoader } from "../plugins/plugin-module-loader-cache.js";
import type { PluginOrigin } from "../plugins/plugin-origin.types.js";
import { loadBundledPluginPublicArtifactModuleFromCandidatesSync } from "../plugins/public-surface-loader.js";
import { loadOfficialExternalChannelSecretContractApi } from "./official-external-channel-secret-contract.js";
import type { ResolverContext, SecretDefaults } from "./runtime-shared.js";
import type { SecretTargetRegistryEntry } from "./target-registry-types.js";

type BundledChannelSecretContractApi = {
  collectRuntimeConfigAssignments?: (params: {
    config: OpenClawConfig;
    defaults: SecretDefaults | undefined;
    context: ResolverContext;
  }) => void;
  secretTargetRegistryEntries?: readonly SecretTargetRegistryEntry[];
};

const CONTRACT_API_EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"] as const;
const CURRENT_MODULE_PATH = fileURLToPath(import.meta.url);
const RUNNING_FROM_BUILT_ARTIFACT =
  CURRENT_MODULE_PATH.includes(`${path.sep}dist${path.sep}`) ||
  CURRENT_MODULE_PATH.includes(`${path.sep}dist-runtime${path.sep}`);

function loadBundledChannelSecretContractApi(
  channelId: string,
): BundledChannelSecretContractApi | undefined {
  return (
    loadBundledPluginPublicArtifactModuleFromCandidatesSync<BundledChannelSecretContractApi>({
      dirName: channelId,
      artifactCandidates: ["secret-contract-api.js"],
    }) ?? undefined
  );
}

function orderedContractApiExtensions(): readonly string[] {
  return RUNNING_FROM_BUILT_ARTIFACT
    ? CONTRACT_API_EXTENSIONS
    : ([...CONTRACT_API_EXTENSIONS.slice(3), ...CONTRACT_API_EXTENSIONS.slice(0, 3)] as const);
}

function resolvePluginContractApiPath(record: PluginManifestRecord): string | null {
  const { rootDir } = record;
  const artifacts = getPluginCacheRoot(rootDir).artifacts;
  const bundled = record.origin === "bundled";
  const key = bundled ? "bundled-channel-secret-contract" : "channel-secret-contract";
  const cached = artifacts.get(key);
  if (cached !== undefined) {
    return cached?.modulePath ?? null;
  }
  // Compiled npm-published plugins place their public artifacts under <rootDir>/dist/
  // (per package.json `openclaw.runtimeExtensions`), while flat-layout plugins keep
  // them at <rootDir>/. Search both, preferring dist/ when running from built openclaw
  // artifacts and rootDir/ when running from source.
  const searchDirs = RUNNING_FROM_BUILT_ARTIFACT
    ? [path.join(rootDir, "dist"), rootDir]
    : [rootDir, path.join(rootDir, "dist")];
  for (const basename of bundled
    ? ["secret-contract-api"]
    : ["secret-contract-api", "contract-api"]) {
    for (const dir of searchDirs) {
      for (const extension of orderedContractApiExtensions()) {
        const candidate = path.join(dir, `${basename}${extension}`);
        if (pluginCacheExistsSync(candidate)) {
          artifacts.set(key, { modulePath: candidate, boundaryRoot: rootDir });
          return candidate;
        }
      }
    }
  }
  artifacts.set(key, null);
  return null;
}

type InspectChannelContract = {
  load: (record: PluginManifestRecord, modulePath: string) => unknown;
  needsPreparation: (error: unknown) => boolean;
};

function loadChannelSecretContractFromRecord(
  record: PluginManifestRecord,
  env: NodeJS.ProcessEnv = process.env,
  options?: { throwOnLoadError?: boolean; inspect?: InspectChannelContract },
): BundledChannelSecretContractApi | undefined {
  const inspect = options?.inspect;
  const throwOnLoadError = options?.throwOnLoadError;
  const contractPath = resolvePluginContractApiPath(record);
  if (!contractPath) {
    return undefined;
  }
  const artifacts = getPluginCacheRoot(record.rootDir).artifacts;
  const rejectHardlinks = shouldRejectHardlinkedPluginFiles({
    origin: record.origin,
    rootDir: record.rootDir,
    env,
  });
  const boundary = `channel-secret-contract:validated:${rejectHardlinks}:${contractPath}`;
  let validated = artifacts.get(boundary);
  if (validated === undefined) {
    const opened = openRootFileSync({
      absolutePath: contractPath,
      rootPath: record.rootDir,
      boundaryLabel: "plugin root",
      rejectHardlinks,
      skipLexicalRootCheck: true,
    });
    if (opened.ok) {
      fs.closeSync(opened.fd);
      validated = { modulePath: opened.path, boundaryRoot: record.rootDir };
    } else {
      validated = null;
    }
    artifacts.set(boundary, validated);
  }
  if (!validated) {
    if (throwOnLoadError) {
      throw new Error(`Unable to open channel secret contract for ${record.id}`);
    }
    return undefined;
  }
  try {
    const mod = (
      inspect
        ? inspect.load(record, validated.modulePath)
        : getCachedPluginModuleLoader({
            modulePath: validated.modulePath,
            importerUrl: import.meta.url,
          })(validated.modulePath)
    ) as BundledChannelSecretContractApi;
    if (mod.collectRuntimeConfigAssignments || mod.secretTargetRegistryEntries) {
      return mod;
    }
  } catch (error) {
    if (throwOnLoadError || inspect?.needsPreparation(error)) {
      throw error;
    }
  }
  return undefined;
}

function recordOwnsChannel(record: PluginManifestRecord, channelId: string): boolean {
  return (
    record.channels.includes(channelId) ||
    Object.hasOwn(record.channelConfigs ?? {}, channelId) ||
    record.channelCatalogMeta?.id === channelId ||
    record.packageChannel?.id === channelId
  );
}

type ChannelSecretContractParams = {
  channelId: string;
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  loadablePluginOrigins?: ReadonlyMap<string, PluginOrigin>;
  bundledOnly?: boolean;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
};

export function loadChannelSecretContractApi(
  params: ChannelSecretContractParams,
): BundledChannelSecretContractApi | undefined {
  const bundled = loadBundledChannelSecretContractApi(params.channelId);
  // Runtime selection takes precedence over manifest fallback, including local overrides.
  return bundled || params.bundledOnly ? bundled : loadChannelSecretContractFromManifest(params);
}

/** Inspect the candidate inventory independently of the Gateway's live channel instances. */
export async function inspectChannelSecretContractApi(
  params: Omit<ChannelSecretContractParams, "bundledOnly">,
) {
  const {
    getPluginSetupModuleLoader,
    PluginSetupPreparationRequiredError,
    withPreparedPluginSetupRead,
  } = await import("../plugins/plugin-setup-module.js");
  return withPreparedPluginSetupRead(() =>
    loadChannelSecretContractFromManifest(params, {
      load(record, source) {
        const load = getPluginSetupModuleLoader(record, source, record.rootDir, {
          stateOperations: false,
        });
        return load.initialize(() => load(source));
      },
      needsPreparation: (error) => error instanceof PluginSetupPreparationRequiredError,
    }),
  );
}

function loadChannelSecretContractFromManifest(
  params: ChannelSecretContractParams,
  inspect?: InspectChannelContract,
): BundledChannelSecretContractApi | undefined {
  const env = params.env ?? process.env;
  const officialFallback = loadOfficialExternalChannelSecretContractApi(params.channelId);
  let records: PluginManifestRecord[];
  try {
    const channelId = params.channelId;
    const config = params.config;
    const normalizedConfig = normalizePluginsConfig(config.plugins);
    const loadablePluginOrigins = params.loadablePluginOrigins;
    const manifestRegistry =
      params.manifestRegistry ?? resolveConfigWidePluginManifestRegistry({ config, env });
    const eligible = inspect ? isActivatedManifestOwner : isManifestOwnerTrustedForInspection;
    records = manifestRegistry.plugins
      .filter((record) => inspect !== undefined || record.origin !== "bundled")
      .filter((record) => recordOwnsChannel(record, channelId))
      .filter((plugin) => eligible({ plugin, normalizedConfig, rootConfig: config }))
      .filter((record) => !loadablePluginOrigins || loadablePluginOrigins.has(record.id))
      .toSorted((left, right) => {
        if (left.id === channelId && right.id !== channelId) {
          return -1;
        }
        if (right.id === channelId && left.id !== channelId) {
          return 1;
        }
        return left.id.localeCompare(right.id);
      });
  } catch (error) {
    // Catalog contracts are process-stable fallbacks when plugin metadata is unavailable.
    if (!inspect && officialFallback) {
      return officialFallback;
    }
    throw error;
  }
  for (const record of records) {
    const contract = loadChannelSecretContractFromRecord(record, env, { inspect });
    if (contract) {
      return contract;
    }
  }
  return officialFallback;
}

export function loadChannelSecretContractApiForRecord(
  record: PluginManifestRecord,
  options?: { throwOnLoadError?: boolean },
): BundledChannelSecretContractApi | undefined {
  if (record.origin === "bundled") {
    return loadBundledChannelSecretContractApi(record.id);
  }
  return loadChannelSecretContractFromRecord(record, process.env, options);
}
