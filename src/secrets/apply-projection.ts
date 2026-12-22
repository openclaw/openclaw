import { isDeepStrictEqual } from "node:util";
import { type OpenClawConfig } from "../config/config.js";
import { coerceSecretRef, type SecretProviderConfig } from "../config/types.secrets.js";
import {
  findPluginConfigEntry,
  hasPluginConfigId,
  normalizePluginConfigId,
} from "../plugins/plugin-config-trust.js";
import { isRecord } from "./shared.js";
import { parseEnvAssignmentValue } from "./storage-scan.js";
export function scrubEnvRaw(
  raw: string,
  migratedValues: Set<string>,
  allowedEnvKeys: Set<string>,
): string {
  if (migratedValues.size === 0 || allowedEnvKeys.size === 0) {
    return raw;
  }
  const lines = raw.split(/\r?\n/);
  const nextLines = lines.filter((line) => {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    return (
      !match ||
      !allowedEnvKeys.has(match[1] ?? "") ||
      !migratedValues.has(parseEnvAssignmentValue(match[2] ?? ""))
    );
  });
  if (nextLines.length === lines.length) {
    return raw;
  }
  const hadTrailingNewline = raw.endsWith("\n");
  const joined = nextLines.join("\n");
  return hadTrailingNewline || joined.length === 0
    ? `${joined}${joined.endsWith("\n") ? "" : "\n"}`
    : joined;
}

export function applyProviderPlanMutations(params: {
  config: OpenClawConfig;
  upserts: Record<string, SecretProviderConfig> | undefined;
  deletes: string[] | undefined;
}): boolean {
  const currentProviders = params.config.secrets?.providers ?? {};
  let changed = false;

  for (const providerAlias of params.deletes ?? []) {
    if (!Object.hasOwn(currentProviders, providerAlias)) {
      continue;
    }
    delete currentProviders[providerAlias];
    changed = true;
  }

  for (const [providerAlias, providerConfig] of Object.entries(params.upserts ?? {})) {
    const previous = currentProviders[providerAlias];
    if (isDeepStrictEqual(previous, providerConfig)) {
      continue;
    }
    currentProviders[providerAlias] = providerConfig;
    changed = true;
  }

  for (const providerConfig of Object.values(params.upserts ?? {})) {
    if (providerConfig.source !== "exec" || !("pluginIntegration" in providerConfig)) {
      continue;
    }
    // Plugin-managed exec providers fail closed unless the owner is active.
    // A secrets plan that upserts one must also make that owner resolvable.
    const pluginId = normalizePluginConfigId(providerConfig.pluginIntegration.pluginId);
    params.config.plugins ??= {};
    if (params.config.plugins.enabled === false) {
      throw new Error(
        `Cannot apply plugin-managed SecretRef provider "${pluginId}" because plugins.enabled is false. Enable plugins before applying this plan.`,
      );
    }
    if (hasPluginConfigId(params.config.plugins.deny, pluginId)) {
      throw new Error(
        `Cannot apply plugin-managed SecretRef provider "${pluginId}" because plugins.deny includes "${pluginId}". Remove the deny rule before applying this plan.`,
      );
    }
    const previousEntry = findPluginConfigEntry(params.config.plugins.entries, pluginId);
    if (previousEntry?.enabled === false) {
      throw new Error(
        `Cannot apply plugin-managed SecretRef provider "${pluginId}" because plugins.entries.${pluginId}.enabled is false. Enable the plugin explicitly before applying this plan.`,
      );
    }
    if (
      Array.isArray(params.config.plugins.allow) &&
      params.config.plugins.allow.length > 0 &&
      !hasPluginConfigId(params.config.plugins.allow, pluginId)
    ) {
      throw new Error(
        `Cannot apply plugin-managed SecretRef provider "${pluginId}" because plugins.allow does not include "${pluginId}". Add the plugin to plugins.allow before applying this plan.`,
      );
    }
    params.config.plugins.entries ??= {};
    if (previousEntry?.enabled === true) {
      continue;
    }
    params.config.plugins.entries[pluginId] = {
      ...previousEntry,
      enabled: true,
    };
    changed = true;
  }

  if (!changed) {
    return false;
  }

  params.config.secrets ??= {};
  if (Object.keys(currentProviders).length === 0) {
    if ("providers" in params.config.secrets) {
      delete params.config.secrets.providers;
    }
    return true;
  }
  params.config.secrets.providers = currentProviders;
  return true;
}

export function asSecretObject(value: unknown): Record<string, unknown> | undefined {
  let object = value;
  if (typeof value === "string") {
    if (!value.trimStart().startsWith("{")) {
      return undefined;
    }
    try {
      object = JSON.parse(value.trim());
    } catch {
      return undefined;
    }
  }
  return isRecord(object) && Object.keys(object).length > 0 && !coerceSecretRef(object)
    ? object
    : undefined;
}
