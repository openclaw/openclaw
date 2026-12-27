import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { resolveDefaultModelForAgent } from "../../agents/model-selection-config.js";
import { selectUtilityModel } from "../../agents/utility-model-selection.js";
import { readUtilityModelSetting } from "../../agents/utility-model-setting.js";
import { resolveUtilityModelSelectionForAgent } from "../../agents/utility-model.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadManifestMetadataSnapshot } from "../../plugins/manifest-contract-eligibility.js";

export function resolveStatusUtilityModel(params: {
  cfg: OpenClawConfig;
  agentId: string;
  gatewayCatalog?: ModelsListResult;
}) {
  const setting = readUtilityModelSetting(params.cfg, params.agentId);
  const selection =
    params.gatewayCatalog?.utilityModel ??
    resolveUtilityModelSelectionForAgent({
      cfg: params.cfg,
      agentId: params.agentId,
      ...(params.gatewayCatalog ? { catalog: { entries: params.gatewayCatalog.models } } : {}),
    });
  const fallbacks = setting.kind === "disabled" ? [] : setting.fallbacks;
  const ref = "modelRef" in selection ? (selection.modelRef ?? undefined) : undefined;
  const source =
    "source" in selection ? selection.source : setting.kind === "disabled" ? "disabled" : "none";
  return {
    ref,
    fallbacks,
    source,
    notOffered: isUtilityModelNotOffered({ ...params, utilityModel: { modelRef: ref, source } }),
  } as const;
}

export function formatStatusUtilityModel(
  displayRef: string | null,
  utility: ReturnType<typeof resolveStatusUtilityModel>,
): string {
  if (!displayRef) {
    return utility.source === "disabled" ? "off" : "-";
  }
  if (utility.notOffered) {
    return `${displayRef} (${UTILITY_MODEL_NOT_OFFERED_NOTE})`;
  }
  return utility.source === "provider-default" ? `${displayRef} (provider default)` : displayRef;
}

export const UTILITY_MODEL_NOT_OFFERED_NOTE = "utility model not offered; using main model";

export function isUtilityModelNotOffered(params: {
  cfg: OpenClawConfig;
  agentId: string;
  utilityModel: { modelRef?: string | null; source: string } | undefined;
}): boolean {
  const published = params.utilityModel?.modelRef;
  const primary = resolveDefaultModelForAgent({ cfg: params.cfg, agentId: params.agentId });
  if (
    !published ||
    !primary ||
    params.utilityModel?.source !== "provider-default" ||
    readUtilityModelSetting(params.cfg, params.agentId).kind !== "auto"
  ) {
    return false;
  }
  const model = (ref: string) => splitTrailingAuthProfile(ref).model.toLowerCase();
  const declared = selectUtilityModel({
    cfg: params.cfg,
    agentId: params.agentId,
    catalog: { entries: [], authoritative: false },
    metadataSnapshot: loadManifestMetadataSnapshot({ config: params.cfg }),
  });
  return (
    model(published) === `${primary.provider}/${primary.model}`.toLowerCase() &&
    !("modelRef" in declared && model(declared.modelRef) === model(published))
  );
}
