import type { PluginRegistry } from "./registry-types.js";
import { normalizePluginRepositoryUrl } from "./repository-source-url.js";
import { getActivePluginRegistry } from "./runtime.js";
import { getPluginRegistryForContext } from "./runtime/gateway-request-scope.js";
export { normalizePluginRepositoryUrl } from "./repository-source-url.js";

const SourceId = /^[a-z0-9][a-z0-9._-]{0,127}\/[a-z0-9][a-z0-9._-]{0,127}$/u;

/** Explicit selection never falls through to another plugin or the native source. */
export function resolvePluginRepositorySource(
  id: string,
  url: string,
  registry: PluginRegistry | null | undefined = getPluginRegistryForContext() ??
    getActivePluginRegistry(),
) {
  if (!SourceId.test(id) || !normalizePluginRepositoryUrl(url)) {
    throw new Error("Select a supported repository URL with its repository source.");
  }
  const entry = registry?.repositorySources.find(
    ({ pluginId, provider }) => `${pluginId}/${provider.id}` === id,
  );
  entry?.assertCurrent();
  const resolved = entry?.provider.resolve(url);
  if (!entry || !resolved || !normalizePluginRepositoryUrl(resolved.url)) {
    throw new Error(
      "The selected repository source is unavailable or does not accept this URL. Enable its plugin and retry.",
    );
  }
  const resolvedUrl = resolved.url;
  const assertCurrent = () => {
    entry.assertCurrent();
    if (entry.provider.resolve(url)?.url !== resolvedUrl) {
      throw new Error("Repository source changed; select it again.");
    }
  };
  assertCurrent();
  return {
    id,
    url: resolvedUrl,
    transport: entry.provider,
    ...(resolved.display ? { display: { ...resolved.display } } : {}),
    assertCurrent,
  };
}
