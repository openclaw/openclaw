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
  const knownFacts = {
    ambientEnvTriggers: "suppress",
    preparedAuthProviderIds: new Set<string>(),
  } as const;
  const possibleFacts = {
    ambientEnvTriggers: "allow",
    workerProviderIds: candidates.flatMap(({ contracts }) => contracts?.workerProviders ?? []),
  } as const;
  const resolveConfig = ({ ambientEnvTriggers }: typeof knownFacts | typeof possibleFacts) =>
    applyPluginAutoEnable({ config: params.config, env, manifestRegistry, ambientEnvTriggers })
      .config;
  const planStartup = (
    facts: typeof knownFacts | typeof possibleFacts,
    plugins: PluginManifestRecord[] = manifestRegistry.plugins,
  ) =>
    new Set(
      loadGatewayStartupPluginPlan({
        config: resolveConfig(facts),
        activationSourceConfig,
        env,
        workspaceDir,
        metadataSnapshot: { ...metadata, manifestRegistry: { ...manifestRegistry, plugins } },
        ...facts,
      }).pluginIds,
    );
  const started = planStartup(knownFacts);
  const possiblyStarted = planStartup(possibleFacts);
  const startedWithIntent = planStartup(
    knownFacts,
    manifestRegistry.plugins.map((record) =>
      candidates.includes(record)
        ? Object.assign({}, record, {
            activation: Object.assign({}, record.activation, { onStartup: true }),
          })
        : record,
    ),
  );
  const config = resolveConfig(knownFacts);
  const loaderPolicy = normalizePluginsConfig(config.plugins);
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
    .map(({ id, manifestPath }) => {
      const uncertain = possiblyStarted.has(id);
      const outcome = uncertain
        ? "may not start with the Gateway: its manifest leaves out activation.onStartup, and its other triggers depend on details this command cannot check, such as saved sign-ins."
        : "does not start with the Gateway: its manifest leaves out activation.onStartup, and nothing else in the config starts it.";
      return {
        level: uncertain ? "info" : "warn",
        code: "implicit-startup-lost",
        fixHint: `Edit ${sanitizeForLog(manifestPath)}, then restart the Gateway. See https://docs.openclaw.ai/plugins/manifest/capabilities#activation-reference`,
        pluginId: sanitizeForLog(id),
        source: sanitizeForLog(manifestPath),
        message: `Plugin file "${sanitizeForLog(id)}" ${outcome} Without a manifest, an enabled plugin file starts on its own. Set activation.onStartup to true to start it with the Gateway, or to false to rely on other triggers.`,
      };
    });
}
