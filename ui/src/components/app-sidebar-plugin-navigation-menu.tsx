import type { JSX } from "@solidjs/web";
import { createMemo } from "solid-js";
import { formatUiError } from "../lib/format-error.ts";
import { showToast } from "../lib/toast.ts";
import { renderSidebarMenuAction, SidebarDropdown } from "./app-sidebar-dropdown.tsx";
import { isIconName } from "./icon-data.ts";
import type { SidebarMenusOwner } from "./sidebar-menus-types.ts";
import type { SidebarMenus } from "./sidebar-menus.tsx";
import type { MenuItem } from "./solid/menu.tsx";

export function renderSidebarPluginNavigationMenuForMenus(
  menus: SidebarMenus,
  host: SidebarMenusOwner,
  position: NonNullable<SidebarMenus["pluginNavigationMenuPosition"]>,
): JSX.Element {
  if (position.entry.signal.aborted) {
    return undefined;
  }
  const { entry } = position;
  const trigger = menus.triggers.get("pluginNavigation");
  const actions = entry.value.actions ?? [];
  const items = createMemo<MenuItem[]>(() =>
    (entry.value.actions ?? []).map((action) => {
      const item = renderSidebarMenuAction(
        action.id,
        action.label,
        isIconName(action.icon) ? action.icon : undefined,
        { className: action.destructive ? "session-menu__item--destructive" : undefined },
      );
      if (action.destructive) {
        item.variant = "danger";
      }
      return item;
    }),
  );
  const select = async (id: string) => {
    if (menus.pluginNavigationMenuPosition !== position) {
      return;
    }
    const action = actions.find((candidate) => candidate.id === id);
    menus.closePositionedMenu("pluginNavigation", { restoreFocus: true });
    if (!action || entry.signal.aborted || !trigger?.isConnected) {
      return;
    }
    try {
      await action.run();
    } catch (error) {
      if (!entry.signal.aborted) {
        host.sessionDataContext?.plugins.reportError(entry.pluginId, error);
        showToast({
          severity: "error",
          message: formatUiError(error),
        });
      }
    }
  };
  return (
    <SidebarDropdown
      {...menus.positionedMenuHandlers("pluginNavigation")}
      position={position}
      class="sidebar-customize-menu sidebar-plugin-navigation-menu"
      label={entry.value.label}
      onSelect={(id) => void select(id)}
      items={items()}
    />
  );
}
