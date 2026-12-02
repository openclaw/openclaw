import type { PluginManifestRecord } from "./manifest-registry.types.js";
import { readPackEntryAlias, recordPackEntryAlias } from "./pack-entry-alias.js";
import { normalizePluginPolicyId } from "./plugin-policy-id.js";
import { normalizePluginIdScope } from "./plugin-scope.js";

type PluginIdentityRecord = Pick<PluginManifestRecord, "id"> &
  Partial<
    Pick<
      PluginManifestRecord,
      | "providers"
      | "channels"
      | "setup"
      | "cliBackends"
      | "modelCatalog"
      | "providerAuthAliases"
      | "legacyPluginIds"
      | "packageManifest"
    >
  >;

function listPluginRegistryNormalizerAliases(plugin: PluginIdentityRecord): readonly string[] {
  return [
    ...(plugin.providers ?? []),
    ...(plugin.channels ?? []),
    ...(plugin.setup?.providers?.map((provider) => provider.id) ?? []),
    ...(plugin.cliBackends ?? []),
    ...(plugin.setup?.cliBackends ?? []),
    ...Object.keys(plugin.modelCatalog?.providers ?? {}),
    ...Object.keys(plugin.modelCatalog?.aliases ?? {}),
    ...Object.keys(plugin.providerAuthAliases ?? {}),
    ...(plugin.legacyPluginIds ?? []),
  ];
}

export function createPluginManifestIdNormalizer(
  registry: { plugins: readonly PluginIdentityRecord[] },
  installedPluginIds: readonly string[] = [],
): (pluginId: string) => string {
  const aliases = new Map<string, string>();
  for (const pluginId of installedPluginIds) {
    const policyId = normalizePluginPolicyId(pluginId);
    if (policyId) {
      aliases.set(policyId, pluginId);
    }
  }
  const packNamespaces = new Set<string>();
  const declared = new Map<string, string | null>();
  for (const plugin of registry.plugins) {
    const id = normalizePluginPolicyId(plugin.id);
    aliases.set(id, plugin.id);
    const runtimeId = readPackEntryAlias(plugin);
    if (runtimeId || (plugin.packageManifest?.extensions?.length ?? 0) > 1) {
      packNamespaces.add(id.slice(0, id.lastIndexOf("/") + 1));
    }
    if (runtimeId) {
      const key = normalizePluginPolicyId(runtimeId);
      declared.set(key, declared.has(key) && declared.get(key) !== plugin.id ? null : plugin.id);
    }
  }
  for (const [alias, id] of declared) {
    if (id && !aliases.has(alias)) {
      aliases.set(alias, id);
    }
  }
  for (const plugin of registry.plugins.toSorted((left, right) =>
    left.id.localeCompare(right.id),
  )) {
    const pluginId = plugin.id.trim();
    if (!pluginId) {
      continue;
    }
    aliases.set(normalizePluginPolicyId(pluginId), plugin.id);
    for (const alias of listPluginRegistryNormalizerAliases(plugin)) {
      const policyId = normalizePluginPolicyId(alias);
      if (
        policyId &&
        !aliases.has(policyId) &&
        !(
          policyId.includes("/") &&
          packNamespaces.has(policyId.slice(0, policyId.lastIndexOf("/") + 1))
        )
      ) {
        aliases.set(policyId, pluginId);
      }
    }
  }
  return (pluginId) => aliases.get(normalizePluginPolicyId(pluginId)) ?? pluginId.trim();
}

/** Policy uses only package-declaration aliases. Provider/channel aliases keep their own scope. */
export function createPackEntryIdNormalizer(
  plugins: readonly { id: string; runtimeId: string }[],
  installedIds: readonly string[] = [],
) {
  return plugins.length
    ? createPluginManifestIdNormalizer(
        {
          plugins: plugins.map(({ id, runtimeId }) => recordPackEntryAlias({ id }, runtimeId)),
        },
        installedIds,
      )
    : undefined;
}

/** Read only host-verified entry aliases from manifest or projected inventory records. */
export function createPackEntryRecordNormalizer(
  records: readonly ({ id: string } | { pluginId: string })[],
) {
  if (!records.some(readPackEntryAlias)) {
    return undefined;
  }
  const names: { id: string; runtimeId: string }[] = [];
  const ids: string[] = [];
  for (const record of records) {
    const id = "pluginId" in record ? record.pluginId : record.id;
    ids.push(id);
    const runtimeId = readPackEntryAlias(record);
    if (runtimeId) {
      names.push({ id, runtimeId });
    }
  }
  return createPackEntryIdNormalizer(names, ids);
}

export function normalizeInstalledPluginIdScope(
  pluginIds: readonly string[] | undefined,
  plugins: readonly { pluginId: string }[],
): string[] | undefined {
  const resolve =
    pluginIds?.some((id) => id.includes("/")) && createPackEntryRecordNormalizer(plugins);
  return normalizePluginIdScope(resolve ? pluginIds?.map(resolve) : pluginIds);
}
