import path from "node:path";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { applyPluginAutoEnable } from "../config/plugin-auto-enable.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveUserPath } from "../utils.js";
import { resolvePluginActivationSourceConfig } from "./activation-source-config.js";
import {
  normalizePluginsConfig,
  resolveEffectivePluginActivationState,
  resolveMemorySlotDecision,
} from "./config-state.js";
import { loadGatewayStartupPluginPlan } from "./gateway-startup-plugin-loader.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import type { PluginDiagnostic } from "./manifest-types.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";

export function collectStandaloneStartupDiagnostics(params: {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string;
  metadata: PluginMetadataSnapshot;
}): PluginDiagnostic[] {
  const { metadata, workspaceDir } = params;
  const env = params.env ?? process.env;
  const { loadPaths, slots } = normalizePluginsConfig(params.config.plugins);
  const files = new Set(loadPaths.map((entry) => path.resolve(resolveUserPath(entry, env))));
  const lacksStartupIntent = ({ id, kind, origin, source, activation }: PluginManifestRecord) =>
    origin === "config" &&
    activation?.onStartup === undefined &&
    files.has(path.resolve(source)) &&
    resolveMemorySlotDecision({ id, kind, slot: slots.memory, selectedId: null }).enabled;
  const { manifestRegistry } = metadata;
  const candidates = manifestRegistry.plugins.filter(lacksStartupIntent);
  if (candidates.length === 0) {
    return [];
  }
  const activationSourceConfig = resolvePluginActivationSourceConfig({ config: params.config });
  const gatewayDefaults = { env, ambientEnvTriggers: "suppress" as const };
  const { config } = applyPluginAutoEnable({
    config: params.config,
    manifestRegistry,
    ...gatewayDefaults,
  });
  const loaderPolicy = normalizePluginsConfig(config.plugins);
  const planStartup = (plugins: PluginManifestRecord[]) =>
    new Set(
      loadGatewayStartupPluginPlan({
        config,
        activationSourceConfig,
        ...gatewayDefaults,
        preparedAuthProviderIds: new Set(),
        workspaceDir,
        metadataSnapshot: { ...metadata, manifestRegistry: { ...manifestRegistry, plugins } },
      }).pluginIds,
    );
  const started = planStartup(manifestRegistry.plugins);
  const startedWithIntent = planStartup(
    manifestRegistry.plugins.map((record) =>
      candidates.includes(record)
        ? Object.assign({}, record, {
            activation: Object.assign({}, record.activation, { onStartup: true }),
          })
        : record,
    ),
  );
  return candidates
    .filter(
      ({ id, origin, channels }) =>
        !started.has(id) &&
        startedWithIntent.has(id) &&
        resolveEffectivePluginActivationState({
          id,
          origin,
          channelIds: channels,
          config: loaderPolicy,
          rootConfig: config,
        }).enabled,
    )
    .map(({ id, manifestPath }) => ({
      level: "warn",
      code: "implicit-startup-lost",
      fixHint: `Edit ${sanitizeForLog(manifestPath)}, then restart the Gateway. See https://docs.openclaw.ai/plugins/manifest/capabilities#activation-reference`,
      pluginId: sanitizeForLog(id),
      source: sanitizeForLog(manifestPath),
      message: `Plugin file "${sanitizeForLog(id)}" may not start with the Gateway: its manifest leaves out activation.onStartup, and the config has no other setting that is sure to start it. Without a manifest, an enabled plugin file starts on its own. Set activation.onStartup to true to start it with the Gateway, or to false to rely on other triggers.`,
    }));
}
