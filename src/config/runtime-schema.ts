import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { getActivePluginRegistryVersion } from "../plugins/runtime.js";
import {
  collectChannelSchemaMetadataCore,
  collectPluginSchemaMetadataCore,
} from "./channel-config-metadata.js";
import { resolveChannelSchemaSelection } from "./channel-schema-selection.js";
import { getRuntimeConfig, readConfigFileSnapshot } from "./config.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./config.js";
import { resolveConfigWidePluginManifestRegistry } from "./io.plugin-metadata.js";
import {
  buildConfigRedactionHints,
  buildConfigSchemaCore,
  type ConfigSchemaResponse,
} from "./schema.js";

function collectRuntimeSchemaMetadata(
  registry: PluginManifestRegistry,
  channelSelection: ReadonlySet<string>,
) {
  return {
    plugins: collectPluginSchemaMetadataCore(registry),
    channels: collectChannelSchemaMetadataCore(registry, channelSelection),
  };
}

export function buildRuntimeConfigSchemaFromRegistry(
  registry: PluginManifestRegistry,
  config: OpenClawConfig,
): ConfigSchemaResponse {
  return buildConfigSchemaCore(
    collectRuntimeSchemaMetadata(registry, resolveChannelSchemaSelection(registry, config)),
  );
}

let gatewaySchemaCache: {
  config: OpenClawConfig;
  pluginRegistryVersion: number;
  manifestRegistry: PluginManifestRegistry;
  channelSelectionKey: string;
  metadata: ReturnType<typeof collectRuntimeSchemaMetadata>;
  response?: ConfigSchemaResponse;
  redactionHints?: ConfigSchemaResponse["uiHints"];
} | null = null;

export function invalidateGatewayRuntimeConfigSchema(): void {
  gatewaySchemaCache = null;
}

const SCHEMA_INVALIDATING_ROOTS = new Set(["plugins", "channels", "agents", "env", "web"]);

export function shouldInvalidateGatewayRuntimeConfigSchemaForPaths(
  changedPaths: readonly string[],
): boolean {
  return changedPaths.some((path) => {
    const dot = path.indexOf(".");
    const root = dot === -1 ? path : path.slice(0, dot);
    return SCHEMA_INVALIDATING_ROOTS.has(root);
  });
}

function loadGatewaySchemaMetadata(config: OpenClawConfig) {
  const pluginRegistryVersion = getActivePluginRegistryVersion();
  if (
    gatewaySchemaCache?.config === config &&
    gatewaySchemaCache.pluginRegistryVersion === pluginRegistryVersion
  ) {
    return gatewaySchemaCache;
  }
  const registry = resolveConfigWidePluginManifestRegistry({ config, env: process.env });
  const channelSelection = resolveChannelSchemaSelection(registry, config);
  const channelSelectionKey = [...channelSelection].toSorted().join("\0");
  if (
    gatewaySchemaCache &&
    gatewaySchemaCache.pluginRegistryVersion === pluginRegistryVersion &&
    gatewaySchemaCache.manifestRegistry === registry &&
    gatewaySchemaCache.channelSelectionKey === channelSelectionKey
  ) {
    gatewaySchemaCache.config = config;
    return gatewaySchemaCache;
  }
  gatewaySchemaCache = {
    config,
    pluginRegistryVersion,
    manifestRegistry: registry,
    channelSelectionKey,
    metadata: collectRuntimeSchemaMetadata(registry, channelSelection),
  };
  return gatewaySchemaCache;
}

export function loadGatewayRuntimeConfigSchema(config = getRuntimeConfig()): ConfigSchemaResponse {
  const cached = loadGatewaySchemaMetadata(config);
  return (cached.response ??= buildConfigSchemaCore(cached.metadata));
}

export function loadGatewayConfigRedactionHints(
  config = getRuntimeConfig(),
): ConfigSchemaResponse["uiHints"] {
  const cached = loadGatewaySchemaMetadata(config);
  return (cached.redactionHints ??=
    cached.response?.uiHints ?? buildConfigRedactionHints(cached.metadata));
}

export async function readBestEffortRuntimeConfigSchema(prepared?: {
  snapshot: ConfigFileSnapshot;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
}): Promise<ConfigSchemaResponse> {
  const snapshot = prepared?.snapshot ?? (await readConfigFileSnapshot({ observe: false }));
  if (snapshot.valid) {
    const config = snapshot.sourceConfig;
    const registry =
      prepared?.pluginMetadataSnapshot?.manifestRegistry ??
      resolveConfigWidePluginManifestRegistry({ config, env: process.env });
    return buildRuntimeConfigSchemaFromRegistry(registry, config);
  }
  const config: OpenClawConfig = { agents: { entries: { main: {} } }, plugins: { enabled: true } };
  const registry = snapshot.issues.some((issue) => issue.errorCode === "CONFIG_SOURCE_INVALID")
    ? (await import("../plugins/manifest-registry-build.js")).loadBundledPluginManifestRegistry()
    : resolveConfigWidePluginManifestRegistry({ config, env: process.env });
  return buildConfigSchemaCore({
    plugins: [],
    channels: collectChannelSchemaMetadataCore(
      registry,
      resolveChannelSchemaSelection(registry, config),
    ),
  });
}
