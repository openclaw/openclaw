import type { JSX } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import { pathForRoute } from "../app-route-paths.ts";
import {
  findPortal,
  portalDirectory,
  portalPinKey,
  portalSidebarEntry,
} from "../lib/portals/portal-directory.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { portalsRouteSearch } from "../pages/portals/portals-route-search.ts";
import { renderSidebarNavLink as SidebarNavLink } from "./app-sidebar-nav-menus.tsx";
import type { AppSidebarRenderHost } from "./app-sidebar-render.tsx";

// Loaded only when a portal pin or the Pages menu needs it, so portal support stays off the boot path.

function useOpenPortals() {
  return projectOwner(portalDirectory(useApplication().gateway), (directory) =>
    directory.portals.slice(),
  );
}

/** Rail pins and the Pages menu share one portal link: it opens the portal expanded. */
export function PortalPinLink(props: {
  host: AppSidebarRenderHost;
  portalKey: string;
  current: boolean;
  triggerRef?: (element: HTMLAnchorElement) => void;
}): JSX.Element {
  const portals = useOpenPortals();
  // The open portal's title, or the pin key while it is closed or still loading.
  const label = () => findPortal(portals.read(), props.portalKey)?.title ?? props.portalKey;
  const search = () => portalsRouteSearch({ portalId: props.portalKey, expanded: true });
  // Two pinned portals stay distinguishable by their first letter, or by the icon config gives them;
  // nothing is fetched from the app.
  const initial = () => Array.from(label().trim())[0]?.toLocaleUpperCase() ?? "?";
  const icon = () => findPortal(portals.read(), props.portalKey)?.permanent?.icon;
  return (
    <SidebarNavLink
      ref={(element) => props.triggerRef?.(element)}
      href={`${pathForRoute("portals", props.host.basePath)}${search()}`}
      icon={
        <Show
          when={icon()}
          fallback={
            <span class="sidebar-rail__monogram sidebar-portal-glyph" aria-hidden="true">
              {initial()}
            </span>
          }
        >
          {(src) => (
            <img
              class="sidebar-rail__monogram sidebar-portal-glyph sidebar-portal-glyph--icon"
              src={src()}
              alt=""
              aria-hidden="true"
              draggable="false"
            />
          )}
        </Show>
      }
      label={label()}
      title={label()}
      active={props.current}
      onNavigate={() => props.host.onNavigate?.("portals", { search: search() })}
    />
  );
}

/** The Pages menu's portal group: every open portal, after the built-in and plugin pages. */
export function PortalPagesGroup(props: { renderEntry: (key: string) => JSX.Element }) {
  const portals = useOpenPortals();
  const keys = createMemo(() =>
    portals
      .read()
      .toSorted((left, right) => left.title.localeCompare(right.title))
      .map((portal) => portalSidebarEntry(portalPinKey(portal))),
  );
  return (
    <Show when={keys().length > 0}>
      <span class="sidebar-pages-menu__separator" aria-hidden="true" />
      <For each={keys()}>{(key) => props.renderEntry(key)}</For>
    </Show>
  );
}
