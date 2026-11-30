import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

function hasRedundantProviderPrefix(provider: string, model: string): boolean {
  const id = normalizeLowercaseStringOrEmpty(provider);
  // A native Ollama tag can itself start with the registry namespace "ollama/".
  return id !== "ollama" && normalizeLowercaseStringOrEmpty(model).startsWith(`${id}/`);
}

export function stripRedundantProviderPrefix(provider: string, model: string): string {
  return hasRedundantProviderPrefix(provider, model) ? model.slice(model.indexOf("/") + 1) : model;
}

/** Join provider and model into the canonical provider/model key. */
export function modelKey(provider: string, model: string): string {
  const providerId = provider.trim();
  const modelId = model.trim();
  if (!providerId) {
    return modelId;
  }
  if (!modelId) {
    return providerId;
  }
  return hasRedundantProviderPrefix(providerId, modelId) ? modelId : `${providerId}/${modelId}`;
}
