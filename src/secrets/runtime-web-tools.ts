/** Builds web-tool secret metadata from config, plugins, and provider contracts. */
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { coerceSecretRef } from "../config/types.secrets.js";
import { preparePluginMetadataMachineStateAsync } from "../plugins/installed-plugin-index-record-state.js";
import { loadInstalledPluginIndexInstallRecords } from "../plugins/installed-plugin-index-records.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { sortPluginEntriesForAutoDetect } from "../plugins/plugin-entry-order.js";
import { readPluginStateMigrationReadinessAsync } from "../plugins/plugin-state-migration-readiness.js";
import type {
  PluginWebFetchProviderEntry,
  PluginWebSearchProviderEntry,
  WebFetchCredentialResolutionSource,
  WebSearchCredentialResolutionSource,
} from "../plugins/types.js";
import {
  resolveBundledExplicitWebFetchProvidersFromPublicArtifacts,
  resolveBundledExplicitWebSearchProvidersFromPublicArtifacts,
} from "../plugins/web-provider-public-artifacts.explicit.js";
import { createLazyRuntimeSurface } from "../shared/lazy-runtime.js";
import { normalizeSecretInput } from "../utils/normalize-secret-input.js";
import { secretRefKey } from "./ref-contract.js";
import {
  describeSecretResolutionError,
  isProviderScopedSecretResolutionError,
} from "./resolve-errors.js";
import { resolveSecretRefValues } from "./resolve.js";
import {
  associateSecretResolutionErrorOwners,
  isRetryableSecretDegradationReason,
  type DegradedSecretOwner,
  type SecretOwnerRefState,
} from "./runtime-degraded-state.js";
import {
  classifySecretOwnerDegradationState,
  warnDegradedSecretOwner,
} from "./runtime-owner-assignments.js";
import { hasCredentialBearingObjectValue } from "./runtime-secret-scan.js";
import { pushWarning, type ResolverContext, type SecretDefaults } from "./runtime-shared.js";
import { getActiveSecretsRuntimeSnapshotState } from "./runtime-state.js";
import { runtimeWebSecretOwnerId } from "./runtime-web-secret-owner.js";
import type {
  RuntimeWebSecretOwner,
  RuntimeWebUnavailableProvider,
  SecretResolutionResult,
} from "./runtime-web-tools-selection.types.js";
import {
  readConfiguredProviderCredential,
  resolveRuntimeWebProviderSelection,
} from "./runtime-web-tools.shared.js";
import type {
  RuntimeWebDiagnostic,
  RuntimeWebFetchMetadata,
  RuntimeWebToolsMetadata,
} from "./runtime-web-tools.types.js";
import { isExpectedResolvedSecretValue } from "./secret-value.js";
import { isRecord } from "./shared.js";

const loadRuntimeWebToolsFallbackProviders = createLazyRuntimeSurface(
  () => import("./runtime-web-tools-fallback.runtime.js"),
  ({ runtimeWebToolsFallbackProviders }) => runtimeWebToolsFallbackProviders,
);
const loadRuntimeWebToolsPublicArtifacts = createLazyRuntimeSurface(
  () => import("../plugins/web-provider-public-artifacts.js"),
  (mod) => mod,
);
const loadRuntimeWebToolsManifest = createLazyRuntimeSurface(
  () => import("../plugins/plugin-registry.js"),
  (mod) => mod,
);

type FetchConfig = NonNullable<NonNullable<OpenClawConfig["tools"]>["web"]>["fetch"];

type SecretResolutionSource =
  | WebSearchCredentialResolutionSource
  | WebFetchCredentialResolutionSource;

type RuntimeWebProviderFailure = Omit<RuntimeWebUnavailableProvider, "contractDigest"> & {
  contractDigest?: string;
};
type RuntimeWebProviderFailureByRefKey = Map<
  string,
  NonNullable<RuntimeWebUnavailableProvider["providerFailure"]>
>;

function createUnavailableWebProviderOwner(params: {
  kind: "search" | "fetch";
  unavailable: Pick<
    RuntimeWebUnavailableProvider,
    "providerId" | "path" | "refKey" | "reason" | "providerFailure"
  >;
  degradationState?: "cold" | "stale";
}): DegradedSecretOwner {
  return {
    ownerKind: "capability",
    ownerId: runtimeWebSecretOwnerId(params.kind, params.unavailable.providerId),
    state: "unavailable",
    degradationState: params.degradationState ?? "cold",
    paths: [params.unavailable.path],
    refKeys: [params.unavailable.refKey],
    reason: params.unavailable.reason,
    ...(params.unavailable.providerFailure
      ? { providerFailures: [params.unavailable.providerFailure] }
      : {}),
  };
}

function attachWebProviderFailures(
  unavailableProviders: RuntimeWebProviderFailure[],
  providerFailuresByRefKey: RuntimeWebProviderFailureByRefKey,
): void {
  for (const unavailable of unavailableProviders) {
    unavailable.providerFailure = providerFailuresByRefKey.get(unavailable.refKey);
  }
}

function toWebSecretOwnerRefState(
  kind: "search" | "fetch",
  owner: RuntimeWebSecretOwner,
): SecretOwnerRefState {
  return {
    ownerKind: "capability",
    ownerId: runtimeWebSecretOwnerId(kind, owner.providerId),
    refKeys: [owner.refKey],
    contractDigest: owner.contractDigest,
    ...(owner.resolvedValue
      ? { resolvedValues: [{ refKey: owner.refKey, value: owner.resolvedValue }] }
      : {}),
  };
}

function associateWebProviderResolutionError(params: {
  kind: "search" | "fetch";
  config: OpenClawConfig;
  error: unknown;
  unavailableProviders: RuntimeWebProviderFailure[];
  forceColdRefKeys?: ReadonlySet<string>;
}): void {
  const failureByRefKey = new Map(
    params.unavailableProviders.map((unavailable) => [unavailable.refKey, unavailable] as const),
  );
  const owners = params.unavailableProviders.map((unavailable) => {
    const owner = createUnavailableWebProviderOwner({ kind: params.kind, unavailable });
    return {
      ...owner,
      degradationState: classifySecretOwnerDegradationState({
        ownerKind: owner.ownerKind,
        ownerId: owner.ownerId,
        refs: [unavailable.ref],
        config: params.config,
        contractDigest: unavailable.contractDigest,
        forceColdRefKeys: params.forceColdRefKeys,
      }),
      failureMatched: true,
      source: "config" as const,
    };
  });
  const ownerIds = new Set(owners.map((owner) => owner.ownerId));
  const activeCoOwners = (getActiveSecretsRuntimeSnapshotState()?.secretOwners ?? []).flatMap(
    (owner) => {
      if (
        owner.ownerKind !== "capability" ||
        ownerIds.has(owner.ownerId) ||
        (!owner.ownerId.startsWith("web-search:") && !owner.ownerId.startsWith("web-fetch:"))
      ) {
        return [];
      }
      const matches = owner.refKeys.flatMap((refKey) => {
        const unavailable = failureByRefKey.get(refKey);
        return unavailable ? [unavailable] : [];
      });
      const firstMatch = matches[0];
      if (!firstMatch) {
        return [];
      }
      return [
        {
          ownerKind: owner.ownerKind,
          ownerId: owner.ownerId,
          state: "unavailable" as const,
          paths: [],
          refKeys: [...owner.refKeys],
          reason: firstMatch.reason,
          degradationState: classifySecretOwnerDegradationState({
            ownerKind: owner.ownerKind,
            ownerId: owner.ownerId,
            refs: matches.map((match) => match.ref),
            config: params.config,
            contractDigest: owner.contractDigest,
            forceColdRefKeys: params.forceColdRefKeys,
          }),
          failureMatched: true,
          source: "config" as const,
          ...(firstMatch.providerFailure ? { providerFailures: [firstMatch.providerFailure] } : {}),
        },
      ];
    },
  );
  associateSecretResolutionErrorOwners(params.error, [...owners, ...activeCoOwners]);
}

function needsRuntimeWebFetchProviderDiscovery(params: {
  fetch: FetchConfig;
  rawProvider: string;
  hasPluginWebFetchConfig: boolean;
  defaults: SecretDefaults | undefined;
}): boolean {
  if (isRecord(params.fetch) && params.fetch.enabled === false) {
    return false;
  }
  if (params.hasPluginWebFetchConfig) {
    return true;
  }
  if (!isRecord(params.fetch)) {
    return false;
  }
  if (params.rawProvider) {
    return true;
  }
  // Limits-only fetch config must stay on the runtime fast path; credential-shaped values are
  // the signal that provider discovery and SecretRef resolution are actually needed.
  return hasCredentialBearingObjectValue(params.fetch, params.defaults);
}

function hasPluginScopedWebToolConfig(
  config: OpenClawConfig,
  key: "webSearch" | "webFetch",
): boolean {
  const entries = config.plugins?.entries;
  if (!entries) {
    return false;
  }
  return Object.values(entries).some((entry) => {
    if (!isRecord(entry)) {
      return false;
    }
    const pluginConfig = isRecord(entry.config) ? entry.config : undefined;
    return Boolean(pluginConfig?.[key]);
  });
}

function inferSingleBundledPluginScopedWebToolConfigOwner(
  config: OpenClawConfig,
  key: "webSearch" | "webFetch",
): string | undefined {
  const entries = config.plugins?.entries;
  if (!entries) {
    return undefined;
  }
  const matches: string[] = [];
  for (const [pluginId, entry] of Object.entries(entries)) {
    if (!isRecord(entry) || entry.enabled === false) {
      continue;
    }
    const pluginConfig = isRecord(entry.config) ? entry.config : undefined;
    if (!isRecord(pluginConfig?.[key])) {
      continue;
    }
    matches.push(pluginId);
    if (matches.length > 1) {
      return undefined;
    }
  }
  return matches[0];
}

type WebProviderContract = "webSearchProviders" | "webFetchProviders";

async function hasCustomWebProviderPluginRisk(params: {
  contract: WebProviderContract;
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  manifestRecords?: readonly PluginManifestRecord[];
  installRecords: Record<string, PluginInstallRecord>;
}): Promise<boolean> {
  if (Object.keys(params.installRecords).length > 0) {
    return true;
  }

  const plugins = params.config.plugins;
  if (!plugins) {
    return false;
  }
  if (Array.isArray(plugins.load?.paths) && plugins.load.paths.length > 0) {
    return true;
  }
  const { resolveManifestContractPluginIds } = await loadRuntimeWebToolsManifest();
  const bundledPluginIds = new Set<string>(
    resolveManifestContractPluginIds({
      contract: params.contract,
      origin: "bundled",
      config: params.config,
      env: params.env,
      manifestRecords: params.manifestRecords,
    }),
  );
  // Public artifacts are complete only for bundled providers. Any configured non-bundled
  // plugin surface has to fall back to manifest/runtime discovery to avoid hiding providers.
  const hasNonBundledPluginId = (pluginId: string) => !bundledPluginIds.has(pluginId.trim());
  if (Array.isArray(plugins.allow) && plugins.allow.some(hasNonBundledPluginId)) {
    return true;
  }
  if (Array.isArray(plugins.deny) && plugins.deny.some(hasNonBundledPluginId)) {
    return true;
  }
  return Boolean(plugins.entries && Object.keys(plugins.entries).some(hasNonBundledPluginId));
}

function readNonEmptyEnvValue(
  env: NodeJS.ProcessEnv,
  names: string[],
): { value?: string; envVar?: string } {
  for (const envVar of names) {
    const value = normalizeSecretInput(env[envVar]);
    if (value) {
      return { value, envVar };
    }
  }
  return {};
}

function scopeLoadPathFetchCredential(
  provider: PluginWebFetchProviderEntry,
  pluginId: string,
  config: OpenClawConfig,
): PluginWebFetchProviderEntry {
  const credentialPath = `plugins.entries.${pluginId}.config.webFetch.apiKey`;
  const webFetch = config.plugins?.entries?.[pluginId]?.config?.webFetch;
  const apiKey = isRecord(webFetch) ? webFetch.apiKey : undefined;
  const ref = coerceSecretRef(apiKey, config.secrets?.defaults);
  return {
    ...provider,
    credentialPath,
    inactiveSecretPaths: [credentialPath],
    envVars: ref?.source === "env" && provider.envVars.includes(ref.id) ? [ref.id] : [],
    getConfiguredCredentialValue: () => apiKey,
    getCredentialValue: () => undefined,
    getConfiguredCredentialFallback: undefined,
    setConfiguredCredentialValue: (target, value) => {
      const fetch = target.plugins?.entries?.[pluginId]?.config?.webFetch;
      if (isRecord(fetch)) {
        fetch.apiKey = value;
      }
    },
    resolveRuntimeMetadata: undefined,
  };
}

async function resolveBundledWebProviders(params: {
  kind: "search" | "fetch";
  sourceConfig: OpenClawConfig;
  context: ResolverContext;
  configuredBundledPluginId?: string;
  hasCustomPluginRisk: boolean;
  installRecords: Record<string, PluginInstallRecord>;
  loadMigrationReadiness: () => ReturnType<typeof readPluginStateMigrationReadinessAsync>;
}): Promise<Array<PluginWebSearchProviderEntry | PluginWebFetchProviderEntry>> {
  const env = { ...process.env, ...params.context.env };
  const onlyPluginIds =
    params.configuredBundledPluginId !== undefined &&
    (params.kind === "search" || params.configuredBundledPluginId)
      ? [params.configuredBundledPluginId]
      : undefined;
  const origin = onlyPluginIds || !params.hasCustomPluginRisk ? "bundled" : undefined;
  // Explicit bundled hints avoid loading every provider manifest. Custom-plugin risk
  // still uses runtime discovery so installed or path-loaded providers participate.
  if (onlyPluginIds) {
    const resolve =
      params.kind === "search"
        ? resolveBundledExplicitWebSearchProvidersFromPublicArtifacts
        : resolveBundledExplicitWebFetchProvidersFromPublicArtifacts;
    const bundled = resolve({
      onlyPluginIds,
      env,
      manifestRecords: params.context.manifestRegistry?.plugins,
    });
    if (bundled && bundled.length > 0) {
      return bundled;
    }
  } else if (!params.hasCustomPluginRisk) {
    const artifacts = await loadRuntimeWebToolsPublicArtifacts();
    const resolve =
      params.kind === "search"
        ? artifacts.resolveBundledWebSearchProvidersFromPublicArtifacts
        : artifacts.resolveBundledWebFetchProvidersFromPublicArtifacts;
    const bundled = resolve({
      config: params.sourceConfig,
      env,
      manifestRecords: params.context.manifestRegistry?.plugins,
    });
    if (bundled && bundled.length > 0) {
      return bundled;
    }
  }
  const providers = await loadRuntimeWebToolsFallbackProviders();
  const resolve =
    params.kind === "search"
      ? providers.resolvePluginWebSearchProviders
      : providers.resolvePluginWebFetchProviders;
  return resolve({
    config: params.sourceConfig,
    env,
    ...(onlyPluginIds ? { onlyPluginIds } : {}),
    // Fetch credential resolution admits only bundled or verified official providers.
    ...(origin ? { origin } : params.kind === "fetch" ? { sandboxed: true } : {}),
    manifestRecords: params.context.manifestRegistry?.plugins,
    installRecords: params.installRecords,
    pendingStateMigrations: await params.loadMigrationReadiness(),
  });
}

/**
 * Resolves runtime web search/fetch provider metadata and writes selected credentials into a
 * cloned runtime config without mutating the source config.
 */
export async function resolveRuntimeWebTools(params: {
  sourceConfig: OpenClawConfig;
  resolvedConfig: OpenClawConfig;
  context: ResolverContext;
  allowUnavailableSecretOwners?: boolean;
  forceColdRefKeys?: ReadonlySet<string>;
}) {
  const defaults = params.sourceConfig.secrets?.defaults;
  const diagnostics: RuntimeWebDiagnostic[] = [];
  const degradedOwners: DegradedSecretOwner[] = [];
  const secretOwners: SecretOwnerRefState[] = [];
  const providerFailuresByRefKey: RuntimeWebProviderFailureByRefKey = new Map();
  const env = { ...process.env, ...params.context.env };

  const sourceTools = isRecord(params.sourceConfig.tools) ? params.sourceConfig.tools : undefined;
  const sourceWeb = isRecord(sourceTools?.web) ? sourceTools.web : undefined;
  const hasPluginWebSearchConfig = hasPluginScopedWebToolConfig(params.sourceConfig, "webSearch");
  const hasPluginWebFetchConfig = hasPluginScopedWebToolConfig(params.sourceConfig, "webFetch");
  const search = isRecord(sourceWeb?.search) ? sourceWeb.search : undefined;
  const fetch = isRecord(sourceWeb?.fetch) ? (sourceWeb.fetch as FetchConfig) : undefined;
  const webTools: RuntimeWebToolsMetadata = {
    search: { providerSource: "none", diagnostics: [] },
    fetch: { providerSource: "none", diagnostics: [] },
    diagnostics,
  };
  const result = { metadata: webTools, degradedOwners, secretOwners };
  if (!search && !fetch && !hasPluginWebSearchConfig && !hasPluginWebFetchConfig) {
    return result;
  }
  let installRecords: Record<string, PluginInstallRecord> | undefined;
  let migrationReadiness: ReturnType<typeof readPluginStateMigrationReadinessAsync> | undefined;
  const loadMigrationReadiness = () =>
    (migrationReadiness ??= readPluginStateMigrationReadinessAsync({ env }));
  for (const kind of ["search", "fetch"] as const) {
    const toolConfig = kind === "search" ? search : fetch;
    const rawProvider = normalizeLowercaseStringOrEmpty(toolConfig?.provider);
    const contract = kind === "search" ? "webSearchProviders" : "webFetchProviders";
    const discoverProviders =
      kind === "search"
        ? search || hasPluginWebSearchConfig
        : needsRuntimeWebFetchProviderDiscovery({
            fetch,
            rawProvider,
            hasPluginWebFetchConfig,
            defaults,
          });
    if (!discoverProviders) {
      continue;
    }
    if (!installRecords) {
      const activateDiscovery = await preparePluginMetadataMachineStateAsync({ env });
      installRecords = await loadInstalledPluginIndexInstallRecords({ env });
      activateDiscovery();
    }
    const hasCustomPluginRisk = await hasCustomWebProviderPluginRisk({
      contract,
      config: params.sourceConfig,
      env,
      manifestRecords: params.context.manifestRegistry?.plugins,
      installRecords,
    });
    let configuredBundledPluginIdHint: string | undefined;
    if (kind === "search" && hasPluginWebSearchConfig && !hasCustomPluginRisk) {
      if (rawProvider) {
        const entry = params.sourceConfig.plugins?.entries?.[rawProvider];
        if (isRecord(entry) && entry.enabled !== false) {
          const pluginConfig = isRecord(entry.config) ? entry.config : undefined;
          if (isRecord(pluginConfig?.webSearch)) {
            configuredBundledPluginIdHint = rawProvider;
          }
        }
      }
      configuredBundledPluginIdHint ??= inferSingleBundledPluginScopedWebToolConfigOwner(
        params.sourceConfig,
        "webSearch",
      );
    }
    const metadata = webTools[kind];
    const isSearch = kind === "search";
    let configuredBundledPluginId = configuredBundledPluginIdHint;
    const resolveManifestOwner = async (origin: "bundled" | "config") => {
      const { resolveManifestContractOwnerPluginId } = await loadRuntimeWebToolsManifest();
      return resolveManifestContractOwnerPluginId({
        contract,
        value: rawProvider,
        origin,
        config: params.sourceConfig,
        env: { ...process.env, ...params.context.env },
        manifestRecords: params.context.manifestRegistry?.plugins,
      });
    };
    const providerInstallRecords = installRecords;
    const resolveProviders = async () =>
      sortPluginEntriesForAutoDetect(
        await resolveBundledWebProviders({
          kind,
          sourceConfig: params.sourceConfig,
          context: params.context,
          configuredBundledPluginId,
          hasCustomPluginRisk,
          installRecords: providerInstallRecords,
          loadMigrationReadiness,
        }),
      );
    if (!configuredBundledPluginId && rawProvider) {
      configuredBundledPluginId = await resolveManifestOwner("bundled");
    }
    let allProviders = await resolveProviders();
    let sandboxProviders: typeof allProviders | undefined;
    let mirrorCredentialPath = true;
    if (
      rawProvider &&
      configuredBundledPluginIdHint &&
      configuredBundledPluginId &&
      !allProviders.some((provider) => provider.id === rawProvider)
    ) {
      configuredBundledPluginId = undefined;
    }
    if (
      rawProvider &&
      !configuredBundledPluginId &&
      !allProviders.some((provider) => provider.id === rawProvider)
    ) {
      configuredBundledPluginId = await resolveManifestOwner("bundled");
      allProviders = await resolveProviders();
    }
    if (
      kind === "fetch" &&
      rawProvider &&
      params.sourceConfig.plugins?.load?.paths?.length &&
      !allProviders.some((provider) => provider.id === rawProvider)
    ) {
      const configuredPluginId = await resolveManifestOwner("config");
      if (configuredPluginId) {
        const { resolvePluginWebFetchProviders } = await loadRuntimeWebToolsFallbackProviders();
        const configuredProviders = await resolvePluginWebFetchProviders({
          config: params.sourceConfig,
          env,
          origin: "config",
          onlyPluginIds: [configuredPluginId],
          manifestRecords: params.context.manifestRegistry?.plugins,
          installRecords: providerInstallRecords,
          pendingStateMigrations: await loadMigrationReadiness(),
        });
        const selected = configuredProviders.find(
          (provider) => provider.id === rawProvider && provider.pluginId === configuredPluginId,
        );
        if (selected) {
          // Keep the original trusted candidates separate: the host selection must never
          // participate in sandbox auto-detection or mark its fallback credential inactive.
          sandboxProviders = allProviders;
          // Plugin IDs may contain dots. Only the scoped literal-entry setter may write.
          mirrorCredentialPath = false;
          allProviders = [
            scopeLoadPathFetchCredential(selected, configuredPluginId, params.sourceConfig),
          ];
        }
      }
    }
    const hasConfiguredSurface =
      Boolean(toolConfig) ||
      allProviders.some(
        (provider) =>
          !(isSearch && provider.requiresCredential === false) &&
          (readConfiguredProviderCredential({
            provider,
            config: params.sourceConfig,
            toolConfig,
          }) !== undefined ||
            provider.getConfiguredCredentialFallback?.(params.sourceConfig)?.value !== undefined),
      );
    const providers = hasConfiguredSurface || !isSearch ? allProviders : [];
    const configuredProvider =
      rawProvider &&
      (isSearch ? providers : allProviders).some((provider) => provider.id === rawProvider)
        ? rawProvider
        : undefined;
    const invalidConfiguredProvider = isSearch && Boolean(rawProvider) && !configuredProvider;
    if (rawProvider && !configuredProvider) {
      const diagnostic = {
        code: isSearch
          ? "WEB_SEARCH_PROVIDER_INVALID_AUTODETECT"
          : "WEB_FETCH_PROVIDER_INVALID_AUTODETECT",
        message: invalidConfiguredProvider
          ? `tools.web.${kind}.provider is "${rawProvider}". No provider will be selected.`
          : `tools.web.${kind}.provider is "${rawProvider}". Falling back to auto-detect precedence.`,
        path: `tools.web.${kind}.provider`,
      } satisfies RuntimeWebDiagnostic;
      diagnostics.push(diagnostic);
      metadata.diagnostics.push(diagnostic);
      pushWarning(params.context, {
        code: diagnostic.code,
        path: diagnostic.path,
        message: diagnostic.message,
      });
    }

    const selectionParams = {
      kind,
      toolConfig,
      enabled: hasConfiguredSurface && !invalidConfiguredProvider && toolConfig?.enabled !== false,
      providers,
      configuredProvider,
      metadata,
      diagnostics,
      sourceConfig: params.sourceConfig,
      resolvedConfig: params.resolvedConfig,
      context: params.context,
      defaults,
      allowUnavailableProviders: params.allowUnavailableSecretOwners,
      onUnavailableProviders: (error) => {
        attachWebProviderFailures(error.unavailableProviders, providerFailuresByRefKey);
        associateWebProviderResolutionError({
          kind,
          config: params.sourceConfig,
          error,
          forceColdRefKeys: params.forceColdRefKeys,
          unavailableProviders: error.unavailableProviders,
        });
      },
      resolveSecretInput: async (
        input,
      ): Promise<SecretResolutionResult<SecretResolutionSource>> => {
        const { value, providerId, path, envVars, contractDigest } = input;
        const { sourceConfig, context, forceColdRefKeys } = params;
        // Provider credential callbacks retain their shipped unknown-valued input contract.
        const ref = coerceSecretRef(value, defaults);

        if (!ref) {
          const configValue = normalizeSecretInput(value);
          if (configValue) {
            return {
              value: configValue,
              source: "config",
              secretRefConfigured: false,
            };
          }
          const fallback = readNonEmptyEnvValue(context.env, envVars);
          if (fallback.value) {
            return {
              value: fallback.value,
              source: "env",
              fallbackEnvVar: fallback.envVar,
              secretRefConfigured: false,
            };
          }
          return {
            source: "missing",
            secretRefConfigured: false,
          };
        }

        const associateFailure = (error: unknown, reason: RuntimeWebProviderFailure["reason"]) => {
          associateWebProviderResolutionError({
            kind,
            config: sourceConfig,
            error,
            forceColdRefKeys,
            unavailableProviders: [
              {
                providerId,
                path,
                ref,
                refKey: secretRefKey(ref),
                reason,
                contractDigest,
              },
            ],
          });
        };

        let resolvedFromRef: string | undefined;
        let unresolvedRefReason: SecretResolutionResult<SecretResolutionSource>["unresolvedRefReason"];

        if (kind === "fetch" && ref.source === "env" && !envVars.includes(ref.id)) {
          throw new Error(`${path} SecretRef is not allowed for this provider.`);
        } else {
          try {
            const resolved = await resolveSecretRefValues([ref], {
              config: sourceConfig,
              env: context.env,
              cache: context.cache,
              manifestRegistry: context.manifestRegistry,
            });
            const resolvedValue = resolved.get(secretRefKey(ref));
            if (!isExpectedResolvedSecretValue(resolvedValue, "string")) {
              const error = new Error(`${path} resolved to a non-string or empty value.`);
              associateFailure(error, "resolved secret value was invalid");
              throw error;
            }
            resolvedFromRef = normalizeSecretInput(resolvedValue);
          } catch (error) {
            const reason = describeSecretResolutionError(error);
            if (!reason || !isRetryableSecretDegradationReason(reason)) {
              // Invalid provider config or resolved values are structural failures. They must fail
              // activation before publishing an owner degradation that could imply retryability.
              if (reason) {
                associateFailure(error, reason);
              }
              throw error;
            }
            unresolvedRefReason = reason;
            if (isProviderScopedSecretResolutionError(error)) {
              providerFailuresByRefKey.set(secretRefKey(ref), {
                source: error.source,
                provider: error.provider,
              });
            }
          }
        }

        return {
          ...(resolvedFromRef
            ? { value: resolvedFromRef, source: "secretRef" as const }
            : { source: "missing" as const, unresolvedRefReason }),
          secretRef: ref,
          secretRefKey: secretRefKey(ref),
          secretRefConfigured: true,
        };
      },
    } satisfies Parameters<typeof resolveRuntimeWebProviderSelection>[0];
    const selection = await resolveRuntimeWebProviderSelection({
      ...selectionParams,
      mirrorCredentialPath,
    });
    let preparedSandbox: RuntimeWebFetchMetadata | undefined;
    if (sandboxProviders) {
      const sandboxMetadata: RuntimeWebFetchMetadata = {
        providerSource: "none",
        diagnostics: [],
      };
      const sandbox = await resolveRuntimeWebProviderSelection({
        ...selectionParams,
        providers: sandboxProviders,
        configuredProvider: undefined,
        metadata: sandboxMetadata,
        diagnostics: [],
      });
      // Even an empty selection identifies a host-only pin without runtime discovery.
      preparedSandbox = sandboxMetadata;
      selection.secretOwners.push(...sandbox.secretOwners);
      selection.unavailableProviders.push(...sandbox.unavailableProviders);
    }
    attachWebProviderFailures(selection.unavailableProviders, providerFailuresByRefKey);
    const {
      sourceConfig: degradationConfig,
      context: degradationContext,
      forceColdRefKeys: degradationForceColdRefKeys,
    } = params;
    for (const unavailable of selection.unavailableProviders) {
      let degradationState = classifySecretOwnerDegradationState({
        ownerKind: "capability",
        ownerId: runtimeWebSecretOwnerId(kind, unavailable.providerId),
        refs: [unavailable.ref],
        config: degradationConfig,
        contractDigest: unavailable.contractDigest,
        forceColdRefKeys: degradationForceColdRefKeys,
      });
      if (degradationState === "stale") {
        const active = getActiveSecretsRuntimeSnapshotState();
        const activeOwner = active?.secretOwners?.find(
          (entry) =>
            entry.ownerKind === "capability" &&
            entry.ownerId === runtimeWebSecretOwnerId(kind, unavailable.providerId),
        );
        const value = activeOwner?.resolvedValues?.find(
          (entry) => entry.refKey === unavailable.refKey,
        )?.value;
        try {
          if (typeof value !== "string" || !unavailable.restoreResolvedValue) {
            throw new Error("last-known-good web credential is unavailable");
          }
          unavailable.restoreResolvedValue(value);
          unavailable.resolvedValue = value;
          const selectedOwner = selection.secretOwners.find(
            (entry) =>
              entry.providerId === unavailable.providerId && entry.refKey === unavailable.refKey,
          );
          if (selectedOwner) {
            selectedOwner.resolvedValue = value;
          }
          if (sandboxProviders && unavailable.providerId !== configuredProvider) {
            const previous = active?.webTools.fetch.sandbox;
            if (previous?.selectedProvider === unavailable.providerId) {
              preparedSandbox = previous;
            }
          } else {
            const activeMetadata =
              kind === "search" ? active?.webTools.search : active?.webTools.fetch;
            if (!activeMetadata) {
              throw new Error("last-known-good web metadata is unavailable");
            }
            for (const key of Object.keys(metadata)) {
              delete (metadata as Record<string, unknown>)[key];
            }
            Object.assign(metadata, activeMetadata);
            if (kind === "fetch") {
              delete webTools.fetch.sandbox;
            }
          }
        } catch {
          degradationState = "cold";
        }
      }
      const owner = createUnavailableWebProviderOwner({ kind, unavailable, degradationState });
      degradedOwners.push(owner);
      warnDegradedSecretOwner(degradationContext, owner);
    }
    // Publish independently: restoring a stale host must not restore its old sandbox choice.
    if (preparedSandbox) {
      webTools.fetch.sandbox = preparedSandbox;
    }
    for (const owner of selection.secretOwners) {
      secretOwners.push(toWebSecretOwnerRefState(kind, owner));
    }
  }

  return result;
}
