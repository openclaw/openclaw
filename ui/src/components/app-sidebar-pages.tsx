import { lazy } from "solid-js";
import { parseSidebarEntry, type SidebarZoneEntry } from "../app-navigation.ts";
import { nativeListener } from "../lib/solid-native-listener.ts";

export const SidebarPagesMenu = lazy(() => import("./app-sidebar-pages-menu.tsx"), {
  export: "SidebarPagesMenu",
});
export const SidebarPluginSection = lazy(() => import("./app-sidebar-pages-menu.tsx"), {
  export: "SidebarPluginSection",
});

export function sidebarNavigationClick(
  selector: string,
  navigate: (entry: SidebarZoneEntry | null) => void,
) {
  return nativeListener(
    "click",
    (event: MouseEvent) => {
      const path = event.composedPath();
      if (
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        !path.some((item) => item instanceof Element && item.matches(selector))
      ) {
        return;
      }
      const row = path.find(
        (item): item is Element =>
          item instanceof Element && item.hasAttribute("data-sidebar-entry"),
      );
      navigate(row ? parseSidebarEntry(row.getAttribute("data-sidebar-entry")) : null);
    },
    true,
  );
}
