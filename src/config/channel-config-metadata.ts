import {
  hasSensitiveUrlHintTag,
  SENSITIVE_URL_HINT_TAG,
} from "@openclaw/net-policy/redact-sensitive-url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChannelDmAllowFromMode } from "../channels/plugins/dm-access.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import {
  getOfficialExternalPluginCatalogEntryForPackage,
  getOfficialExternalPluginCatalogManifest,
  resolveOfficialExternalPluginId,
} from "../plugins/official-external-plugin-catalog.js";
import type { PluginPackageChannelDoctorCapabilities } from "../plugins/package-manifest.types.js";
import type { PluginOrigin } from "../plugins/plugin-origin.types.js";
import { collectPluginProviderRequestOwners } from "../plugins/plugin-provider-request-policy.js";
import { groupPluginRecords, PLUGIN_ORIGIN_PRIORITIES } from "../plugins/record-groups.js";
import { widenOfficialExternalChannelSecretSchema } from "./official-external-channel-secret-schema.js";
import type { ChannelUiMetadata, PluginUiMetadata } from "./schema.js";

type ChannelSchemaMetadataWithOwnership = ChannelUiMetadata & {
  schemaPluginId?: string;
  schemaPluginOrigin: PluginOrigin;
};

type ChannelMetadataRecord = ChannelSchemaMetadataWithOwnership & {
  originRank: number;
};

export type ChannelDmPolicyMetadata = {
  id: string;
  dmAllowFromMode?: ChannelDmAllowFromMode;
  dmAllowFromKey?: string;
  dmSupportsPairing?: boolean;
  openDmRequiresAllowFromWildcard?: boolean;
};

type ChannelDmPolicyMetadataRecord = ChannelDmPolicyMetadata & {
  originRank: number;
};

const CHANNEL_CONFIG_SCHEMA_MAX_TRAVERSAL_DEPTH = 256;

function assertChannelConfigSchemaTraversalDepth(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
): void {
  if (!value || typeof value !== "object" || seen.has(value)) {
    return;
  }
  if (depth > CHANNEL_CONFIG_SCHEMA_MAX_TRAVERSAL_DEPTH) {
    throw new Error(
      `channel config schema exceeds maximum traversal depth of ${CHANNEL_CONFIG_SCHEMA_MAX_TRAVERSAL_DEPTH}`,
    );
  }
  seen.add(value);
  const children = Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : [];
  for (const child of children) {
    assertChannelConfigSchemaTraversalDepth(child, depth + 1, seen);
  }
}

export function collectPluginSchemaMetadataCore(
  registry: PluginManifestRegistry,
): PluginUiMetadata[] {
  const requestOwners = groupPluginRecords(
    collectPluginProviderRequestOwners(registry.plugins),
    ([, owner]) => owner.plugin,
  );
  const deduped = new Map<
    string,
    PluginUiMetadata & {
      originRank: number;
    }
  >();

  for (const record of registry.plugins) {
    const current = deduped.get(record.id);
    const nextRank = PLUGIN_ORIGIN_PRIORITIES[record.origin]?.explicit ?? Number.MAX_SAFE_INTEGER;
    if (current && current.originRank <= nextRank) {
      continue;
    }
    deduped.set(record.id, {
      id: record.id,
      name: record.name,
      description: record.description,
      configArgvPaths: record.configContracts?.argvPaths,
      configSecretInputPaths: record.configContracts?.secretInputs?.paths.map(
        (entry) => entry.path,
      ),
      configUiHints: record.configUiHints,
      configGroups: record.configGroups,
      configSchema: record.configSchema,
      providerRequest: record.providerRequest
        ? {
            providers: Object.fromEntries(
              (requestOwners.get(record) ?? []).map(([provider, { policy }]) => [provider, policy]),
            ),
          }
        : undefined,
      originRank: nextRank,
    });
  }

  return [...deduped.values()]
    .toSorted((left, right) => left.id.localeCompare(right.id))
    .map(({ originRank: _originRank, ...record }) => record);
}

function prepareChannelConfigSchema(
  origin: PluginOrigin,
  channelId: string,
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  try {
    if (schema !== undefined) {
      assertChannelConfigSchemaTraversalDepth(schema);
    }
    return widenOfficialExternalChannelSecretSchema({ channelId, schema });
  } catch (error) {
    if (origin === "bundled") {
      throw error;
    }
    return schema;
  }
}

function collectSelectedChannelOwners(
  registry: PluginManifestRegistry,
  selectedPluginIds?: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const selectedOwners = new Map<string, string>();
  for (const record of registry.plugins.toSorted(
    (left, right) =>
      PLUGIN_ORIGIN_PRIORITIES[left.origin]?.explicit -
      PLUGIN_ORIGIN_PRIORITIES[right.origin]?.explicit,
  )) {
    if (!selectedPluginIds?.has(record.id)) {
      continue;
    }
    for (const channelId of record.channels) {
      if (!selectedOwners.has(channelId)) {
        selectedOwners.set(channelId, record.id);
      }
    }
  }
  return selectedOwners;
}

export function collectChannelSchemaMetadataWithOwnership(
  registry: PluginManifestRegistry,
  selectedPluginIds?: ReadonlySet<string>,
): ChannelSchemaMetadataWithOwnership[] {
  const byChannelId = new Map<string, ChannelMetadataRecord>();
  const selectedOwners = collectSelectedChannelOwners(registry, selectedPluginIds);

  for (const record of registry.plugins) {
    const originRank = PLUGIN_ORIGIN_PRIORITIES[record.origin]?.explicit ?? Number.MAX_SAFE_INTEGER;
    const rootLabel = record.channelCatalogMeta?.label;
    const rootDescription = record.channelCatalogMeta?.blurb;

    for (const channelId of record.channels) {
      if (selectedOwners.has(channelId) && selectedOwners.get(channelId) !== record.id) {
        continue;
      }
      const current = byChannelId.get(channelId);
      if (!current || originRank <= current.originRank) {
        byChannelId.set(channelId, {
          id: channelId,
          label: rootLabel ?? current?.label,
          description: rootDescription ?? current?.description,
          configSchema: current?.configSchema,
          configUiHints: current?.configUiHints,
          schemaPluginId: current?.schemaPluginId,
          schemaPluginOrigin: current?.schemaPluginOrigin ?? record.origin,
          originRank,
        });
      }
    }

    for (const [channelId, channelConfig] of Object.entries(record.channelConfigs ?? {})) {
      if (selectedOwners.has(channelId) && selectedOwners.get(channelId) !== record.id) {
        continue;
      }
      const current = byChannelId.get(channelId);
      if (
        current &&
        current.originRank < originRank &&
        (current.configSchema !== undefined || current.configUiHints !== undefined)
      ) {
        continue;
      }
      const configSchema = prepareChannelConfigSchema(
        record.origin,
        channelId,
        channelConfig.schema,
      );
      byChannelId.set(channelId, {
        id: channelId,
        label: channelConfig.label ?? rootLabel ?? current?.label,
        description: channelConfig.description ?? rootDescription ?? current?.description,
        configSchema,
        configUiHints: channelConfig.uiHints as ChannelUiMetadata["configUiHints"],
        schemaPluginId: configSchema === undefined ? undefined : record.id,
        schemaPluginOrigin: record.origin,
        originRank,
      });
    }
  }

  return [...byChannelId.values()]
    .toSorted((left, right) => left.id.localeCompare(right.id))
    .map(({ originRank: _originRank, ...entry }) => {
      const configUiHints = Object.fromEntries(
        Object.entries(entry.configUiHints ?? {}).map(([path, hint]) => [
          path.trim().replace(/^\./, ""),
          hint,
        ]),
      );
      for (const record of registry.plugins) {
        for (const [rawPath, hint] of Object.entries(
          record.channelConfigs?.[entry.id]?.uiHints ?? {},
        )) {
          const path = rawPath.trim().replace(/^\./, "");
          const sensitiveUrl = hasSensitiveUrlHintTag(hint);
          if (!path || (hint.sensitive !== true && !sensitiveUrl)) {
            continue;
          }
          const current = configUiHints[path];
          configUiHints[path] = {
            ...current,
            ...(hint.sensitive === true ? { sensitive: true } : {}),
            ...(sensitiveUrl
              ? { tags: [...new Set([...(current?.tags ?? []), SENSITIVE_URL_HINT_TAG])] }
              : {}),
          };
        }
      }
      if (Object.keys(configUiHints).length) {
        entry.configUiHints = configUiHints;
      }
      return entry;
    });
}

export function collectChannelSchemaMetadataCore(
  registry: PluginManifestRegistry,
  selectedPluginIds?: ReadonlySet<string>,
): ChannelUiMetadata[] {
  return collectChannelSchemaMetadataWithOwnership(registry, selectedPluginIds).map(
    ({ schemaPluginId: _schemaPluginId, schemaPluginOrigin: _schemaPluginOrigin, ...entry }) =>
      entry,
  );
}

export function collectChannelDmPolicyMetadata(
  registry: PluginManifestRegistry,
  selectedPluginIds?: ReadonlySet<string>,
): ReadonlyMap<string, ChannelDmPolicyMetadata> {
  const byChannelId = new Map<string, ChannelDmPolicyMetadataRecord>();
  const selectedOwners = collectSelectedChannelOwners(registry, selectedPluginIds);

  const put = (
    channelId: string | undefined,
    originRank: number,
    pluginId: string,
    capabilities?: PluginPackageChannelDoctorCapabilities,
  ): void => {
    const id = channelId?.trim();
    if (!id) {
      return;
    }
    const selectedOwner = selectedOwners.get(id);
    if (selectedOwner !== undefined && selectedOwner !== pluginId) {
      return;
    }
    const current = byChannelId.get(id);
    if (current && current.originRank < originRank) {
      return;
    }
    const { dmAllowFromMode, openDmRequiresAllowFromWildcard, dmAllowFromKey, dmSupportsPairing } =
      capabilities ?? {};
    byChannelId.set(id, {
      id,
      ...(dmAllowFromMode ? { dmAllowFromMode } : {}),
      ...(dmAllowFromKey ? { dmAllowFromKey } : {}),
      ...(typeof dmSupportsPairing === "boolean" ? { dmSupportsPairing } : {}),
      ...(typeof openDmRequiresAllowFromWildcard === "boolean"
        ? { openDmRequiresAllowFromWildcard }
        : {}),
      originRank,
    });
  };

  for (const record of registry.plugins) {
    const originRank = PLUGIN_ORIGIN_PRIORITIES[record.origin]?.explicit ?? Number.MAX_SAFE_INTEGER;
    const packageChannelId = record.packageChannel?.id?.trim();
    const officialEntry = getOfficialExternalPluginCatalogEntryForPackage(record.packageName);
    const officialChannel =
      officialEntry && resolveOfficialExternalPluginId(officialEntry) === record.id
        ? getOfficialExternalPluginCatalogManifest(officialEntry)?.channel
        : undefined;
    const officialCapabilities =
      packageChannelId && officialChannel?.id?.trim() === packageChannelId
        ? officialChannel.doctorCapabilities
        : undefined;
    const doctorCapabilities = {
      ...officialCapabilities,
      ...record.packageChannel?.doctorCapabilities,
    };
    for (const channelId of [
      ...record.channels,
      packageChannelId,
      ...Object.keys(record.channelConfigs ?? {}),
    ]) {
      const isPackageChannel =
        channelId === packageChannelId ||
        (channelId !== undefined && record.packageChannel?.aliases?.includes(channelId));
      put(channelId, originRank, record.id, isPackageChannel ? doctorCapabilities : undefined);
    }
  }

  return new Map(
    [...byChannelId.values()]
      .toSorted((left, right) => left.id.localeCompare(right.id))
      .map(({ originRank: _originRank, ...entry }) => [entry.id, entry]),
  );
}
