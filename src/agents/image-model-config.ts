import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { AgentToolModelConfig } from "../config/types.agents-shared.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

type ImageModelConfig = Exclude<AgentToolModelConfig, string>;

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

function resolveProviderlessConfiguredImageModelRef(params: {
  cfg?: OpenClawConfig;
  ref: string;
}): string {
  const ref = params.ref.trim();
  const matches = findConfiguredImageModelRefs(params);
  if (matches.length <= 1) {
    return matches.at(0) ?? ref;
  }
  throw new Error(
    `Ambiguous image model "${ref}". Configure a provider-prefixed ref such as ${matches
      .map((match) => `"${match}"`)
      .join(" or ")}.`,
  );
}

export function resolveConfiguredImageModelRefs(params: {
  cfg?: OpenClawConfig;
  imageModelConfig: ImageModelConfig;
}): ImageModelConfig {
  const primary = params.imageModelConfig.primary?.trim();
  const fallbacks = params.imageModelConfig.fallbacks
    ?.map((ref) => resolveProviderlessConfiguredImageModelRef({ cfg: params.cfg, ref }))
    .filter((ref) => ref.length > 0);

  return {
    ...(params.imageModelConfig.primary !== undefined
      ? {
          primary: primary
            ? resolveProviderlessConfiguredImageModelRef({ cfg: params.cfg, ref: primary })
            : primary,
        }
      : {}),
    ...(fallbacks && fallbacks.length > 0 ? { fallbacks } : {}),
    ...(params.imageModelConfig.timeoutMs !== undefined
      ? { timeoutMs: params.imageModelConfig.timeoutMs }
      : {}),
  };
}
