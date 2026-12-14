import type { ToolSearchCatalogToolExecutor } from "./tool-search-types.js";

export const completedCatalogReadResults = new WeakMap<
  Parameters<ToolSearchCatalogToolExecutor>[0],
  object
>();
