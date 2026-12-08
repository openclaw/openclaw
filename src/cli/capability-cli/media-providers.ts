import {
  findNormalizedProviderKey,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import {
  type CapabilityModelProviderCandidate,
  findCapabilityProviderById,
} from "../../../packages/media-generation-core/src/capability-model-ref.js";
import { parseGenerationModelRef } from "../../../packages/media-generation-core/src/model-ref.js";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveEffectiveMediaEntryCapabilities } from "../../media-understanding/entry-capabilities.js";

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

/**
 * Renders the runner's own attempt list: providers in the order it tries them, `available` when
 * its readiness check passes, `selected` for the provider of the first usable attempt (none when
 * that attempt is a local command).
 */
export async function listUnderstandingProviders(
  kind: "audio" | "video",
  cfg: OpenClawConfig,
  agentId: string,
) {
  const [
    { buildMediaUnderstandingRegistry, getMediaUnderstandingProvider },
    { listMediaUnderstandingAttempts },
  ] = await Promise.all([
    import("../../media-understanding/provider-registry.js"),
    import("../../media-understanding/runner.js"),
  ]);
  const providerRegistry = buildMediaUnderstandingRegistry(undefined, cfg);
  let readinessConfig = cfg;
  const bearerPaths = new Set<string>();
  if (kind === "audio" && cfg.tools?.media?.audio?.enabled !== false) {
    const providers = cfg.models?.providers;
    const providerKey = findNormalizedProviderKey(providers, "deepgram");
    for (const [index, entry] of (cfg.tools?.media?.models ?? []).entries()) {
      if (
        normalizeProviderId(entry.provider ?? "") !== "deepgram" ||
        !resolveEffectiveMediaEntryCapabilities({ entry, providerRegistry })?.includes(kind)
      ) {
        continue;
      }
      if (entry.request?.auth?.mode === "authorization-bearer") {
        bearerPaths.add(`tools.media.models[${index}].request.auth.token`);
      }
      if (providerKey && providers?.[providerKey]?.request?.auth?.mode === "authorization-bearer") {
        bearerPaths.add(`models.providers.${providerKey}.request.auth.token`);
      }
    }
  }
  if (bearerPaths.size > 0) {
    const { resolveCommandConfigWithSecrets } = await import("../command-config-resolution.js");
    const { resolvedConfig } = await resolveCommandConfigWithSecrets({
      config: cfg,
      commandName: "infer audio providers",
      agentId,
      targetIds: new Set([
        "tools.media.models[].request.auth.token",
        "models.providers.*.request.auth.token",
      ]),
      allowedPaths: bearerPaths,
      mode: "read_only_status",
      allowLocalExecSecretRefs: false,
      scrubUnresolvedSecretRefs: false,
    });
    readinessConfig = resolvedConfig;
  }
  const usable = (
    await listMediaUnderstandingAttempts({
      cfg: readinessConfig,
      agentId,
      agentDir: resolveAgentDir(readinessConfig, agentId),
      capability: kind,
      providerRegistry,
    })
  )
    .filter((attempt) => attempt.available)
    .map(({ entry }) =>
      entry.provider
        ? getMediaUnderstandingProvider(entry.provider, providerRegistry)?.id
        : undefined,
    );
  const order = [...new Set(usable.filter((id) => id !== undefined))];
  const rank = (id: string) => {
    const index = order.indexOf(id);
    return index === -1 ? order.length : index;
  };
  return [...providerRegistry.values()]
    .filter((provider) => provider.capabilities?.includes(kind))
    .toSorted((a, b) => rank(a.id) - rank(b.id))
    .map((provider) => ({
      available: order.includes(provider.id),
      configured: order.includes(provider.id),
      selected: usable[0] === provider.id,
      id: provider.id,
      capabilities: provider.capabilities,
      defaultModels: provider.defaultModels,
    }));
}
