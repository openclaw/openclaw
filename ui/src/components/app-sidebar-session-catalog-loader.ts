import { lazyModule } from "solid-js";

// Both the catalog view and its cursor responses use this deferred module.
export const loadSidebarSessionCatalog = lazyModule(
  () => import("./app-sidebar-session-catalog-render.tsx"),
);
