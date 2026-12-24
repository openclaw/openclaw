import { resolveCompatibilityHostVersion } from "../version.js";
import { readCurrentInstalledPluginIndex } from "./installed-plugin-index-store.js";
import { getPluginValueInstance } from "./plugin-instance-scope.js";
import type { PluginWebFetchProviderEntry } from "./web-provider-types.js";

export async function readHistoricalWebFetchRegistrations(
  entries: readonly PluginWebFetchProviderEntry[],
  env: NodeJS.ProcessEnv,
  writer: string | null,
) {
  const fetch = new Set<string>(),
    searchOnly = new Map<string, readonly string[]>(),
    unavailable = new Set<string>();
  const prior =
    writer && writer !== resolveCompatibilityHostVersion(env)
      ? await readCurrentInstalledPluginIndex({
          env,
          artifactPreservingReadOnly: true,
          requireValidIfPresent: true,
        }).catch(() => null)
      : null;
  if (prior && prior.hostContractVersion === writer) {
    for (const row of prior.plugins) {
      if (!row.enabled) {
        continue;
      }
      const contracts = row.contributions?.contracts;
      if (!contracts) {
        continue;
      }
      for (const id of contracts.webFetchProviders ?? []) {
        if (!entries.some((e) => e.id === id && e.pluginId === row.pluginId)) {
          unavailable.add(id);
        }
      }
      for (const e of entries) {
        if (e.pluginId !== row.pluginId) {
          continue;
        }
        const owner = getPluginValueInstance(e.createTool)?.owner;
        if (
          !owner ||
          owner.revoked ||
          owner.record.id !== row.pluginId ||
          owner.record.packageName !== row.packageName ||
          owner.record.origin !== row.origin
        ) {
          continue;
        }
        if (contracts.webFetchProviders?.includes(e.id)) {
          fetch.add(e.id);
        } else if (!contracts.webFetchProviders?.length && contracts.webSearchProviders?.length) {
          searchOnly.set(e.id, contracts.webSearchProviders);
        }
      }
    }
  }
  return { fetch, searchOnly, unavailable };
}
