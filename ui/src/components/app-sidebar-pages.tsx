import type { JSX } from "@solidjs/web";
import { createMemo, For, lazy, Loading } from "solid-js";
import {
  parseSidebarEntry,
  serializeSidebarEntry,
  type SidebarZoneEntry,
} from "../app-navigation.ts";
import { t } from "../lib/reactive/i18n.ts";
import { nativeListener } from "../lib/solid-native-listener.ts";
import {
  navigationSectionChildren,
  navigationSectionForPage,
} from "../plugins/navigation-sections.ts";
import { renderAppSidebarPluginEntry, type AppSidebarRenderHost } from "./app-sidebar-render.tsx";
import type { SidebarPluginTab } from "./sidebar-snapshot-model.ts";
import { Icon } from "./solid/icon.tsx";

// Portal support loads with the first portal pin or Pages menu, off the boot path.
const PortalPinLink = lazy(() => import("./app-sidebar-portal-entry.tsx"), {
  export: "PortalPinLink",
});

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

export function renderAppSidebarPageEntry(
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
    entry.type === "route" ? (
      host.sidebarMenus.renderRoute(entry.route, host)
    ) : entry.type === "portal" ? (
      <Loading>
        <PortalPinLink host={host} portalKey={entry.key} current={current(serialized, false)} />
      </Loading>
    ) : (
      renderAppSidebarPluginEntry(
        host,
        entry.key,
        () => pluginTabs().get(entry.key),
        representsSection,
        current,
      )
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
