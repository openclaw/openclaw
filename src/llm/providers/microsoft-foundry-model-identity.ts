export function resolveFoundryBackingModel(id: string, name?: string): string | undefined {
  // A configured name can be a display label. Manual setup also uses bare gpt-5
  // for the combined GPT and o-series option. Neither identifies a backing model.
  const backing = name?.trim().toLowerCase();
  return backing &&
    backing !== id.trim().toLowerCase() &&
    backing !== "gpt-5" &&
    /^(?:gpt-\d|o[134](?=-|$)|claude-|deepseek-v4(?=-|$))[a-z0-9.-]*$/.test(backing)
    ? backing
    : undefined;
}
