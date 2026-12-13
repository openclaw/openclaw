import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  hasUtilityModelSeparationMigrationMarker,
  resolveLegacyImplicitPrimaryModelRef,
} from "../config/utility-model-separation-migration.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { isDefaultAgentRuntimeId } from "./agent-runtime-id.js";
import { resolveNativeModelPrimary } from "./agent-scope.js";
import { resolveAgentHarnessPolicy } from "./harness/policy.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveDefaultModelForAgent } from "./model-selection.js";
import { getPublishedPreparedModelCatalogOwnerSnapshot } from "./prepared-model-catalog.js";
import {
  resolveAutomaticUtilityModel,
  selectUtilityModel,
  type AutomaticUtilityModelParams,
  type UtilityModelSelection,
  type UtilityModelSelectionParams,
} from "./utility-model-selection.js";
import { readUtilityModelSetting } from "./utility-model-setting.js";

export function resolveConfiguredPrimaryModelForAgent(params: {
  cfg: OpenClawConfig;
  agentId: string;
}): string | undefined {
  const primary = resolveNativeModelPrimary(params.cfg, params.agentId)?.trim();
  if (primary) {
    return primary;
  }
  return !hasUtilityModelSeparationMigrationMarker(params.cfg) &&
    readUtilityModelSetting(params.cfg, params.agentId).kind === "explicit" &&
    resolveDefaultModelForAgent(params)
    ? resolveLegacyImplicitPrimaryModelRef(params.cfg)
    : undefined;
}

export function resolveConfiguredSetupModelForAgent(params: {
  cfg: OpenClawConfig;
  agentId: string;
  modelTarget?: "primary" | "utility";
}): { modelRef: string; modelTarget?: "utility"; implicitPrimary?: true } | undefined {
  const primary = resolveConfiguredPrimaryModelForAgent(params);
  if (primary && params.modelTarget !== "utility") {
    return {
      modelRef: primary,
      ...(!resolveNativeModelPrimary(params.cfg, params.agentId)?.trim()
        ? { implicitPrimary: true as const }
        : {}),
    };
  }
  if (params.modelTarget === "primary") {
    return undefined;
  }
  const utility = readUtilityModelSetting(params.cfg, params.agentId);
  return utility.kind === "explicit"
    ? { modelRef: utility.modelRef, modelTarget: "utility" }
    : undefined;
}

function readPublishedModelCatalog(params: { config: OpenClawConfig; agentId: string }) {
  try {
    const owner = getPublishedPreparedModelCatalogOwnerSnapshot(params);
    return owner?.readFullModelCatalog?.() ?? owner?.modelCatalog;
  } catch {
    return undefined;
  }
}

const publishedCatalogFor = (cfg: OpenClawConfig, agentId: string | undefined) =>
  agentId ? () => readPublishedModelCatalog({ config: cfg, agentId }) : undefined;

export function resolveAutomaticUtilityModelRef(
  params: Omit<AutomaticUtilityModelParams, "readCatalog" | "modelPolicy">,
): string | undefined {
  const automatic = resolveAutomaticUtilityModel({
    ...params,
    readCatalog: publishedCatalogFor(params.cfg, params.agentId),
  });
  return "modelRef" in automatic ? automatic.modelRef : undefined;
}

export function resolveUtilityModelSelectionForAgent(
  params: Omit<UtilityModelSelectionParams, "readCatalog">,
): UtilityModelSelection {
  return selectUtilityModel({
    ...params,
    readCatalog: publishedCatalogFor(params.cfg, params.agentId),
  });
}

export function resolveUtilityModelRefForAgent(
  params: Omit<UtilityModelSelectionParams, "readCatalog" | "modelPolicy">,
): string | undefined {
  const selection = resolveUtilityModelSelectionForAgent(params);
  return "modelRef" in selection ? selection.modelRef : undefined;
}

export function resolveAutomaticUtilityRuntimeOverride(params: {
  cfg: OpenClawConfig;
  agentId: string;
  utilityProvider: string;
  utilityModelId: string;
  sessionPrimary?: Required<
    Pick<AutomaticUtilityModelParams, "primaryProvider" | "primaryModelId" | "primaryModelRef">
  >;
  metadataSnapshot?: Pick<PluginMetadataSnapshot, "plugins">;
}): string | undefined {
  if (readUtilityModelSetting(params.cfg, params.agentId).kind !== "auto") {
    return undefined;
  }
  const primary = params.sessionPrimary
    ? {
        provider: params.sessionPrimary.primaryProvider,
        model: params.sessionPrimary.primaryModelId,
      }
    : resolveDefaultModelForAgent({
        cfg: params.cfg,
        agentId: params.agentId,
        manifestPlugins: params.metadataSnapshot?.plugins,
      });
  const utilityProvider = params.utilityProvider.trim().toLowerCase();
  if (!primary || primary.provider.toLowerCase() !== utilityProvider) {
    return undefined;
  }
  const automatic = resolveAutomaticUtilityModel({
    cfg: params.cfg,
    agentId: params.agentId,
    primaryProvider: primary.provider,
    primaryModelId: primary.model,
    primaryModelRef:
      params.sessionPrimary?.primaryModelRef ??
      resolveNativeModelPrimary(params.cfg, params.agentId),
    metadataSnapshot: params.metadataSnapshot,
    readCatalog: publishedCatalogFor(params.cfg, params.agentId),
  });
  const utilityRef = utilityProvider + "/" + params.utilityModelId.trim().toLowerCase();
  if (
    !("modelRef" in automatic) ||
    automatic.source !== "declared" ||
    splitTrailingAuthProfile(automatic.modelRef).model.toLowerCase() !== utilityRef
  ) {
    return undefined;
  }
  const derived = resolveAgentHarnessPolicy({
    provider: params.utilityProvider,
    modelId: params.utilityModelId,
    config: params.cfg,
    agentId: params.agentId,
  });
  if (!isDefaultAgentRuntimeId(derived.runtime)) {
    return undefined;
  }
  const primaryPolicy = resolveAgentHarnessPolicy({
    provider: primary.provider,
    modelId: primary.model,
    config: params.cfg,
    agentId: params.agentId,
  });
  if (primaryPolicy.runtimeSource !== "model") {
    return undefined;
  }
  return isDefaultAgentRuntimeId(primaryPolicy.runtime) ? undefined : primaryPolicy.runtime;
}
