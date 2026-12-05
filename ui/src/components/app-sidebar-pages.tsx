import type { JSX } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import {
  parseSidebarEntry,
  serializeSidebarEntry,
  SIDEBAR_NAV_ROUTES,
  titleForRoute,
  type SidebarZoneEntry,
} from "../app-navigation.ts";
import {
  portalDirectory,
  portalPinKey,
  portalSidebarEntry,
} from "../lib/portals/portal-directory.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { t } from "../lib/reactive/i18n.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { nativeListener } from "../lib/solid-native-listener.ts";
import {
  type NavigationDestination,
  navigationSectionChildren,
  navigationSectionForPage,
} from "../plugins/navigation-sections.ts";
import { renderSidebarPortalEntry, usePortalTitle } from "./app-sidebar-portal-entry.tsx";
import { renderAppSidebarPluginEntry, type AppSidebarRenderHost } from "./app-sidebar-render.tsx";
import type { SidebarPluginTab } from "./sidebar-snapshot-model.ts";
import { Icon } from "./solid/icon.tsx";

function PinToggle(props: { host: AppSidebarRenderHost; entry: string }) {
  const pinned = () => props.host.sidebarEntries.includes(props.entry);
  return (
    <button
      type="button"
      class={["sidebar-pages__pin", { "sidebar-pages__pin--pinned": pinned() }]}
      disabled={Boolean(props.host.sidebarSnapshot)}
      aria-label={t(pinned() ? "nav.unpin" : "nav.pin")}
      onClick={(event) => {
        // Pinning keeps the surrounding menu open.
        event.stopPropagation();
        if (pinned()) {
          props.host.sessionOrganizer.removeSidebarEntry(props.entry);
        } else {
          props.host.sessionOrganizer.writeSidebarEntryAt(props.entry);
        }
      }}
    >
      <Icon name="pin" />
    </button>
  );
}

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
  const openPortals = projectOwner(portalDirectory(useApplication().gateway), (directory) =>
    directory.portals.slice(),
  );
  const portals = createMemo(() =>
    openPortals
      .read()
      .toSorted((left, right) => left.title.localeCompare(right.title))
      .map((portal) => portalSidebarEntry(portalPinKey(portal))),
  );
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
      <Show when={portals().length > 0}>
        <span class="sidebar-pages-menu__separator" aria-hidden="true" />
        <For each={portals()}>{renderEntry}</For>
      </Show>
    </nav>
  );
}

/**
 * A plugin page whose navigation item has children, such as Workboard and its boards: the
 * item itself, then each child, each with its pin toggle so a child can sit on the rail.
 */
export function SidebarPluginSection(props: { host: AppSidebarRenderHost }): JSX.Element {
  const section = createMemo(() =>
    navigationSectionForPage(props.host.pluginNavigation(), props.host.activePluginTabId),
  );
  const keys = createMemo(() => {
    const parent = section();
    return parent
      ? [parent, ...navigationSectionChildren(props.host.pluginNavigation(), parent)].map((entry) =>
          serializeSidebarEntry({ type: "plugin", key: entry.key }),
        )
      : [];
  });
  const zone = createMemo(() => props.host.reconciledSidebarZone());
  return (
    <nav class="sidebar-pages sidebar-plugin-section" aria-label={section()?.value.label}>
      <For each={keys()}>
        {(key) => renderAppSidebarPageEntry(props.host, key, () => zone().pluginTabs)}
      </For>
    </nav>
  );
}

function renderAppSidebarPageEntry(
  host: AppSidebarRenderHost,
  serialized: string,
  pluginTabs: () => ReadonlyMap<string, SidebarPluginTab>,
  representsSection: () => boolean = () => false,
  current: (key: string, section: boolean) => boolean = () => false,
): JSX.Element {
  const entry = parseSidebarEntry(serialized);
  if (!entry || (entry.type !== "route" && entry.type !== "plugin" && entry.type !== "portal")) {
    return undefined;
  }
  const content =
    entry.type === "route"
      ? host.sidebarMenus.renderRoute(entry.route, host)
      : entry.type === "portal"
        ? renderSidebarPortalEntry(host, entry.key, usePortalTitle(entry.key), () =>
            current(serialized, false),
          )
        : renderAppSidebarPluginEntry(
            host,
            entry.key,
            () => pluginTabs().get(entry.key),
            representsSection,
            current,
          );
  return (
    <div class="sidebar-pages__entry">
      <div
        class={[
          "sidebar-zone-entry",
          {
            "sidebar-zone-entry--dragging":
              host.sessionOrganizer.draggingSidebarEntry === serialized,
          },
        ]}
        data-sidebar-entry={serialized}
        draggable={host.sidebarSnapshot ? "false" : "true"}
        onDragStart={(event) => host.sessionOrganizer.startSidebarEntryDrag(event, entry)}
        onDragEnd={() => {
          if (!host.sidebarSnapshot) {
            host.sessionOrganizer.finishSidebarEntryDrag();
          }
        }}
      >
        {content}
      </div>
      <PinToggle host={host} entry={serialized} />
    </div>
  );
}

/** Plugin links can live in a separate Solid root. Observe the original click before it navigates. */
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
