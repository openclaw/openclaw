import { normalizeProviderIdForAuth } from "@openclaw/model-catalog-core/provider-id";

export function createOAuthRefreshAuthority(
  externalCliProfiles: readonly { profileId: string }[],
  canRefreshProviderOAuth: ((provider: string) => boolean) | undefined,
): (provider: string, profileId: string) => boolean {
  const externalProfileIds = new Set(externalCliProfiles.map((profile) => profile.profileId));
  const pluginCache = new Map<string, boolean>();
  const canPluginRefresh = (provider: string) => {
    if (!canRefreshProviderOAuth) {
      return false;
    }
    const key = normalizeProviderIdForAuth(provider);
    let allowed = pluginCache.get(key);
    if (allowed === undefined) {
      allowed = canRefreshProviderOAuth(provider);
      pluginCache.set(key, allowed);
    }
    return allowed;
  };
  return (provider, profileId) =>
    provider === "openai" || externalProfileIds.has(profileId) || canPluginRefresh(provider);
}
