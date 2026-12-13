import { resolveConfigWidePluginManifestRegistry } from "../config/io.plugin-metadata.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  collectPluginConfigContractMatches,
  resolvePluginConfigContractsById,
} from "../plugins/config-contracts.js";
import { normalizePluginsConfig, resolveEnableState } from "../plugins/config-state.js";
import type { PluginOrigin } from "../plugins/plugin-origin.types.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";
import { hasPluginConfigValues } from "./runtime-secret-scan.js";
import {
  collectCanonicalSecretInputAssignment as collectSecretInputAssignment,
  type ResolverContext,
  type SecretDefaults,
} from "./runtime-shared.js";
import { isRecord } from "./shared.js";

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
