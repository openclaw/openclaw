import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderSyntheticAuthResult } from "../plugins/provider-external-auth.types.js";
import { prepareSyntheticAuthWithProvider } from "../plugins/provider-synthetic-auth.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import type { ProviderPlugin } from "../plugins/types.js";

export function preparedSyntheticAuthProviderScope(
  providerIds: readonly string[],
): ReadonlySet<string> {
  const scoped = new Set(providerIds.map((id) => normalizeProviderId(id)));
  if (scoped.has("openai")) {
    scoped.add("codex");
  }
  if (scoped.has("anthropic")) {
    scoped.add("claude-cli");
  }
  return scoped;
}

export function scopeSyntheticAuthProviderRefs(
  refs: readonly string[],
  providerDiscoveryProviderIds: readonly string[] | undefined,
): string[] {
  const scope =
    providerDiscoveryProviderIds &&
    preparedSyntheticAuthProviderScope(providerDiscoveryProviderIds);
  return refs.filter((ref) => !scope || scope.has(normalizeProviderId(ref)));
}

export function listPreparedSyntheticAuthProviderRefs(
  providers: readonly ProviderPlugin[],
): string[] {
  return [
    ...new Set(
      providers.flatMap((provider) =>
        provider.resolveSyntheticAuth || provider.prepareSyntheticAuth
          ? [provider.id, ...(provider.aliases ?? []), ...(provider.hookAliases ?? [])]
          : [],
      ),
    ),
    // oxlint-disable-next-line unicorn/no-array-sort -- This deduplicated array is fresh and private until returned.
  ].sort((left, right) => left.localeCompare(right));
}

export function listRegistrySyntheticAuthProviderRefs(registry: PluginRegistry | undefined) {
  return listPreparedSyntheticAuthProviderRefs(
    registry?.providers.map(({ provider }) => provider) ?? [],
  );
}

export async function prepareSyntheticAuth(params: {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  workspaceDir?: string;
  provider: string;
  providers: readonly ProviderPlugin[];
}): Promise<ProviderSyntheticAuthResult | undefined> {
  const normalizedProvider = normalizeProviderId(params.provider);
  const providerPlugin = params.providers.find((candidate) =>
    [candidate.id, ...(candidate.aliases ?? []), ...(candidate.hookAliases ?? [])].some(
      (ref) => normalizeProviderId(ref) === normalizedProvider,
    ),
  );
  const context = {
    config: params.config,
    provider: params.provider,
    providerConfig: Object.entries(params.config.models?.providers ?? {}).find(
      ([providerId]) => normalizeProviderId(providerId) === normalizedProvider,
    )?.[1],
  };
  return providerPlugin
    ? await prepareSyntheticAuthWithProvider(providerPlugin, context, params)
    : undefined;
}
