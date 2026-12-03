import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  type CapabilityModelProviderCandidate,
  findCapabilityProviderById,
} from "../../../packages/media-generation-core/src/capability-model-ref.js";
import { parseGenerationModelRef } from "../../../packages/media-generation-core/src/model-ref.js";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { providerHasGenericConfig } from "./shared.js";

async function listRuntimeGenerationProviders(
  kind: "image" | "video" | "music",
  cfg: OpenClawConfig,
) {
  if (kind === "image") {
    return (await import("../../image-generation/runtime.js")).listRuntimeImageGenerationProviders({
      config: cfg,
    });
  }
  if (kind === "video") {
    return (await import("../../video-generation/runtime.js")).listRuntimeVideoGenerationProviders({
      config: cfg,
    });
  }
  return (await import("../../media-generation/registry.js")).listMusicGenerationProviders(cfg);
}

/**
 * Lists generation providers in the order the generation runtime would try them. `available`
 * means the runtime selector would use the provider (explicitly configured or ready); `selected`
 * marks the first one it would try.
 */
export async function listGenerationProviders(
  kind: "image" | "video" | "music",
  cfg: OpenClawConfig,
  agentId: string,
) {
  const providers = await listRuntimeGenerationProviders(kind, cfg);
  const { resolveCapabilityModelCandidatesAsync } =
    await import("../../media-generation/runtime-shared.js");
  const candidates = await resolveCapabilityModelCandidatesAsync({
    cfg,
    modelConfig: cfg.agents?.defaults?.mediaModels?.[kind],
    parseModelRef: parseGenerationModelRef,
    agentDir: resolveAgentDir(cfg, agentId),
    listProviders: () => providers,
  });
  // Candidates keep the configured provider id, which can be an alias; rows use canonical ids.
  const order = [
    ...new Set(
      candidates.map(
        (candidate) =>
          findCapabilityProviderById<CapabilityModelProviderCandidate>({
            providers,
            providerId: candidate.provider,
            normalizeProviderId,
          })?.id ?? candidate.provider,
      ),
    ),
  ];
  const rank = (id: string) => {
    const index = order.indexOf(id);
    return index === -1 ? order.length : index;
  };
  return providers
    .toSorted((a, b) => rank(a.id) - rank(b.id))
    .map((provider) => {
      const capabilitiesByModel =
        "capabilitiesByModel" in provider ? provider.capabilitiesByModel : undefined;
      const catalogByModel = "catalogByModel" in provider ? provider.catalogByModel : undefined;
      const available = order.includes(provider.id);
      const entry: Record<string, unknown> = {
        available,
        configured: available,
        selected: order[0] === provider.id,
        id: provider.id,
        label: provider.label,
        defaultModel: provider.defaultModel,
        models: provider.models ?? [],
        capabilities: provider.capabilities,
      };
      if (capabilitiesByModel) {
        entry.capabilitiesByModel = capabilitiesByModel;
      }
      if (catalogByModel) {
        entry.catalogByModel = catalogByModel;
      }
      return entry;
    });
}

export async function listUnderstandingProviders(
  kind: "audio" | "video",
  cfg: OpenClawConfig,
  agentId: string,
) {
  const { buildMediaUnderstandingRegistry } =
    await import("../../media-understanding/provider-registry.js");
  return [...buildMediaUnderstandingRegistry(undefined, cfg).values()]
    .filter((provider) => provider.capabilities?.includes(kind))
    .map((provider) => ({
      available: true,
      configured: providerHasGenericConfig({ cfg, providerId: provider.id, agentId }),
      selected: false,
      id: provider.id,
      capabilities: provider.capabilities,
      defaultModels: provider.defaultModels,
    }));
}
