import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export function findConfiguredImageModelRefs(params: {
  cfg?: OpenClawConfig;
  ref: string;
}): string[] {
  const ref = params.ref.trim();
  if (!ref || ref.includes("/")) {
    return [];
  }

  const providers = params.cfg?.models?.providers;
  const matchedRefs = new Set<string>();
  for (const [providerKey, providerConfig] of Object.entries(providers ?? {})) {
    const provider = normalizeProviderId(providerKey);
    if (!provider || !Array.isArray(providerConfig?.models)) {
      continue;
    }
    for (const entry of providerConfig.models) {
      const modelId = entry?.id?.trim();
      if (!modelId || !Array.isArray(entry?.input) || !entry.input.includes("image")) {
        continue;
      }
      const candidates = [modelId];
      const slash = modelId.indexOf("/");
      if (slash > 0 && normalizeProviderId(modelId.slice(0, slash)) === provider) {
        candidates.push(modelId.slice(slash + 1));
      }
      const normalizedRef = normalizeLowercaseStringOrEmpty(ref);
      if (
        !candidates.some(
          (candidate) => normalizeLowercaseStringOrEmpty(candidate) === normalizedRef,
        )
      ) {
        continue;
      }
      matchedRefs.add(
        slash > 0 && normalizeProviderId(modelId.slice(0, slash)) === provider
          ? modelId
          : `${provider}/${modelId}`,
      );
    }
  }
  return [...matchedRefs];
}
