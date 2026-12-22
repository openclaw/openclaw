import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { resolveAgentDir, resolveNativeModelPrimary } from "./agent-scope.js";
import { hasConfiguredProviderModelRef } from "./configured-provider-model.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveModelRefWithConfiguredAliases } from "./model-selection-shared.js";
import { resolveDefaultModelForAgent } from "./model-selection.js";
import type { AgentSimpleCompletionSelection } from "./simple-completion.types.js";
import { resolveUtilityModelRefForAgent } from "./utility-model.js";

export type SimpleCompletionSelectionParams = {
  cfg: OpenClawConfig;
  agentId: string;
  agentDir?: string;
  modelRef?: string;
  useUtilityModel?: boolean | "required";
  manifestPlugins?:
    | PluginMetadataSnapshot["plugins"]
    | Pick<PluginMetadataSnapshot, "plugins" | "owners">;
};

export function resolveSimpleCompletionSelectionRequest(
  params: Omit<SimpleCompletionSelectionParams, "agentDir">,
  phase: "tentative" | "selected" = "selected",
): {
  selection: Omit<AgentSimpleCompletionSelection, "agentDir">;
  shorthandModelId?: string;
} | null {
  let split = params.modelRef?.trim() ? splitTrailingAuthProfile(params.modelRef) : null;
  const configuredHint =
    phase === "tentative" && split && hasConfiguredProviderModelRef(params.cfg, split.model, true);
  const context = {
    cfg: params.cfg,
    agentId: params.agentId,
    manifestPlugins: params.manifestPlugins,
  };
  const fallbackRef = configuredHint ? undefined : resolveDefaultModelForAgent(context);
  if (!split) {
    const modelRef =
      (params.useUtilityModel
        ? resolveUtilityModelRefForAgent({
            cfg: params.cfg,
            agentId: params.agentId,
            requireUtility: params.useUtilityModel === "required",
            primaryProvider: fallbackRef?.provider,
            primaryModelId: fallbackRef?.model,
            ...(params.manifestPlugins
              ? {
                  metadataSnapshot:
                    "plugins" in params.manifestPlugins
                      ? params.manifestPlugins
                      : { plugins: params.manifestPlugins },
                }
              : {}),
          })
        : undefined) ||
      (params.useUtilityModel === "required"
        ? undefined
        : resolveNativeModelPrimary(params.cfg, params.agentId));
    split = modelRef ? splitTrailingAuthProfile(modelRef) : null;
  }
  const resolved = split
    ? resolveModelRefWithConfiguredAliases({
        ...context,
        raw: split.model,
        defaultProvider: fallbackRef?.provider ?? DEFAULT_PROVIDER,
        allowManifestNormalization: configuredHint ? false : undefined,
        allowPluginNormalization: configuredHint ? false : undefined,
      })
    : null;
  if (params.useUtilityModel === "required" && !resolved) {
    return null;
  }
  const provider = resolved?.ref.provider ?? fallbackRef?.provider;
  const modelId = resolved?.ref.model ?? fallbackRef?.model;
  if (!provider || !modelId) {
    return null;
  }
  return {
    selection: {
      provider,
      modelId,
      profileId: split?.profile || undefined,
    },
    ...(split && !split.model.includes("/") ? { shorthandModelId: split.model } : {}),
  };
}

export function resolveSimpleCompletionSelectionForAgent(
  params: SimpleCompletionSelectionParams,
): AgentSimpleCompletionSelection | null {
  const request = resolveSimpleCompletionSelectionRequest(params);
  return request
    ? {
        ...request.selection,
        agentDir: params.agentDir?.trim() || resolveAgentDir(params.cfg, params.agentId),
      }
    : null;
}
