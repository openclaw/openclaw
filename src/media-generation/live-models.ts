import type { UnifiedModelCatalogEntry } from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { MediaGenerationCatalogKind } from "../../packages/media-generation-core/src/catalog.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import {
  createProviderApiKeyResolver,
  createProviderAuthResolver,
} from "../agents/models-config.providers.secrets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolvePluginCapabilityProviders } from "../plugins/capability-provider-runtime.js";
import type { PluginRegistry } from "../plugins/registry-types.js";

const log = createSubsystemLogger("media-generation");

const REGISTRY_KEYS = {
  image_generation: "imageGenerationProviders",
  video_generation: "videoGenerationProviders",
  music_generation: "musicGenerationProviders",
} as const;

const LIVE_CATALOG_TIMEOUT_MS = 10_000;

/**
 * Models one provider serves for a generation kind, from the provider's registered live
 * catalog. Undefined means there is no live answer (no hook, no auth, empty or failed), and
 * the caller shows the provider's static ids as examples.
 */
export async function listLiveGenerationModels(params: {
  cfg?: OpenClawConfig;
  kind: MediaGenerationCatalogKind;
  provider: string;
  authStore?: AuthProfileStore;
  workspaceDir?: string;
  agentDir?: string;
}): Promise<UnifiedModelCatalogEntry[] | undefined> {
  const cfg = params.cfg ?? {};
  const registries: PluginRegistry[] = [];
  // The registries that serve the generation providers also own their catalog hooks.
  resolvePluginCapabilityProviders({ key: REGISTRY_KEYS[params.kind], cfg }, (selected) => {
    if (selected) {
      registries.push(selected);
    }
  });
  const providerId = normalizeProviderId(params.provider);
  const liveCatalog = registries
    .flatMap((registry) => registry.modelCatalogProviders)
    .find(
      (entry) =>
        normalizeProviderId(entry.provider.provider) === providerId &&
        entry.provider.kinds.includes(params.kind) &&
        entry.provider.liveCatalog,
    )?.provider.liveCatalog;
  if (!liveCatalog) {
    return undefined;
  }
  const authStore = params.authStore ?? { version: 1, profiles: {} };
  const authInputs = [process.env, authStore, cfg, undefined, params.workspaceDir] as const;
  try {
    const rows = await liveCatalog({
      config: cfg,
      env: process.env,
      agentDir: params.agentDir,
      workspaceDir: params.workspaceDir,
      resolveProviderApiKey: (id) =>
        id?.trim()
          ? createProviderApiKeyResolver(...authInputs)(id)
          : { apiKey: undefined, discoveryApiKey: undefined },
      resolveProviderAuth: (id, options) =>
        id?.trim()
          ? createProviderAuthResolver(...authInputs)(id, options)
          : { apiKey: undefined, mode: "none", source: "none" },
      includeLive: true,
      timeoutMs: LIVE_CATALOG_TIMEOUT_MS,
    });
    const models = (rows ?? []).filter(
      (row) => row.kind === params.kind && normalizeProviderId(row.provider) === providerId,
    );
    return models.length > 0 ? models : undefined;
  } catch (error) {
    // A failed live list falls back to the static examples; generation still sends any id.
    log.warn(
      `${params.provider} ${params.kind} live model list failed: ${formatErrorMessage(error)}`,
    );
    return undefined;
  }
}
