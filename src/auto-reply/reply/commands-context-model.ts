import { findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "../../agents/model-catalog-view.js";
import { resolveModelContextWindowProfile } from "../../agents/model-context-window.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import type { HandleCommandsParams } from "./commands-types.js";

export async function resolveCommandContextModel(
  params: HandleCommandsParams,
  agentId: string,
  targetSessionEntry: HandleCommandsParams["sessionEntry"],
  model: string,
) {
  const runtime = resolveEffectiveAgentRuntime({
    cfg: params.cfg,
    agentId,
    sessionKey: params.sessionKey,
    sessionEntry: targetSessionEntry,
    provider: params.provider,
    modelId: model,
  });
  const { getPreparedModelCatalogSnapshot } =
    await import("../../agents/prepared-model-catalog.js");
  const catalog = getPreparedModelCatalogSnapshot({
    config: params.cfg,
    agentId,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
  });
  const entry = findModelInCatalog(catalog?.entries ?? [], params.provider, model);
  const modelEntry = entry
    ? selectModelCatalogRuntimeEntry({
        entry,
        routeVariants: catalog?.routeVariants ?? [],
        runtimeId: runtime,
        allowApiFallback: false,
      }).entry
    : catalog
      ? undefined
      : findModelInCatalog(
          (params.thinkingCatalog ?? []).filter((candidate) =>
            candidate.nativeRuntime
              ? candidate.nativeRuntime === runtime
              : ["openclaw", "auto", candidate.provider].includes(runtime),
          ),
          params.provider,
          model,
        );
  const profile = resolveModelContextWindowProfile({
    catalogEntry: modelEntry,
    selected: targetSessionEntry?.contextWindow,
  });
  return { runtime, profile, modelContextTokens: modelEntry?.contextTokens };
}
