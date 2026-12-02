import type { ToolSearchCatalogToolExecutor } from "./tool-search-types.js";

/** Only the subscribed lifecycle records accepted reads. Neither identity crosses guest JSON. */
export const completedCatalogReadResults = new WeakMap<
  Parameters<ToolSearchCatalogToolExecutor>[0],
  object
>();
