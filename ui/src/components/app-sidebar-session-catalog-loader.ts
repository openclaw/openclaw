import { lazyModule } from "solid-js";
import { retryControlUiImport } from "../app/stale-chunk-reload.ts";

export const loadCatalogData = lazyModule(() =>
  retryControlUiImport(() => import("./session-data-catalog-paging.ts")),
);

const loadRenderer = lazyModule(() => import("./app-sidebar-session-catalog-render.tsx"));

export async function loadSidebarSessionCatalog() {
  const [renderer] = await Promise.all([loadRenderer(), loadCatalogData()]);
  return renderer;
}
