import type { NormalizedPluginsConfig } from "./config-normalization-shared.js";
import type { PackEntryIdHints } from "./package-entry-resolution.js";

export { normalizePluginsConfigWithResolverCore as normalizePluginsConfigWithResolver } from "./config-normalization-shared.js";

/** Keep a configured released spelling only for the entry that declared its runtime file. */
export function configuredPackEntryId(
  candidate: PackEntryIdHints & { effectivePluginId?: string },
  config: NormalizedPluginsConfig,
) {
  if (!candidate.runtimeIdHint) {
    return candidate.effectivePluginId;
  }
  const named = (id: string) => {
    const key = id.toLowerCase();
    return (
      Object.hasOwn(config.entries, key) ||
      config.allow.includes(key) ||
      config.deny.includes(key) ||
      config.slots.memory === id ||
      config.slots.contextEngine === id
    );
  };
  return named(candidate.runtimeIdHint) && !named(candidate.idHint)
    ? candidate.runtimeIdHint
    : candidate.effectivePluginId;
}
