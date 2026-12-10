import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import bundledWindows from "./bundled-context-windows.generated.json" with { type: "json" };

const windows = new Map<string, number>(Object.entries(bundledWindows));

export function resolveBundledContextWindowEstimate(provider: string, model: string) {
  const id = normalizeLowercaseStringOrEmpty(model);
  const contextWindow = windows.get(`${normalizeProviderId(provider)}/${id}`);
  return contextWindow === undefined
    ? undefined
    : { id, contextWindow, contextWindowSource: "synthetic" as const };
}
