import { hasSessionAutoModelFallbackProvenance } from "../../config/sessions/model-override-provenance.js";
import type { SessionEntry } from "../../config/sessions/types.js";

export function resolveCarriedCronModelSelection(entry: SessionEntry): Partial<SessionEntry> {
  if (entry.modelOverrideSource === "default") {
    return { modelOverrideSource: "default" };
  }
  const recoveredAutoFallbackOverride =
    entry.modelOverrideSource === undefined && hasSessionAutoModelFallbackProvenance(entry);
  if (entry.modelOverrideSource === "auto" || recoveredAutoFallbackOverride) {
    return {};
  }
  const carried: Partial<SessionEntry> = {};
  if (entry.modelOverride !== undefined) {
    carried.modelOverride = entry.modelOverride;
  }
  if (entry.providerOverride !== undefined) {
    carried.providerOverride = entry.providerOverride;
  }
  if (entry.modelOverrideSource !== undefined) {
    carried.modelOverrideSource = entry.modelOverrideSource;
  }
  if (entry.modelOverrideRouteResolution !== undefined) {
    carried.modelOverrideRouteResolution = entry.modelOverrideRouteResolution;
  }
  if (entry.modelOverride !== undefined && entry.agentRuntimeOverride !== undefined) {
    carried.agentRuntimeOverride = entry.agentRuntimeOverride;
  }
  return carried;
}
