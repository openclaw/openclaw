import { listModelRefsFromConfigValue } from "@openclaw/model-catalog-core/configured-model-refs";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeMediaProviderId } from "../../../packages/media-understanding-common/src/provider-id.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolveProviderEntryApiKeyProfileReference } from "../../agents/model-auth.js";
import { modelTransportRoutesMatch } from "../../agents/model-compat-catalog.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { findNormalizedProviderValue, normalizeProviderId } from "../../agents/model-selection.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { resolveMergedModelProviderEntry } from "../../config/model-provider-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolveConfiguredMediaEntryCapabilities,
  resolveEffectiveMediaEntryCapabilities,
} from "../../media-understanding/entry-capabilities.js";
import { loadManifestMetadataSnapshot } from "../../plugins/manifest-contract-eligibility.js";

export async function resolveMediaEndpointProbeExclusions(params: {
  cfg: OpenClawConfig;
  store: AuthProfileStore;
  providers: string[];
  workspaceDir?: string;
}): Promise<Map<string, string[]>> {
  const { cfg, store, workspaceDir } = params;
  const entries = (cfg.tools?.media?.models ?? []).filter(
    (entry) =>
      (entry.type ?? (entry.command ? "cli" : "provider")) === "provider" &&
      normalizeOptionalString(entry.profile ?? entry.preferredProfile),
  );
  const exclusions = new Map<string, string[]>();
  if (!entries.length) {
    return exclusions;
  }
  const shared = new Set(
    [cfg.agents?.defaults, ...Object.values(cfg.agents?.entries ?? {})]
      .flatMap((agent) => [agent?.model, agent?.utilityModel])
      .flatMap(listModelRefsFromConfigValue)
      .flatMap((ref) => splitTrailingAuthProfile(ref).profile ?? []),
  );
  for (const provider of Object.keys(cfg.models?.providers ?? {})) {
    const binding = resolveProviderEntryApiKeyProfileReference({ cfg, provider, store });
    if (binding.kind === "profile") {
      shared.add(binding.profileId);
    }
  }
  const metadata = loadManifestMetadataSnapshot({ config: cfg, workspaceDir });
  const providerRegistry = entries.some((entry) => !resolveConfiguredMediaEntryCapabilities(entry))
    ? (
        await import("../../media-understanding/provider-capability-registry.js")
      ).buildMediaUnderstandingCapabilityRegistry(cfg)
    : new Map();
  const authScope = { config: cfg, workspaceDir };
  for (const rawProvider of params.providers) {
    const provider = normalizeProviderId(rawProvider);
    const authProvider = resolveProviderIdForAuth(provider, authScope);
    const configured = resolveMergedModelProviderEntry(cfg, provider)?.providerConfig;
    const owners = metadata.owners.modelCatalogProviders.get(provider) ?? [];
    const catalogUrls = owners.flatMap((pluginId) => {
      const catalog = metadata.byPluginId.get(pluginId)?.modelCatalog;
      const alias = findNormalizedProviderValue(catalog?.aliases, provider);
      const baseUrl =
        alias?.baseUrl ??
        findNormalizedProviderValue(catalog?.providers, alias?.provider ?? provider)?.baseUrl;
      return baseUrl ? [baseUrl] : [];
    });
    const baseUrl = normalizeOptionalString(configured?.baseUrl) ?? catalogUrls[0];
    if (!baseUrl) {
      continue;
    }
    const here = new Set(shared);
    const elsewhere = new Set<string>();
    for (const entry of entries) {
      const entryProvider = normalizeMediaProviderId(entry.provider ?? "");
      if (resolveProviderIdForAuth(entryProvider, authScope) !== authProvider) {
        continue;
      }
      const profileId = normalizeOptionalString(entry.profile ?? entry.preferredProfile);
      if (!profileId) {
        continue;
      }
      const capabilities = resolveEffectiveMediaEntryCapabilities({ entry, providerRegistry });
      if (!capabilities?.length) {
        here.add(profileId);
        continue;
      }
      for (const capability of capabilities) {
        const mediaUrl =
          normalizeOptionalString(entry.baseUrl) ??
          normalizeOptionalString(cfg.tools?.media?.[capability]?.baseUrl) ??
          normalizeOptionalString(
            resolveMergedModelProviderEntry(cfg, entryProvider)?.providerConfig?.baseUrl,
          );
        const sameEndpoint =
          !mediaUrl ||
          modelTransportRoutesMatch({ baseUrl }, { baseUrl: mediaUrl }, metadata.owners);
        (sameEndpoint ? here : elsewhere).add(profileId);
      }
    }
    exclusions.set(
      provider,
      [...elsewhere].filter((profileId) => !here.has(profileId)),
    );
  }
  return exclusions;
}
