import path from "node:path";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveUserPath } from "../utils.js";
import { resolvePluginActivationSourceConfig } from "./activation-source-config.js";
import { normalizePluginsConfigWithResolverCore } from "./config-normalization-shared.js";
import { normalizePluginsConfig, resolveEffectivePluginActivationState } from "./config-state.js";
import { loadGatewayStartupPluginPlan } from "./gateway-startup-plugin-loader.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import type { PluginDiagnostic } from "./manifest-types.js";
import { resolvePluginConfigEnablement } from "./plugin-config-enablement.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";

function declaresAnotherTrigger(record: PluginManifestRecord): boolean {
  return (
    record.kind !== undefined ||
    record.setup !== undefined ||
    [
      record.channels,
      record.providers,
      record.providerEndpoints,
      record.cliBackends,
      record.cliCommands,
      record.commandAliases,
      record.contextEngineIds,
      record.autoEnableWhenConfiguredProviders,
      ...Object.values(record.activation ?? {}),
    ].some((declared) => Array.isArray(declared) && declared.length > 0) ||
    Object.entries(record.contracts ?? {}).some(
      ([key, values]) => key !== "conversationAccess" && Array.isArray(values) && values.length > 0,
    )
  );
}

export function collectStandaloneStartupDiagnostics(params: {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string;
  metadata: PluginMetadataSnapshot;
  plugins: readonly { id: string; status: string }[];
}): PluginDiagnostic[] {
  const { config, metadata, workspaceDir } = params;
  const env = params.env ?? process.env;
  const pluginsConfig = normalizePluginsConfig(config.plugins);
  const startupPluginsConfig = normalizePluginsConfigWithResolverCore(
    config.plugins,
    metadata.normalizePluginId,
  );
  const files = new Set(
    pluginsConfig.loadPaths.map((entry) => path.resolve(resolveUserPath(entry, env))),
  );
  const failed = new Set(
    params.plugins.filter(({ status }) => status === "error").map(({ id }) => id),
  );
  const candidates = metadata.manifestRegistry.plugins.filter((record) => {
    const { id, origin, source, activation } = record;
    if (
      origin !== "config" ||
      activation?.onStartup !== undefined ||
      !files.has(path.resolve(source)) ||
      declaresAnotherTrigger(record) ||
      failed.has(id)
    ) {
      return false;
    }
    const policy = { id, origin, rootConfig: config };
    const startup = resolveEffectivePluginActivationState({
      ...policy,
      config: startupPluginsConfig,
    });
    return (
      startup.enabled &&
      startup.explicitlyEnabled &&
      resolveEffectivePluginActivationState({ ...policy, config: pluginsConfig }).enabled &&
      resolvePluginConfigEnablement({ config, pluginId: id, manifest: record }).mode === "ready"
    );
  });
  if (candidates.length === 0) {
    return [];
  }
  const started = new Set(
    loadGatewayStartupPluginPlan({
      config,
      activationSourceConfig: resolvePluginActivationSourceConfig({ config }),
      env,
      workspaceDir,
      metadataSnapshot: metadata,
    }).pluginIds,
  );
  return candidates
    .filter(({ id }) => !started.has(id))
    .map(({ id, manifestPath }) => ({
      level: "warn",
      code: "implicit-startup-lost",
      fixHint: `Edit ${sanitizeForLog(manifestPath)}, then restart the Gateway. See https://docs.openclaw.ai/plugins/manifest/capabilities#activation-reference`,
      pluginId: sanitizeForLog(id),
      source: sanitizeForLog(manifestPath),
      message: `Plugin file "${sanitizeForLog(id)}" does not start with the Gateway: its manifest leaves out activation.onStartup and declares nothing else that could start it. Without a manifest, an enabled plugin file starts on its own. Set activation.onStartup to true to start it with the Gateway, or to false if it should not start.`,
    }));
}
