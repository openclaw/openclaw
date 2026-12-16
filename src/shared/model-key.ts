function hasRedundantProviderPrefix(provider: string, model: string): boolean {
  const id = provider.toLowerCase();
  // A native Ollama tag can itself start with the registry namespace "ollama/".
  return id !== "ollama" && model.toLowerCase().startsWith(`${id}/`);
}

export function stripRedundantProviderPrefix(provider: string, model: string): string {
  return hasRedundantProviderPrefix(provider, model) ? model.slice(model.indexOf("/") + 1) : model;
}

export function sameModelRoute(
  left: { provider?: string; model?: string },
  right: { provider?: string; model?: string } | undefined,
): boolean {
  return Boolean(
    left.provider &&
    left.model &&
    right?.model &&
    left.provider === right.provider &&
    modelKey(left.provider, left.model) === modelKey(left.provider, right.model),
  );
}

/** Join provider and model into the canonical provider/model key. */
export function modelKey(provider: string, model: string): string {
  const providerId = provider.trim();
  const modelId = model.trim();
  return providerId && modelId && !hasRedundantProviderPrefix(providerId, modelId)
    ? `${providerId}/${modelId}`
    : modelId || providerId;
}
