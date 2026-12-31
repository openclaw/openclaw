import type { OpenClawConfig } from "../config/types.openclaw.js";
import { omitRetiredDreamingConfig } from "./config-normalization-shared.js";
import { normalizePluginId, normalizePluginsConfig } from "./config-state.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import { validatePluginSchemaValue, type JsonSchemaValidationError } from "./schema-validator.js";

export type PluginConfigEnablement =
  | { mode: "ready" }
  | { mode: "missing" }
  | { mode: "invalid"; error: string; errors: JsonSchemaValidationError[] };

export function resolvePluginConfigEnablement(params: {
  config: OpenClawConfig;
  pluginId: string;
  manifest?: PluginManifestRecord;
}): PluginConfigEnablement {
  const manifest = params.manifest;
  if (!manifest?.configSchema) {
    return { mode: "ready" };
  }
  const settings = normalizePluginsConfig(params.config.plugins).entries[
    normalizePluginId(params.pluginId)
  ]?.config;
  const hasConfig = settings !== undefined;
  const result = validatePluginSchemaValue({
    origin: manifest.origin,
    schema: manifest.configSchema,
    cacheKey: manifest.schemaCacheKey ?? manifest.manifestPath,
    value: omitRetiredDreamingConfig(manifest, hasConfig ? settings : {}),
    applyDefaults: true,
  });
  if (result.ok) {
    return { mode: "ready" };
  }
  if (!hasConfig && !result.schemaError) {
    return { mode: "missing" };
  }
  return {
    mode: "invalid",
    error: result.errors[0]?.text ?? "invalid plugin config",
    errors: result.errors,
  };
}
