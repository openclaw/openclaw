import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeMediaProviderId } from "../../../packages/media-understanding-common/src/provider-id.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolveProviderEntryApiKeyProfileReference } from "../../agents/model-auth.js";
import { modelTransportRoutesPhysicallyMatch } from "../../agents/model-compat-catalog.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { findNormalizedProviderValue, normalizeProviderId } from "../../agents/model-selection.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderEntry,
} from "../../config/model-provider-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolveConfiguredMediaEntryCapabilities,
  resolveEffectiveMediaEntryCapabilities,
} from "../../media-understanding/entry-capabilities.js";
import { loadManifestMetadataSnapshot } from "../../plugins/manifest-contract-eligibility.js";

type ProbeEndpoint = { provider: string; model?: string; baseUrl?: string };

export async function createMediaEndpointProbeResolver(params: {
  cfg: OpenClawConfig;
  store: AuthProfileStore;
  agentId: string;
  workspaceDir?: string;
}): Promise<((target: ProbeEndpoint) => string[]) | undefined> {
  const { cfg, store, workspaceDir } = params;
  const entries = (cfg.tools?.media?.models ?? []).filter(
    (entry) =>
      (entry.type ?? (entry.command ? "cli" : "provider")) === "provider" &&
      normalizeOptionalString(entry.profile ?? entry.preferredProfile),
  );
  if (!entries.length) {
    return undefined;
  }
  const { collectPreparedModelRuntimeConfiguredRefs } =
    await import("../../agents/prepared-model-runtime.configured.js");
  const shared = new Set(
    collectPreparedModelRuntimeConfiguredRefs(cfg, params.agentId)
      .filter((ref) => ref.kind === "selector" && !ref.capability)
      .flatMap((ref) => splitTrailingAuthProfile(ref.value).profile ?? []),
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
  const resolveEndpoint = (target: ProbeEndpoint) => {
    const provider = normalizeProviderId(target.provider);
    const configured = resolveMergedModelProviderEntry(cfg, provider)?.providerConfig;
    const owners = metadata.owners.modelCatalogProviders.get(provider) ?? [];
    const catalog =
      owners.length === 1 ? metadata.byPluginId.get(owners[0]!)?.modelCatalog : undefined;
    const alias = findNormalizedProviderValue(catalog?.aliases, provider);
    const manifest = findNormalizedProviderValue(catalog?.providers, alias?.provider ?? provider);
    return (
      normalizeOptionalString(
        target.model
          ? findConfiguredProviderModel(configured, provider, target.model)?.baseUrl
          : undefined,
      ) ??
      normalizeOptionalString(configured?.baseUrl) ??
      normalizeOptionalString(target.baseUrl) ??
      normalizeOptionalString(
        target.model
          ? findConfiguredProviderModel(manifest, provider, target.model)?.baseUrl
          : undefined,
      ) ??
      normalizeOptionalString(alias?.baseUrl ?? manifest?.baseUrl)
    );
  };
  return (target) => {
    const baseUrl = resolveEndpoint(target);
    if (!baseUrl) {
      return [];
    }
    const authProvider = resolveProviderIdForAuth(target.provider, authScope);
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
          resolveEndpoint({ provider: entryProvider });
        const sameEndpoint =
          !mediaUrl || modelTransportRoutesPhysicallyMatch({ baseUrl }, { baseUrl: mediaUrl });
        (sameEndpoint ? here : elsewhere).add(profileId);
      }
    }
    return [...elsewhere].filter((profileId) => !here.has(profileId));
  };
}
