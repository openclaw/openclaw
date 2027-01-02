import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { ConfigUiHints } from "../../api/types.ts";
import type { JsonSchema } from "../../lib/config-form-utils.ts";
import type { ConfigSecretFields } from "../../lib/config/config-secret-fields.ts";
import type { ConfigRead } from "../../lib/config/config-state-model.ts";
import type { RuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
export const PLUGIN_SETTINGS_VISIBLE_KEYS = ["enabled", "allow", "deny", "load", "slots"] as const;

export type PluginSettingsEditorModel = {
  pluginId: string;
  result: PluginListResult | null;
  connected: boolean;
  configValue: Record<string, unknown> | null;
  configSchema: JsonSchema | null;
  configHints: ConfigUiHints;
  configUnsupportedPaths: readonly string[];
  canEditConfig: boolean;
  configBusy: boolean;
  configSchemaLoading: boolean;
  configError: string | null;
  configRead: ConfigRead | undefined;
  configSchemaRead: RuntimeConfigCapability["schemaRead"] | undefined;
  onConfigPatch: (path: Array<string | number>, value: unknown) => boolean | void;
  onConfigRemove: (path: Array<string | number>) => boolean | void;
  configSecretFields?: ConfigSecretFields;
  onConfigReadRetry: () => void;
  onConfigWriteRetry: () => void;
  backHref: string;
  onBack: () => void;
};

export function pluginToolBlockEntries(
  config: Readonly<Record<string, unknown>> | null,
): string[] | null {
  if (!config) {
    return null;
  }
  const tools = asNullableRecord(config.tools);
  if (!tools && config.tools !== undefined) {
    return null;
  }
  const entries = tools?.deny;
  if (entries === undefined) {
    return [];
  }
  return Array.isArray(entries) && entries.every((entry) => typeof entry === "string")
    ? entries
    : null;
}

function schemaProperty(schema: JsonSchema | null, key: string): JsonSchema | null {
  const properties = schema?.properties;
  return properties && Object.hasOwn(properties, key) ? (properties[key] ?? null) : null;
}

function pluginEntrySchema(rootSchema: JsonSchema | null, pluginId: string): JsonSchema | null {
  const plugins = schemaProperty(rootSchema, "plugins");
  const entries = schemaProperty(plugins, "entries");
  const fallback = entries?.additionalProperties;
  return (
    schemaProperty(entries, pluginId) ??
    (fallback && typeof fallback === "object" ? fallback : null)
  );
}

export function pluginConfigSchema(
  rootSchema: JsonSchema | null,
  pluginId: string,
): JsonSchema | null {
  const entries = schemaProperty(schemaProperty(rootSchema, "plugins"), "entries");
  const entry = schemaProperty(entries, pluginId);
  if (entry) {
    return schemaProperty(entry, "config");
  }
  return entries ? { type: "object", additionalProperties: false } : null;
}

function selectSchemaProperties(schema: JsonSchema, keys: readonly string[]) {
  return Object.fromEntries(
    keys.flatMap((key) => {
      const property = schema.properties?.[key];
      return property ? [[key, property] as const] : [];
    }),
  );
}

export function pluginHostControlsSchema(
  rootSchema: JsonSchema | null,
  pluginId: string,
): JsonSchema | null {
  const entry = pluginEntrySchema(rootSchema, pluginId);
  if (!entry?.properties) {
    return null;
  }
  const keys = ["hooks", "llm", "subagent"];
  const properties = selectSchemaProperties(entry, keys);
  return Object.keys(properties).length > 0
    ? {
        ...entry,
        properties,
        required: entry.required?.filter((key) => keys.includes(key)),
        additionalProperties: false,
      }
    : null;
}

export function pluginAdvancedSchema(rootSchema: JsonSchema | null): JsonSchema | null {
  const plugins = schemaProperty(rootSchema, "plugins");
  if (!plugins?.properties) {
    return null;
  }
  const properties = selectSchemaProperties(plugins, PLUGIN_SETTINGS_VISIBLE_KEYS);
  return { ...plugins, properties };
}

export function pluginEntryValue(
  config: Record<string, unknown> | null,
  pluginId: string,
): Record<string, unknown> {
  const plugins = asNullableRecord(config?.plugins);
  const entries = asNullableRecord(plugins?.entries);
  return entries && Object.hasOwn(entries, pluginId)
    ? (asNullableRecord(entries[pluginId]) ?? {})
    : {};
}
