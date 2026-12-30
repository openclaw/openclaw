import type { ModelCatalogEntry } from "./model-catalog.types.js";

export function resolveModelContextWindowProfile(params: {
  catalogEntry?: Pick<
    ModelCatalogEntry,
    "contextWindow" | "contextWindowSource" | "contextWindows" | "contextWindowDefault"
  >;
  selected?: string;
}) {
  const contextWindows = params.catalogEntry?.contextWindows ?? [];
  const contextWindowDefault = params.catalogEntry?.contextWindowDefault;
  const selected = params.selected
    ? contextWindows.find((option) => option.id === params.selected)
    : undefined;
  const fallback = contextWindowDefault
    ? contextWindows.find((option) => option.id === contextWindowDefault)
    : undefined;
  const effective = selected ?? fallback;
  const window = params.catalogEntry?.contextWindow;
  const limit = params.catalogEntry?.contextWindowSource === "synthetic" ? undefined : window;
  const contextWindowCap = effective && Math.min(effective.contextWindow, limit ?? Infinity);
  return {
    contextWindow: effective?.id,
    contextWindows: contextWindows.length > 0 ? contextWindows : undefined,
    contextWindowDefault,
    contextTokens: contextWindowCap ?? window,
    contextWindowCap,
  };
}
