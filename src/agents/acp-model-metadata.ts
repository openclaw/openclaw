import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export function normalizeAcpGeminiModelId(provider: string, model: string): string | undefined {
  if (normalizeProviderId(provider) !== "acp-antigravity") {
    return undefined;
  }
  const id = normalizeLowercaseStringOrEmpty(model);
  return /^gemini-4-(?:argon|carbon|hydrogen|neon)$/.test(id) ? id : undefined;
}

const gemini4Window = { contextWindow: 1_048_576, contextWindowSource: "synthetic" } as const;

export function resolveAcpModelMetadata(provider: string, model: string) {
  return normalizeAcpGeminiModelId(provider, model) ? gemini4Window : undefined;
}
