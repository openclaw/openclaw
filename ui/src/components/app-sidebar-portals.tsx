import type { JSX } from "@solidjs/web";
import { createMemo, For } from "solid-js";
import { titleForRoute } from "../app-navigation.ts";
import { pathForRoute } from "../app-route-paths.ts";
import { registerPortalsEnglish } from "../i18n/locales/en-portals.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { portalsSidebarSource } from "../lib/portals-sidebar-source.ts";
import {
  findClosedPermanentPortal,
  permanentPortalKey,
  portalPinKey,
} from "../lib/portals/portal-directory.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { portalsRouteSearch } from "../pages/portals/portals-route-search.ts";
import type { AppSidebarRenderHost } from "./app-sidebar-render.tsx";

registerEnglishCatalog(registerPortalsEnglish);

/** The Portals section: one row per portal the open Portals page lists, its title over its port. */
export function SidebarPortals(props: { host: AppSidebarRenderHost }): JSX.Element {
  const state = () => portalsSidebarSource()?.state();
  function Row(row: {
    key: string;
    title: string;
    port: number;
    current: boolean;
    status?: string;
  }) {
    const search = () => portalsRouteSearch({ portalId: row.key, expanded: false });
    return (
      <a
        class={["nav-item sidebar-portals__row", { "nav-item--active": row.current }]}
        href={pathForRoute("portals", props.host.basePath) + search()}
        aria-current={row.current ? "page" : undefined}
        onClick={(event) =>
          handleNavigationClick(event, () =>
            props.host.onNavigate?.("portals", { search: search() }),
          )
        }
      >
        <span class="sidebar-portals__copy sidebar-row-copy">
          <span class="sidebar-portals__name text-ellipsis">{row.title}</span>
          <span class="sidebar-portals__byline sidebar-row-byline text-ellipsis">
            {[t("portalsPage.portLabel", { port: String(row.port) }), row.status]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
      </a>
    );
  }
  const selectedClosedName = createMemo(() => {
    const current = state();
    if (!current || current.selectedPortalId) {
      return undefined;
    }
    const key = portalsSidebarSource()?.presentation().routePortalId;
    return (
      key ? findClosedPermanentPortal(current.closedPermanent, key) : current.closedPermanent[0]
    )?.name;
  });
  return (
    <nav class="sidebar-portals" aria-label={titleForRoute("portals", t)}>
      <For each={state()?.portals ?? []} keyed={(portal) => portal.id}>
        {(portal) => (
          <Row
            key={portalPinKey(portal())}
            title={portal().title}
            port={portal().port}
            current={state()?.selectedPortalId === portal().id}
            status={portal().permanent ? t("portalsPage.permanentLabel") : undefined}
          />
        )}
      </For>
      <For each={state()?.closedPermanent ?? []} keyed={(entry) => entry.name}>
        {(entry) => (
          <Row
            key={permanentPortalKey(entry().name)}
            title={entry().title}
            port={entry().port}
            current={selectedClosedName() === entry().name}
            status={t("portalsPage.closedLabel")}
          />
        )}
      </For>
    </nav>
  );
}
