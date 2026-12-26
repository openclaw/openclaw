import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import {
  getOfficialExternalPluginCatalogEntry,
  getOfficialExternalPluginCatalogManifest,
} from "../plugins/official-external-plugin-catalog.js";
import { getPluginRuntimeGenerationRegistry } from "../plugins/runtime/generation-state.js";
import { resolvePluginWebFetchProvidersAsync } from "../plugins/web-fetch-providers.runtime.js";
import { resolvePluginWebSearchProvidersAsync } from "../plugins/web-search-providers.runtime.js";

function isUnselectedKeylessSearchPlugin(record: PluginManifestRecord, selected: string) {
  const ids = record.contracts?.webSearchProviders;
  if (!record.trustedOfficialInstall || !ids?.length) {
    return false;
  }
  const entry = getOfficialExternalPluginCatalogEntry(record.id);
  const keylessIds =
    entry && getOfficialExternalPluginCatalogManifest(entry)?.keylessWebSearchProviderIds;
  return ids.every(
    (id) => normalizeLowercaseStringOrEmpty(id) !== selected && keylessIds?.includes(id),
  );
}

function resolveSearchCredentials(
  params: Parameters<typeof resolvePluginWebSearchProvidersAsync>[0],
) {
  const records = params.manifestRecords;
  if (!records || params.onlyPluginIds || params.origin || getPluginRuntimeGenerationRegistry()) {
    return resolvePluginWebSearchProvidersAsync(params);
  }
  const selected = normalizeLowercaseStringOrEmpty(params.config?.tools?.web?.search?.provider);
  const candidates = records.filter((record) => !isUnselectedKeylessSearchPlugin(record, selected));
  return resolvePluginWebSearchProvidersAsync(
    candidates.length === records.length
      ? params
      : { ...params, onlyPluginIds: candidates.map(({ id }) => id) },
  );
}

export const runtimeWebToolsFallbackProviders = {
  resolvePluginWebFetchProviders: resolvePluginWebFetchProvidersAsync,
  resolvePluginWebSearchProviders: resolveSearchCredentials,
};
