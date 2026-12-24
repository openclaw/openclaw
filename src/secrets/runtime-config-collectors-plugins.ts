import { isDeepStrictEqual } from "node:util";
import { resolveConfigWidePluginManifestRegistry } from "../config/io.plugin-metadata.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { coerceSecretRef } from "../config/types.secrets.js";
import {
  collectPluginConfigContractMatches,
  resolvePluginConfigContractsById,
} from "../plugins/config-contracts.js";
import { normalizePluginsConfig, resolveEnableState } from "../plugins/config-state.js";
import type { PluginOrigin } from "../plugins/plugin-origin.types.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";
import { getPath, setPathExistingStrict } from "./path-utils.js";
import { hasPluginConfigValues, hasSecretRefCandidate } from "./runtime-secret-scan.js";
import {
  collectCanonicalSecretInputAssignment as collectSecretInputAssignment,
  type ResolverContext,
  type SecretDefaults,
} from "./runtime-shared.js";
import { isRecord, parseDotPath } from "./shared.js";

export function collectPluginConfigAssignments(params: {
  config: OpenClawConfig;
  defaults: SecretDefaults | undefined;
  context: ResolverContext;
  loadablePluginOrigins?: ReadonlyMap<string, PluginOrigin>;
}): void {
  const entries = params.config.plugins?.entries;
  const configuredEntries = isRecord(entries)
    ? Object.entries(entries).filter(([, entry]) => hasPluginConfigValues(entry))
    : [];
  if (configuredEntries.length === 0) {
    return;
  }

  const normalizedConfig = normalizePluginsConfig(params.config.plugins);
  const manifestRegistry =
    params.context.manifestRegistry ??
    resolveConfigWidePluginManifestRegistry({
      config: params.config,
      env: params.context.env,
    });
  const bundledLoadablePluginIds = params.context.manifestRegistry
    ? []
    : [...(params.loadablePluginOrigins?.entries() ?? [])]
        .filter(([, origin]) => origin === "bundled")
        .map(([pluginId]) => pluginId);
  const pluginContracts = resolvePluginConfigContractsById({
    config: params.config,
    env: params.context.env,
    fallbackToBundledMetadataForResolvedBundled: !params.context.manifestRegistry,
    fallbackBundledPluginIds: bundledLoadablePluginIds,
    pluginIds: configuredEntries.map(([pluginId]) => pluginId),
    manifestRegistry,
  });

  for (const [pluginId, entry] of configuredEntries) {
    const metadata = pluginContracts.get(pluginId);
    if (!metadata?.configContracts.secretInputs?.paths.length) {
      continue;
    }
    const secretInputs = metadata.configContracts.secretInputs;
    const pluginConfig = entry.config;

    const pluginOrigin = params.loadablePluginOrigins?.get(pluginId);
    const resolvedOrigin = pluginOrigin ?? metadata.origin;
    const enableState =
      params.loadablePluginOrigins && !pluginOrigin
        ? { enabled: false, reason: "plugin is not loadable (stale config entry)." }
        : resolveEnableState(
            pluginId,
            resolvedOrigin,
            normalizedConfig,
            resolvedOrigin === "bundled" ? secretInputs.bundledDefaultEnabled : undefined,
          );
    const inactiveReason = enableState.reason ?? "plugin is disabled.";
    const pluginConfigPath = formatConcreteConfigPath(["plugins", "entries", pluginId, "config"]);
    const seenPaths = new Set<string>();
    for (const secretPath of secretInputs.paths) {
      for (const match of collectPluginConfigContractMatches({
        root: pluginConfig,
        pathPattern: secretPath.path,
      })) {
        const relativePath = match.path.startsWith("[") ? match.path : `.${match.path}`;
        const fullPath = `${pluginConfigPath}${relativePath}`;
        if (seenPaths.has(fullPath)) {
          continue;
        }
        seenPaths.add(fullPath);
        const ownerContract = secretPath.ownerKind === "route" ? pluginConfig : undefined;

        collectSecretInputAssignment({
          value: match.value,
          path: fullPath,
          expected: secretPath.expected ?? "string",
          defaults: params.defaults,
          context: params.context,
          active: enableState.enabled,
          inactiveReason: `plugin "${pluginId}": ${inactiveReason}`,
          ...(secretPath.ownerKind
            ? {
                owner: {
                  ownerKind: secretPath.ownerKind,
                  ownerId: fullPath,
                  requiredForGateway: false,
                  disposition: "isolate" as const,
                  ...(ownerContract ? { contract: ownerContract } : {}),
                },
              }
            : {}),
          apply: (value) => {
            Reflect.set(match.parent, match.key, value);
          },
        });
      }
    }
  }
}

export async function collectStandaloneWebFetchAssignments(
  params: Parameters<typeof collectPluginConfigAssignments>[0],
): Promise<void> {
  const { config, context, defaults, loadablePluginOrigins } = params;
  const fetch = config.tools?.web?.fetch;
  const selected = fetch?.enabled === false ? undefined : fetch?.provider?.trim().toLowerCase();
  const primaryOwners = new Set<string>();
  const siblingOwners = new Map<string, "standalone-file" | "web-fallback">();
  for (const [id, entry] of Object.entries(config.plugins?.entries ?? {})) {
    if (entry?.enabled === false || (loadablePluginOrigins && !loadablePluginOrigins.has(id))) {
      continue;
    }
    const pluginConfig = entry?.config;
    if (hasSecretRefCandidate(pluginConfig?.webFetch, defaults)) {
      primaryOwners.add(id);
    }
    const sibling = isRecord(pluginConfig?.webSearch)
      ? coerceSecretRef(pluginConfig.webSearch.apiKey, defaults)
      : undefined;
    if (sibling?.source === "file") {
      siblingOwners.set(id, "standalone-file");
    } else if (
      sibling &&
      fetch?.enabled !== false &&
      (selected || isRecord(pluginConfig?.webFetch))
    ) {
      siblingOwners.set(id, "web-fallback");
    }
  }
  if (!primaryOwners.size && !siblingOwners.size) {
    return;
  }
  const registry =
    context.manifestRegistry ??
    resolveConfigWidePluginManifestRegistry({ config: context.sourceConfig, env: context.env });
  const policy = normalizePluginsConfig(config.plugins);
  const hasLoadableSelectedOwner =
    selected &&
    registry.plugins.some(
      (p) =>
        p.contracts?.webFetchProviders?.includes(selected) &&
        (!loadablePluginOrigins || loadablePluginOrigins.has(p.id)) &&
        resolveEnableState(p.id, p.origin, policy).enabled,
    );
  const usesSibling = (id: string) =>
    siblingOwners.get(id) === "standalone-file" ||
    (!hasLoadableSelectedOwner && siblingOwners.has(id));
  const owners = registry.plugins.filter(
    (p) =>
      (primaryOwners.has(p.id) || usesSibling(p.id)) &&
      (p.origin === "bundled" || p.trustedOfficialInstall) &&
      p.contracts?.tools?.length &&
      p.contracts.webFetchProviders?.some((id) => id !== selected) &&
      resolveEnableState(p.id, p.origin, policy).enabled,
  );
  if (!owners.length) {
    return;
  }
  const { resolvePluginWebFetchProvidersAsync } =
    await import("../plugins/web-fetch-providers.runtime.js");
  const providers = await resolvePluginWebFetchProvidersAsync({
    config: context.sourceConfig,
    env: context.env,
    onlyPluginIds: owners.map((p) => p.id),
    origin: "bundled-or-official",
    manifestRecords: registry.plugins,
  });
  const assigned = new Set(context.assignments.map((a) => a.path));
  for (const provider of providers) {
    const owner = owners.find(
      (p) => p.id === provider.pluginId && p.contracts?.webFetchProviders?.includes(provider.id),
    );
    if (provider.id === selected || !owner) {
      continue;
    }
    let path = provider.credentialPath;
    let segments = parseDotPath(path);
    if (
      segments.length < 6 ||
      segments[0] !== "plugins" ||
      segments[1] !== "entries" ||
      segments[2] !== provider.pluginId ||
      segments[3] !== "config" ||
      segments[4] !== "webFetch"
    ) {
      continue;
    }
    let value = getPath(config, segments);
    if (
      value === undefined &&
      usesSibling(provider.pluginId) &&
      owner.contracts?.webSearchProviders?.length
    ) {
      segments = [...segments.slice(0, 4), "webSearch", "apiKey"];
      path = formatConcreteConfigPath(segments);
      const fallback = provider.getConfiguredCredentialFallback?.(context.sourceConfig);
      if (fallback?.path !== path) {
        continue;
      }
      value = getPath(config, segments);
      if (!isDeepStrictEqual(value, fallback.value)) {
        continue;
      }
    }
    const ref = coerceSecretRef(value, defaults);
    if (
      assigned.has(path) ||
      !ref ||
      (ref.source === "env" && !provider.envVars.includes(ref.id))
    ) {
      continue;
    }
    collectSecretInputAssignment({
      value,
      path,
      expected: "string",
      defaults,
      context,
      owner: {
        ownerKind: "capability",
        ownerId: path,
        requiredForGateway: false,
        disposition: "isolate",
      },
      apply: (resolved) => {
        setPathExistingStrict(config, segments, resolved);
      },
    });
    assigned.add(path);
  }
}
