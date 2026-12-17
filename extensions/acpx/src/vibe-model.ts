function mistralVersionKey(model: string): string {
  return model.replace(/(?<=\d)\.(?=\d)/g, "-").replace(/(?<=\d)(-0)+$/, "");
}

export function resolveVibeMistralModelId(
  model: string,
  advertisedIds: readonly string[],
): string | undefined {
  if (advertisedIds.includes(model)) {
    return model;
  }
  if (!/^mistral-[a-z]+-\d+(?:[.-]\d+)*$/.test(model)) {
    return undefined;
  }
  const key = mistralVersionKey(model);
  const matches = advertisedIds.filter((id) => mistralVersionKey(id) === key);
  return matches.length === 1 ? matches[0] : undefined;
}

export function projectVibeMistralModels<T extends { id: string; provider: string }>(
  entries: readonly T[],
  refs: readonly { provider: string; model: string }[] = [],
): T[] {
  const advertised = entries.map(({ id }) => id);
  const projected = new Map<string, T>();
  for (const { provider, model } of refs) {
    if (provider !== "mistral") {
      continue;
    }
    const selected = resolveVibeMistralModelId(model, advertised);
    const entry = entries.find(({ id }) => id === selected);
    if (entry) {
      projected.set(model, { ...entry, provider, id: model });
    }
  }
  return [...projected.values()];
}
