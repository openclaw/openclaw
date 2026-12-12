import type { PluginManifestProviderEndpoint } from "./manifest-types.js";

function hostMatchesSuffix(host: string, suffix: string): boolean {
  if (!suffix) {
    return false;
  }
  return suffix.startsWith(".") || suffix.startsWith("-")
    ? host.endsWith(suffix)
    : host === suffix || host.endsWith(`.${suffix}`);
}

/** Matches endpoint facts normalized by their metadata or catalog preparation owner. */
export function matchesPluginProviderEndpoint(
  endpoint: PluginManifestProviderEndpoint,
  params: {
    host: string;
    normalizedBaseUrl?: string;
  },
): boolean {
  return (
    (endpoint.hosts ?? []).includes(params.host) ||
    (endpoint.hostSuffixes ?? []).some((suffix) => hostMatchesSuffix(params.host, suffix)) ||
    Boolean(params.normalizedBaseUrl && endpoint.baseUrls?.includes(params.normalizedBaseUrl))
  );
}
