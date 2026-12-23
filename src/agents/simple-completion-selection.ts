import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { resolveAgentDir, resolveNativeModelPrimary } from "./agent-scope.js";
import { hasConfiguredProviderModelRef } from "./configured-provider-model.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveModelRefWithConfiguredAliases } from "./model-selection-shared.js";
import { resolveDefaultModelForAgent } from "./model-selection.js";
import type { AgentSimpleCompletionSelection } from "./simple-completion.types.js";
import type { UtilityModelSelectionParams } from "./utility-model-selection.js";
import type { resolveAutomaticUtilityRuntimeOverride } from "./utility-model.js";
import { resolveUtilityModelSelectionForAgent } from "./utility-model.js";

export type SimpleCompletionSelectionParams = {
  cfg: OpenClawConfig;
  agentId: string;
  agentDir?: string;
  modelRef?: string;
  sessionPrimary?: Parameters<typeof resolveAutomaticUtilityRuntimeOverride>[0]["sessionPrimary"];
  modelPolicy?: UtilityModelSelectionParams["modelPolicy"];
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
    let modelRef: string | undefined;
    if (params.useUtilityModel) {
      const utility = resolveUtilityModelSelectionForAgent({
        cfg: params.cfg,
        agentId: params.agentId,
        primaryProvider: fallbackRef?.provider,
        primaryModelId: fallbackRef?.model,
        ...params.sessionPrimary,
        modelPolicy: params.modelPolicy,
        metadataSnapshot:
          params.manifestPlugins &&
          ("plugins" in params.manifestPlugins
            ? params.manifestPlugins
            : { plugins: params.manifestPlugins }),
      });
      if ("modelRef" in utility) {
        modelRef = utility.modelRef;
      } else if (utility.disabled === "role-policy") {
        return null;
      }
    }
    if (!modelRef && params.useUtilityModel !== "required") {
      modelRef =
        params.sessionPrimary?.primaryModelRef ??
        resolveNativeModelPrimary(params.cfg, params.agentId);
    }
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
      profileId:
        split?.profile ||
        (params.sessionPrimary?.primaryProvider === provider
          ? splitTrailingAuthProfile(params.sessionPrimary.primaryModelRef).profile
          : undefined),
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
