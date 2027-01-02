import { readSessionCatalogWindow } from "./app-sidebar-session-catalog-apply.ts";

export function replaySessionCatalogHost(...args: Parameters<typeof readSessionCatalogWindow>) {
  return readSessionCatalogWindow(...args);
}
