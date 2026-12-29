import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { findModelCatalogEntry } from "../../agents/model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "../../agents/model-catalog-view.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { resolveSupportedThinkingLevelFromProfile } from "../../auto-reply/thinking.js";
import {
  createConfiguredProviderModelResolver,
  resolveMergedModelProviderConfig,
} from "../../config/model-provider-config.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveProviderModelCatalogId } from "../../plugins/provider-model-routes.js";
import { groupPluginRecords as groupRecords } from "../../plugins/record-groups.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import type { GatewayModelThinkingProfile } from "../session-utils-contracts.js";
import { resolveGatewayModelThinkingProfile } from "../session-utils-model.js";
import { resolveSessionPatchThinkingProfile } from "../sessions-patch-thinking.js";

type AcceptedLevels = ReturnType<typeof resolveSessionPatchThinkingProfile>["levels"];

function applyConfiguredChoices(
  accepted: AcceptedLevels,
  configured: ModelDefinitionConfig | undefined,
): AcceptedLevels {
  const labels = configured?.compat?.thinkingLevelLabels;
  const ladder = new Set<string>(configured?.compat?.thinkingLevels);
  const canThink = accepted.some(({ id }) => id !== "off" && id !== "ultra");
  const allowed = accepted.filter(
    ({ id }) =>
      !canThink ||
      id === "ultra" ||
      id === "adaptive" ||
      id === "persistent" ||
      configured?.thinkingLevelMap?.[id] !== null,
  );
  const overlaps = allowed.some(({ id }) => ladder.has(id));
  return allowed
    .filter(({ id }) => !overlaps || id === "ultra" || id === "persistent" || ladder.has(id))
    .map(({ id, label, rank, fallback }) => ({
      id,
      label: labels?.[id] ?? label,
      rank,
      fallback: ladder.has(id) ? undefined : fallback,
    }));
}

export function createSavableThinkingProfileResolver(params: {
  cfg: OpenClawConfig;
  agentId: string;
  snapshot: ModelCatalogSnapshot;
  variantsOf: (entry: ModelCatalogEntry) => ModelCatalogEntry[] | undefined;
  pluginRegistry?: PluginRegistry;
  resolveOpenAIProviderRoutes?: Parameters<
    typeof resolveEffectiveAgentRuntime
  >[0]["resolveOpenAIProviderRoutes"];
}) {
  const { cfg, agentId, pluginRegistry, resolveOpenAIProviderRoutes } = params;
  const entriesByProvider = groupRecords(params.snapshot.entries, ({ provider }) =>
    normalizeProviderId(provider),
  );
  const configuredModels = new Map<
    string,
    (modelId: string) => ModelDefinitionConfig | undefined
  >();
  const configuredModel = (provider: string, model: string) => {
    let find = configuredModels.get(provider);
    if (!find) {
      find = createConfiguredProviderModelResolver(
        resolveMergedModelProviderConfig(cfg, provider),
        provider,
        (modelId) => resolveProviderModelCatalogId({ provider, modelId }) ?? modelId,
      );
      configuredModels.set(provider, find);
    }
    return find(model);
  };
  return ({
    provider,
    model,
  }: {
    provider: string;
    model: string;
  }): GatewayModelThinkingProfile => {
    const resolveRuntime = () =>
      resolveEffectiveAgentRuntime({
        cfg,
        provider,
        modelId: model,
        agentId,
        resolveOpenAIProviderRoutes,
      });
    const agentRuntime = pluginRegistry
      ? withPluginRuntimeRegistryScope(pluginRegistry, resolveRuntime)
      : resolveRuntime();
    const entries = entriesByProvider.get(normalizeProviderId(provider)) ?? [];
    const logical = findModelCatalogEntry(entries, { provider, modelId: model });
    const routeVariants = (logical && params.variantsOf(logical)) ?? [];
    const configured = configuredModel(provider, model);
    const levels = applyConfiguredChoices(
      resolveSessionPatchThinkingProfile({
        provider,
        model,
        agentRuntime,
        catalog: { entries, routeVariants },
      }).levels,
      configured,
    );
    const selected = logical
      ? selectModelCatalogRuntimeEntry({ entry: logical, routeVariants, runtimeId: agentRuntime })
          .entry
      : undefined;
    const configuredDefault = configured?.compat?.defaultThinkingLevel;
    const defaultRow =
      selected && configuredDefault && !selected.compat?.defaultThinkingLevel
        ? { ...selected, compat: { ...selected.compat, defaultThinkingLevel: configuredDefault } }
        : selected;
    const { thinkingDefault: preferred = "medium" } = resolveGatewayModelThinkingProfile({
      cfg,
      agentId,
      provider,
      model,
      agentRuntime,
      modelCatalog: defaultRow ? [defaultRow] : entries,
      catalogResolver: defaultRow ? () => defaultRow : undefined,
      configuredReasoning: logical?.configuredReasoning ?? logical?.reasoning,
    });
    const thinkingDefault = resolveSupportedThinkingLevelFromProfile({ levels }, preferred);
    return {
      thinkingLevels: levels.map(({ id, label, fallback }) =>
        fallback ? { id, label, fallback } : { id, label },
      ),
      thinkingDefault: levels.some(({ id }) => id === thinkingDefault)
        ? thinkingDefault
        : undefined,
    };
  };
}
