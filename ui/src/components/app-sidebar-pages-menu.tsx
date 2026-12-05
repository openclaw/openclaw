import type { JSX } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import {
  serializeSidebarEntry,
  SIDEBAR_NAV_ROUTES,
  titleForRoute,
  type SidebarZoneEntry,
} from "../app-navigation.ts";
import { t } from "../lib/reactive/i18n.ts";
import type { NavigationDestination } from "../plugins/navigation-sections.ts";
import { renderAppSidebarPageEntry, sidebarNavigationClick } from "./app-sidebar-pages.tsx";
import { PortalPagesGroup } from "./app-sidebar-portal-entry.tsx";
import type { AppSidebarRenderHost } from "./app-sidebar-render.tsx";

/**
 * The rail's "more" menu: every native page, a separator, then every plugin page, then every
 * open portal, each with its pin toggle. Sessions, people and agents have their own sections.
 */
export function SidebarPagesMenu(props: {
  host: AppSidebarRenderHost;
  destinations: readonly NavigationDestination[];
  openChild?: NavigationDestination;
  current: (key: string, section: boolean) => boolean;
  onNavigate: (entry: SidebarZoneEntry | null) => void;
}): JSX.Element {
  const zone = createMemo(() => props.host.reconciledSidebarZone());
  const routes = createMemo(() =>
    // Sessions opens from the agent avatar and its groups, so the menu leaves it out.
    SIDEBAR_NAV_ROUTES.filter(
      (route) => route !== "sessions" && props.host.sidebarMenus.isRouteEnabled(route),
    )
      .toSorted((left, right) => titleForRoute(left, t).localeCompare(titleForRoute(right, t)))
      .map((route) => serializeSidebarEntry({ type: "route", route })),
  );
  const plugins = createMemo(() => {
    const items = props.destinations;
    const keys = new Set([...zone().pluginTabs.keys(), ...items.map((item) => item.key)]);
    const hidden = new Set(
      items
        .filter(
          (item) => item.parentKey && keys.has(item.parentKey) && item.key !== props.openChild?.key,
        )
        .map((item) => item.key),
    );
    return [...keys]
      .filter((key) => !hidden.has(key))
      .map((key) => serializeSidebarEntry({ type: "plugin", key }));
  });
  // The list owns each keyed row; its link reads the current section reactively.
  const renderEntry = (key: string) =>
    renderAppSidebarPageEntry(
      props.host,
      key,
      () => zone().pluginTabs,
      () => key !== `plugin:${props.openChild?.parentKey}`,
      props.current,
    );
  return (
    <nav
      class="sidebar-pages sidebar-pages-menu"
      aria-label={t("nav.pages")}
      // Plugin links render in their own root, which delegated handlers do not see.
      ref={sidebarNavigationClick("a[href]", props.onNavigate)}
    >
      <For each={routes()}>{renderEntry}</For>
      <Show when={plugins().length > 0}>
        <span class="sidebar-pages-menu__separator" aria-hidden="true" />
        <For each={plugins()}>{renderEntry}</For>
      </Show>
      <PortalPagesGroup renderEntry={renderEntry} />
    </nav>
  );
}
