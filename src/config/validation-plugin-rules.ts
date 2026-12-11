// Applies metadata defaults and plugin-dependent rules to a core-validated config.
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { listAgentEntriesWithSource } from "../agents/agent-scope.js";
import { normalizeChatChannelId } from "../channels/ids.js";
import type { DeferredPluginMigration } from "../infra/deferred-plugin-migrations.js";
import { planManifestModelCatalogSuppressions } from "../model-catalog/index.js";
import { isExplicitPluginDisableMarker, normalizePluginId } from "../plugins/config-state.js";
import {
  findUninspectedPluginDiagnostic,
  pluginDiagnosticToConfigWarning,
} from "../plugins/discovery-availability.js";
import { loadInstalledPluginIndexInstallRecordsSync } from "../plugins/installed-plugin-index-record-reader.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import type { PluginOrigin } from "../plugins/plugin-origin.types.js";
import { collectPluginProviderRequestOwners } from "../plugins/plugin-provider-request-policy.js";
import { resolveWebSearchInstallCatalogEntries } from "../plugins/web-search-install-catalog.js";
import { collectUtilityModelWarnings } from "../status/utility-model-warnings.js";
import { isRecord } from "../utils.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA } from "./bundled-channel-config-metadata.generated.js";
import {
  collectChannelDmPolicyMetadata,
  collectChannelSchemaMetadataWithOwnership,
} from "./channel-config-metadata.js";
import { resolveChannelSchemaSelection } from "./channel-schema-selection.js";
import { listCronDefaultDestinationChannels } from "./cron-default-destinations.js";
import { resolveConfigWidePluginManifestRegistry } from "./io.plugin-metadata.js";
import { materializeRuntimeConfig } from "./materialize.js";
import { collectMcpTransportIssues } from "./mcp-config-normalize.js";
import { projectSkillWorkshopPluginPolicy } from "./skill-workshop-plugin-migration.js";
import type { ConfigValidationIssue, OpenClawConfig } from "./types.js";
import {
  appendChannelSchemaEnumHint,
  bundledChannelIds,
  collectChannelDmPolicyDependencyWarnings,
  hasChannelDmPolicyDependencyWarningCandidates,
} from "./validation-channel-rules.js";
import {
  collectDeniedWritePatchWarnings,
  collectRedactPatternWarnings,
} from "./validation-core.js";
import {
  formatChannelConfigIssueMessage,
  resolveDeferredChannelConfigWarning,
  validateExplicitPluginConfig,
} from "./validation-plugin-config.js";
import {
  createPluginRegistryConfigValidator,
  collectSecretRefProviderSourceIssues,
} from "./validation-plugin-registry.js";
import {
  preparePluginSchemaValidations,
  validatePreparedPluginSchemaValue,
  type PreparedPluginSchemaValidations,
} from "./validation-prepared.js";
import type { ValidateConfigWithPluginsResult } from "./validation.types.js";

export type ValidateConfigWithPluginsParams = {
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  pluginValidation?: "full" | "skip" | "core-only";
  /** Runtime preserves inactive-owner startup; strict mode checks all declared targets for explicit validation and writes. */
  semanticValidation?: "runtime" | "strict";
  /** Captured source, even during legacy repair; the candidate is validated separately. */
  mcpTransportBaseline?: OpenClawConfig;
  pluginMetadataSnapshot?: Pick<PluginMetadataSnapshot, "manifestRegistry">;
  loadPluginMetadataSnapshot?: (
    config: OpenClawConfig,
  ) => Pick<PluginMetadataSnapshot, "manifestRegistry">;
  sourceRaw?: unknown;
  preservedLegacyRootKeys?: readonly string[];
  deferredPluginMigrations?: readonly DeferredPluginMigration[];
};

type ChannelSchema = {
  schema: Record<string, unknown>;
  pluginId?: string;
  origin: PluginOrigin;
  uiHints?: Readonly<Record<string, unknown>>;
};

type RegistryInfo = {
  registry: PluginManifestRegistry;
  knownIds?: Set<string>;
  overriddenPluginIds?: Set<string>;
  channelSchemaSelection?: ReadonlySet<string>;
  channelSchemas?: Map<string, ChannelSchema>;
};

export function validatePreparedConfigWithPlugins(
  authoredRaw: OpenClawConfig,
  authoredParsedConfig: OpenClawConfig,
  opts: ValidateConfigWithPluginsParams & {
    applyDefaults: boolean;
    installedPluginRecordIds?: ReadonlySet<string>;
  },
): ValidateConfigWithPluginsResult {
  const workshopPolicy = projectSkillWorkshopPluginPolicy(authoredRaw);
  const raw = workshopPolicy.config;
  const parsedConfig = projectSkillWorkshopPluginPolicy(authoredParsedConfig).config;
  let registryInfo: RegistryInfo | null = opts.pluginMetadataSnapshot
    ? { registry: opts.pluginMetadataSnapshot.manifestRegistry }
    : null;
  const ensureLoadedRegistryInfo = (): RegistryInfo => {
    registryInfo ??= {
      registry:
        opts.loadPluginMetadataSnapshot?.(parsedConfig)?.manifestRegistry ??
        resolveConfigWidePluginManifestRegistry({
          config: parsedConfig,
          env: opts.env ?? process.env,
        }),
    };
    return registryInfo;
  };

  let schemaValidations: PreparedPluginSchemaValidations | undefined;
  const ensureSchemaValidations = () =>
    (schemaValidations ??= preparePluginSchemaValidations(ensureLoadedRegistryInfo().registry));

  const warnings = collectMcpTransportIssues(raw, opts.mcpTransportBaseline);
  if (opts.semanticValidation === "strict" && warnings.length > 0) {
    return { ok: false, issues: warnings, warnings: [] };
  }
  warnings.push(...collectDeniedWritePatchWarnings(raw));
  if (workshopPolicy.ignored) {
    warnings.push({
      path: "plugins",
      message:
        'skill-workshop plugin policy written while Skill Workshop was built in is ignored. Run "openclaw doctor --fix" to remove it.',
    });
  }
  const config = opts.applyDefaults
    ? materializeRuntimeConfig(parsedConfig, {
        env: opts.env,
        homedir: opts.homedir,
        manifestRegistry:
          registryInfo?.registry ??
          (opts.pluginValidation === "core-only" ? { plugins: [] } : undefined),
        // Catalog defaults must use the same metadata as later plugin validation;
        // generic defaults erase omitted fields and create false runtime diffs.
        loadManifestRegistry:
          opts.pluginValidation === "core-only"
            ? undefined
            : () => ensureLoadedRegistryInfo().registry,
      })
    : parsedConfig;
  if (opts.pluginValidation === "skip" || opts.pluginValidation === "core-only") {
    return { ok: true, config, warnings };
  }

  const issues: ConfigValidationIssue[] = [];
  const preserveUnavailableConfig = (path: string): boolean => {
    const diagnostic = findUninspectedPluginDiagnostic(
      ensureLoadedRegistryInfo().registry.diagnostics,
    );
    if (diagnostic) {
      warnings.push(pluginDiagnosticToConfigWarning(diagnostic, path));
    }
    return diagnostic !== undefined;
  };
  const deferredPluginIds = new Set(
    opts.deferredPluginMigrations?.map(({ pluginId }) => normalizePluginId(pluginId)),
  );
  warnings.push(
    ...collectRedactPatternWarnings(config),
    ...collectUtilityModelWarnings(config, () => ({
      plugins: ensureLoadedRegistryInfo().registry.plugins,
    })),
  );
  const hasExplicitPluginsConfig = isRecord(raw) && Object.hasOwn(raw, "plugins");

  let compatPluginIds: ReadonlySet<string> | null = null;
  const pushRegistryDiagnostics = createPluginRegistryConfigValidator({
    raw,
    deferredPluginIds,
    issues,
    warnings,
  });

  const ensureCompatPluginIds = (): ReadonlySet<string> => {
    if (compatPluginIds) {
      return compatPluginIds;
    }
    const allow = config.plugins?.allow;
    if (!Array.isArray(allow) || allow.length === 0) {
      compatPluginIds = new Set<string>();
      return compatPluginIds;
    }
    const { registry } = ensureLoadedRegistryInfo();
    const overriddenBundledPluginIds = ensureOverriddenPluginIds();
    compatPluginIds = new Set(
      registry.plugins
        .filter(
          (plugin) =>
            plugin.origin === "bundled" &&
            (plugin.contracts?.webSearchProviders?.length ?? 0) > 0 &&
            !overriddenBundledPluginIds.has(plugin.id),
        )
        .map((plugin) => plugin.id),
    );
    return compatPluginIds;
  };

  const ensureRegistry = (): RegistryInfo => {
    const info = ensureLoadedRegistryInfo();
    pushRegistryDiagnostics(info.registry);
    return info;
  };

  const ensureKnownIds = (): Set<string> => {
    const info = ensureRegistry();
    info.knownIds ??= new Set(info.registry.plugins.map((record) => normalizePluginId(record.id)));
    return info.knownIds;
  };

  const ensureOverriddenPluginIds = (): Set<string> => {
    const info = ensureRegistry();
    info.overriddenPluginIds ??= new Set(
      info.registry.diagnostics
        .filter((diag) => diag.message.includes("duplicate plugin id detected"))
        .map((diag) => diag.pluginId)
        .filter((pluginId): pluginId is string => typeof pluginId === "string" && pluginId !== ""),
    );
    return info.overriddenPluginIds;
  };

  const ensureChannelSchemaSelection = (): ReadonlySet<string> => {
    const info = ensureLoadedRegistryInfo();
    info.channelSchemaSelection ??= resolveChannelSchemaSelection(
      info.registry,
      parsedConfig,
      opts.env,
    );
    return info.channelSchemaSelection;
  };

  const resolveChannelSchema = (channelId: string): ChannelSchema | undefined => {
    const info = ensureRegistry();
    if (!info.channelSchemas) {
      info.channelSchemas = new Map();
      const selection = ensureChannelSchemaSelection();
      for (const entry of collectChannelSchemaMetadataWithOwnership(info.registry, selection)) {
        if (entry.configSchema) {
          info.channelSchemas.set(entry.id, {
            schema: entry.configSchema,
            pluginId: entry.schemaPluginOrigin === "bundled" ? undefined : entry.schemaPluginId,
            origin: entry.schemaPluginOrigin,
            uiHints: entry.schemaPluginOrigin === "bundled" ? entry.configUiHints : undefined,
          });
        }
      }
    }
    const selected = info.channelSchemas.get(channelId);
    if (selected) {
      return selected;
    }
    // A manifest without a schema keeps the generated fallback for this channel.
    const fallback = GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA.findLast(
      (entry) => entry.channelId === channelId,
    );
    return fallback && { schema: fallback.schema, origin: "bundled", uiHints: fallback.uiHints };
  };

  // Generic DM-policy/allowFrom dependency check on the raw user config (pre-defaults)
  // so account inheritance matches the per-channel Zod refinements.
  const dmPolicyMetadata = hasChannelDmPolicyDependencyWarningCandidates(parsedConfig)
    ? collectChannelDmPolicyMetadata(
        ensureLoadedRegistryInfo().registry,
        ensureChannelSchemaSelection(),
      )
    : undefined;
  warnings.push(...collectChannelDmPolicyDependencyWarnings(parsedConfig, { dmPolicyMetadata }));

  let mutatedConfig = config;
  let channelsCloned = false;
  let pluginEntriesCloned = false;
  let installedPluginRecordIds = opts.installedPluginRecordIds
    ? new Set([...opts.installedPluginRecordIds].map(normalizePluginId))
    : undefined;

  const ensureInstalledPluginRecordIds = (): Set<string> => {
    if (installedPluginRecordIds) {
      return installedPluginRecordIds;
    }
    try {
      installedPluginRecordIds = new Set(
        Object.keys(loadInstalledPluginIndexInstallRecordsSync({ env: opts.env })).map(
          normalizePluginId,
        ),
      );
    } catch {
      installedPluginRecordIds = new Set();
    }
    return installedPluginRecordIds;
  };

  const hasStalePluginEvidence = (id: string): boolean => {
    const normalizedId = normalizePluginId(id);
    return Boolean(normalizedId) && !ensureKnownIds().has(normalizedId) && hasPluginEvidence(id);
  };

  const collectActiveWebSearchProviderIds = (): string[] => {
    const { registry } = ensureRegistry();
    return [
      ...new Set(
        registry.plugins
          .flatMap((record) => record.contracts?.webSearchProviders ?? [])
          .map((providerId) => providerId.trim())
          .filter((providerId) => providerId.length > 0),
      ),
    ].toSorted((left, right) => left.localeCompare(right));
  };

  const collectKnownWebSearchProviderIds = (): string[] => {
    return [
      ...new Set([
        ...collectActiveWebSearchProviderIds(),
        ...resolveWebSearchInstallCatalogEntries()
          .map((entry) => entry.provider.id.trim())
          .filter((providerId) => providerId.length > 0),
      ]),
    ].toSorted((left, right) => left.localeCompare(right));
  };

  const hasPluginEvidence = (...pluginOrProviderIds: readonly string[]): boolean => {
    const candidateIds = new Set(
      pluginOrProviderIds.map(normalizePluginId).filter((id) => id.length > 0),
    );
    if (candidateIds.size === 0) {
      return false;
    }
    const matches = (pluginId: string) => candidateIds.has(normalizePluginId(pluginId));
    const pluginConfig = config.plugins;
    if (
      (Array.isArray(pluginConfig?.allow) && pluginConfig.allow.some(matches)) ||
      (isRecord(pluginConfig?.entries) && Object.keys(pluginConfig.entries).some(matches)) ||
      (isRecord(pluginConfig?.installs) && Object.keys(pluginConfig.installs).some(matches))
    ) {
      return true;
    }
    return [...candidateIds].some((pluginId) => ensureInstalledPluginRecordIds().has(pluginId));
  };

  const validateWebSearchProvider = (): void => {
    const provider = config.tools?.web?.search?.provider;
    if (typeof provider !== "string") {
      return;
    }
    const trimmed = provider.trim();
    const issuePath = "tools.web.search.provider";
    if (!trimmed) {
      issues.push({ path: issuePath, message: "web_search provider must not be empty" });
      return;
    }
    // Match the runtime's case-insensitive provider lookup.
    const normalizedProviderId = trimmed.toLowerCase();
    const activeProviderIds = collectActiveWebSearchProviderIds();
    if (activeProviderIds.includes(normalizedProviderId)) {
      return;
    }
    if (preserveUnavailableConfig(issuePath)) {
      return;
    }
    const installCatalogEntry = resolveWebSearchInstallCatalogEntries().find(
      (entry) => entry.provider.id === normalizedProviderId,
    );
    if (installCatalogEntry) {
      const issue = {
        path: issuePath,
        message: `web_search provider is not available: ${trimmed} (install or enable plugin "${installCatalogEntry.pluginId}", then run openclaw doctor --fix)`,
        allowedValues: collectKnownWebSearchProviderIds(),
      };
      if (hasPluginEvidence(trimmed, installCatalogEntry.pluginId)) {
        warnings.push({
          ...issue,
          message: `web_search provider is not available: ${trimmed} (configured plugin "${installCatalogEntry.pluginId}" is unavailable; Gateway will ignore this optional provider until the plugin is installed/enabled or openclaw doctor --fix repairs the config)`,
        });
      } else {
        issues.push(issue);
      }
      return;
    }
    const allowedValues = collectKnownWebSearchProviderIds();
    if (allowedValues.length === 0) {
      return;
    }
    const issue = {
      path: issuePath,
      message: `unknown web_search provider: ${trimmed}`,
      allowedValues,
    };
    if (hasStalePluginEvidence(trimmed)) {
      warnings.push({
        ...issue,
        message: `${issue.message} (stale web search plugin config ignored; run openclaw doctor --fix to remove stale config, or install the plugin)`,
      });
    } else {
      issues.push(issue);
    }
  };

  const validateConfiguredModelRefs = (): void => {
    const configuredRefs = collectConfiguredModelRefs(config);
    if (configuredRefs.length === 0) {
      return;
    }
    const { registry } = ensureRegistry();
    if (!findUninspectedPluginDiagnostic(registry.diagnostics)) {
      // Validate authored per-model overrides without filling defaults into these layers.
      const modelParamsSchemaValidations = ensureSchemaValidations();
      const scopes = [
        { path: "agents.defaults", models: config.agents?.defaults?.models },
        ...listAgentEntriesWithSource(config).map(({ entry, source }) => ({
          path:
            source.kind === "entries"
              ? `agents.entries.${source.key}`
              : `agents.list.${source.index}`,
          models: entry.models,
        })),
      ];
      const requestOwners = collectPluginProviderRequestOwners(registry.plugins);
      for (const [provider, { plugin, policy }] of requestOwners) {
        if (!policy.modelParamsSchema || deferredPluginIds.has(normalizePluginId(plugin.id))) {
          continue;
        }
        for (const scope of scopes) {
          for (const [ref, entry] of Object.entries(scope.models ?? {})) {
            if (!entry.params || parseProviderModelRef(ref)?.provider !== provider) {
              continue;
            }
            const base = `${scope.path}.models.${ref}.params`;
            const result = validatePreparedPluginSchemaValue(
              {
                origin: plugin.origin,
                schema: policy.modelParamsSchema,
                cacheKey: `model-params:${plugin.id}:${base}`,
                value: entry.params,
                applyDefaults: false,
              },
              modelParamsSchemaValidations,
            );
            if (!result.ok) {
              issues.push(
                ...result.errors.map((error) => ({
                  path: error.path === "<root>" ? base : `${base}.${error.path}`,
                  message: `invalid model params: ${error.message}`,
                  allowedValues: error.allowedValues,
                  allowedValuesHiddenCount: error.allowedValuesHiddenCount,
                })),
              );
            }
          }
        }
      }
    }
    const { suppressions } = planManifestModelCatalogSuppressions({ registry });
    const suppressedModels = new Map<string, (typeof suppressions)[number]>();
    for (const suppression of suppressions) {
      const key = `${suppression.provider}/${suppression.model}`;
      // Retired refs stay valid config: runtime refuses them and Doctor repairs them.
      if (!suppression.when && !suppression.retirement && !suppressedModels.has(key)) {
        suppressedModels.set(key, suppression);
      }
    }
    const seen = new Set<string>();
    for (const ref of configuredRefs) {
      // Catalog suppressions hide chat model rows; image, video and music generation selections
      // name generation models, which the chat catalog does not list.
      if (ref.capability === "media") {
        continue;
      }
      const slashIndex = ref.value.indexOf("/");
      if (slashIndex <= 0 || slashIndex >= ref.value.length - 1) {
        continue;
      }
      const provider = normalizeLowercaseStringOrEmpty(ref.value.slice(0, slashIndex));
      const model = normalizeLowercaseStringOrEmpty(ref.value.slice(slashIndex + 1));
      if (!provider || !model) {
        continue;
      }
      const suppression = suppressedModels.get(`${provider}/${model}`);
      const issueKey = `${ref.path}\0${provider}/${model}`;
      if (!suppression || seen.has(issueKey)) {
        continue;
      }
      seen.add(issueKey);
      const modelRef = `${suppression.provider}/${suppression.model}`;
      issues.push({
        path: ref.path,
        message: suppression.reason
          ? `Unknown model: ${modelRef}. ${suppression.reason}`
          : `Unknown model: ${modelRef}.`,
      });
    }
  };

  const replaceChannelConfig = (channelId: string, nextValue: unknown): void => {
    if (!channelsCloned) {
      mutatedConfig = { ...mutatedConfig, channels: { ...mutatedConfig.channels } };
      channelsCloned = true;
    }
    // SAFETY: The first replacement initializes this map; callers pass values accepted by the channel schema.
    (mutatedConfig.channels as Record<string, unknown>)[channelId] = nextValue;
  };

  const replacePluginEntryConfig = (pluginId: string, nextValue: Record<string, unknown>): void => {
    if (!pluginEntriesCloned) {
      mutatedConfig = {
        ...mutatedConfig,
        plugins: {
          ...mutatedConfig.plugins,
          entries: { ...mutatedConfig.plugins?.entries },
        },
      };
      pluginEntriesCloned = true;
    }
    const currentEntry = mutatedConfig.plugins?.entries?.[pluginId];
    mutatedConfig.plugins!.entries![pluginId] = { ...currentEntry, config: nextValue };
  };

  const allowedChannels = new Set<string>(bundledChannelIds);
  let registryChannelsLoaded = false;
  const isKnownChannel = (channelId: string): boolean => {
    if (!allowedChannels.has(channelId) && !registryChannelsLoaded) {
      for (const record of ensureRegistry().registry.plugins) {
        for (const id of record.channels) {
          allowedChannels.add(id);
        }
      }
      registryChannelsLoaded = true;
    }
    return allowedChannels.has(channelId);
  };
  if (config.channels && isRecord(config.channels)) {
    for (const key of Object.keys(config.channels)) {
      const trimmed = key.trim();
      if (!trimmed) {
        continue;
      }
      if (trimmed !== "defaults" && trimmed !== "modelByChannel" && !isKnownChannel(trimmed)) {
        if (preserveUnavailableConfig(`channels.${trimmed}`)) {
          continue;
        }
        const hint = hasStalePluginEvidence(trimmed)
          ? "stale channel plugin config ignored; run openclaw doctor --fix to remove stale config, or install the plugin"
          : isExplicitPluginDisableMarker(config.channels[key])
            ? "disabled channel marker preserved; install the plugin to validate it"
            : undefined;
        (hint ? warnings : issues).push({
          path: `channels.${trimmed}`,
          message: `unknown channel id: ${trimmed}${hint ? ` (${hint})` : ""}`,
        });
        continue;
      }
      if (preserveUnavailableConfig(`channels.${trimmed}`)) {
        continue;
      }
      const channelSchema = resolveChannelSchema(trimmed);
      if (!channelSchema) {
        continue;
      }
      const deferredChannelWarning = resolveDeferredChannelConfigWarning({
        channelId: trimmed,
        schemaPluginId: channelSchema.pluginId,
        deferredPluginIds,
        registry: ensureLoadedRegistryInfo().registry,
      });
      if (deferredChannelWarning) {
        warnings.push(deferredChannelWarning);
        continue;
      }
      // channelSchema.schema can come from an external plugin's channelConfigs.*.schema
      // (channel-config-metadata.ts merges every plugin origin, not just bundled), so it
      // is untrusted manifest input and must use the isolation path instead of the
      // throwing validator reserved for repo-owned schemas.
      const result = validatePreparedPluginSchemaValue(
        {
          origin: channelSchema.origin,
          schema: channelSchema.schema,
          cacheKey: `channel:${trimmed}`,
          value: config.channels[trimmed],
          applyDefaults: true, // Always apply defaults for plugin schema validation;
          // writeConfigFile persists persistCandidate, not validated.config
        },
        ensureSchemaValidations(),
      );
      if (!result.ok) {
        for (const error of result.errors) {
          issues.push({
            path:
              error.path === "<root>" ? `channels.${trimmed}` : `channels.${trimmed}.${error.path}`,
            message: appendChannelSchemaEnumHint(
              formatChannelConfigIssueMessage(error.message, channelSchema.pluginId),
              error,
              channelSchema.uiHints,
            ),
            allowedValues: error.allowedValues,
            allowedValuesHiddenCount: error.allowedValuesHiddenCount,
          });
        }
      } else {
        replaceChannelConfig(trimmed, result.value);
      }
    }
  }

  for (const key of ["byChannel", "debounceMsByChannel"] as const) {
    for (const channelId of Object.keys(config.messages?.queue?.[key] ?? {})) {
      if (channelId === INTERNAL_MESSAGE_CHANNEL || isKnownChannel(channelId)) {
        continue;
      }
      const path = `messages.queue.${key}.${channelId}`;
      if (preserveUnavailableConfig(path)) {
        continue;
      }
      warnings.push({
        path,
        message: `unknown channel id: ${channelId} (install its channel plugin or correct this setting)`,
      });
    }
  }

  // A default destination on a missing channel silently drops every route-less
  // automation that uses it, so reject it at load time like `channels.<id>`.
  for (const { path, channel, globalFailureAlert } of listCronDefaultDestinationChannels(
    config.cron,
  )) {
    const channelId = normalizeChatChannelId(channel) ?? channel.toLowerCase();
    if (isKnownChannel(channelId) || preserveUnavailableConfig(path)) {
      continue;
    }
    const issue = {
      path,
      message: `unknown channel id: ${channel} (install its channel plugin or correct this setting)`,
    };
    // `cron.failureAlert` predates this check; keep existing configs loadable.
    (globalFailureAlert || hasStalePluginEvidence(channelId) ? warnings : issues).push(issue);
  }

  validateWebSearchProvider();
  validateConfiguredModelRefs();

  if (hasExplicitPluginsConfig) {
    const { registry } = ensureRegistry();
    validateExplicitPluginConfig({
      raw,
      config,
      env: opts.env,
      applyDefaults: opts.applyDefaults,
      registry,
      schemaValidations: ensureSchemaValidations(),
      deferredPluginIds,
      ensureCompatPluginIds,
      ensureOverriddenPluginIds,
      replacePluginEntryConfig,
      issues,
      warnings,
    });
  }
  if (
    opts.semanticValidation === "strict" &&
    Object.keys(mutatedConfig.secrets?.providers ?? {}).length > 0
  ) {
    issues.push(
      ...collectSecretRefProviderSourceIssues({
        config: mutatedConfig,
        env: opts.env,
        manifestRegistry: ensureLoadedRegistryInfo().registry,
      }),
    );
  }

  if (issues.length === 0) {
    (schemaValidations ?? preparePluginSchemaValidations(registryInfo?.registry)).publish();
  }
  return issues.length > 0
    ? { ok: false, issues, warnings }
    : { ok: true, config: mutatedConfig, warnings };
}
