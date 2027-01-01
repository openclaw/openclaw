import { lazyModule } from "solid-js";

export const loadSidebarSessionCatalog = lazyModule(
  () => import("./app-sidebar-session-catalog-render.tsx"),
);
