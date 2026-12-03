import type { JSX } from "@solidjs/web";
import { createMemo, Show } from "solid-js";
import { titleForRoute } from "../app-navigation.ts";
import { beginNativeWindowDrag } from "../app/native-window-drag.ts";
import { automationsFiltered } from "../lib/cron/automations-filter.ts";
import { elementRef } from "../lib/reactive/element-ref.ts";
import { t } from "../lib/reactive/i18n.ts";
import { navigationSectionForPage } from "../plugins/navigation-sections.ts";
import type { AppSidebarRenderHost } from "./app-sidebar-render.tsx";
import { SidebarCollapseToggle } from "./sidebar-collapse-toggle.tsx";
import type { SidebarFilterMenu, SidebarMenus } from "./sidebar-menus.tsx";
import { Icon } from "./solid/icon.tsx";

/** Every panel header renders above the list scroller with one geometry, so it stays pinned
    and clears the scrollbar gutter on Sessions, Pages, and Users alike. */
export function SidebarPanelHeader(props: { host: AppSidebarRenderHost; toolbar: JSX.Element }) {
  const panel = createMemo<{
    title?: string;
    filter?: "peopleFilter" | "automationsFilter";
  } | null>(() => {
    const host = props.host;
    switch (host.navigationView) {
      case "automations":
        return { title: titleForRoute("cron", t), filter: "automationsFilter" };
      case "online":
        return { title: t("presence.peopleTitle"), filter: "peopleFilter" };
      case "customize":
        return { title: titleForRoute("plugins", t) };
      case "plugin":
        return {
          title: navigationSectionForPage(host.pluginNavigation(), host.activePluginTabId)?.value
            .label,
        };
      case "dashboards":
        break;
      case "sessions": {
        const page = host.contextualSidebar;
        return page ? { title: titleForRoute(page.key, t) } : null;
      }
    }
    return null;
  });
  return (
    <div
      class={["sidebar-panel-header", { "sidebar-session-toolbar": !panel() }]}
      onMouseDown={beginNativeWindowDrag}
    >
      <Show when={panel()} fallback={props.toolbar}>
        {(current) => (
          <>
            <span class="sidebar-panel-header__title">{current().title}</span>
            <Show when={current().filter}>
              {(menu) => {
                const people = () => menu() === "peopleFilter";
                return (
                  <SidebarPanelFilter
                    menus={props.host.sidebarMenus}
                    menu={menu()}
                    class={people() ? "sidebar-online__filter-toggle" : undefined}
                    filtered={
                      people()
                        ? props.host.people.statusFilter === "running" ||
                          props.host.people.presenceFilter === "all"
                        : automationsFiltered()
                    }
                    title={t(people() ? "presence.filters.label" : "chat.sidebar.menuFilters")}
                  />
                );
              }}
            </Show>
          </>
        )}
      </Show>
      <SidebarCollapseToggle onToggle={() => props.host.onToggleSidebar?.()} />
    </div>
  );
}

export function SidebarPanelFilter<Menu extends SidebarFilterMenu>(props: {
  menus: Pick<SidebarMenus, "togglePositionedMenu" | `${Menu}MenuPosition`>;
  menu: Menu;
  filtered: boolean;
  title: string;
  label?: string;
  description?: string;
  bind?: (button: HTMLButtonElement) => () => void;
  class?: string;
}) {
  return (
    <button
      ref={[elementRef(props.bind)]}
      type="button"
      class={[
        "sidebar-session-toolbar__button sidebar-session-sort",
        props.class,
        { "sidebar-session-sort--filtered": props.filtered },
      ]}
      title={props.title}
      aria-label={props.label ?? props.title}
      aria-description={props.description}
      aria-haspopup="dialog"
      aria-expanded={props.menus[`${props.menu}MenuPosition`] !== null ? "true" : "false"}
      onClick={(event: MouseEvent) => {
        if (event.currentTarget instanceof HTMLElement) {
          props.menus.togglePositionedMenu(props.menu, event.currentTarget);
        }
      }}
    >
      <Icon name="listFilter" />
    </button>
  );
}
