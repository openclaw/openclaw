import type { JSX } from "@solidjs/web";
import {
  createDeferred,
  createMemo,
  createSignal,
  Errored,
  For,
  Loading,
  Show,
  useContext,
} from "solid-js";
import type {
  PluginCatalogEntry,
  PluginsListResult,
} from "../../../packages/gateway-protocol/src/schema/plugins.js";
import { titleForRoute, type NavigationRouteId } from "../app-navigation.ts";
import {
  pathForPluginCatalogEntry,
  pathForPluginSettings,
  pathForRoute,
} from "../app-route-paths.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { t } from "../lib/reactive/i18n.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { PluginIconOwner, pluginIconFetchContext } from "../pages/plugins/plugin-icon-owner.ts";
import { PluginArtTile } from "../pages/plugins/presentation.tsx";
import { renderSidebarNavLink as SidebarNavLink } from "./app-sidebar-nav-menus.tsx";
import type { AppSidebarRenderHost } from "./app-sidebar-render.tsx";
import type { IconName } from "./icon-data.ts";
import { SidebarScrollContext } from "./sidebar-context-controller.ts";
import { Icon } from "./solid/icon.tsx";

const CUSTOMIZE_PAGES: ReadonlyArray<readonly [NavigationRouteId, IconName, string]> = [
  ["plugins", "plug", "tabs.plugins"],
  ["skills", "sparkles", "tabs.skills"],
  ["skill-workshop", "wandSparkles", "tabs.skillWorkshop"],
  ["templates", "blobster", "tabs.templates"],
];

function sidebarPlugins(plugins: readonly PluginCatalogEntry[]): PluginCatalogEntry[] {
  return plugins
    .filter((plugin) => plugin.installed)
    .toSorted(
      (left, right) =>
        Number(left.origin === "bundled") - Number(right.origin === "bundled") ||
        (right.installedAt ?? -1) - (left.installedAt ?? -1) ||
        left.name.localeCompare(right.name),
    );
}

function sidebarPluginTarget(plugin: PluginCatalogEntry, basePath: string) {
  return plugin.catalogId
    ? { route: "plugins" as const, pathname: pathForPluginCatalogEntry(plugin.catalogId, basePath) }
    : { route: "plugin-settings" as const, pathname: pathForPluginSettings(plugin.id, basePath) };
}

function SidebarPages(props: { host: AppSidebarRenderHost; pluginSelected: boolean }) {
  const pages = () =>
    CUSTOMIZE_PAGES.filter(([route]) => props.host.enabledRouteIds?.includes(route) ?? true);
  return (
    <For each={pages()}>
      {(page) => {
        const [pageRoute, icon, label] = page;
        const active = () =>
          props.host.activeRouteId === pageRoute &&
          !(pageRoute === "plugins" && props.pluginSelected);
        return (
          <SidebarNavLink
            href={pathForRoute(pageRoute, props.host.basePath)}
            active={active()}
            icon={<Icon name={icon} filled={active()} />}
            label={t(label)}
            onNavigate={() => props.host.onNavigate?.(pageRoute)}
          />
        );
      }}
    </For>
  );
}

function SidebarPluginArt(props: { plugin: PluginCatalogEntry }) {
  const context = useApplication();
  const [iconUrl, setIconUrl] = createSignal<string | undefined>();
  const [unavailable, setUnavailable] = createSignal(false);
  let mounted = true;
  const icons = new PluginIconOwner({
    getFetchContext: () => pluginIconFetchContext(context),
    isConnected: () => mounted,
    onUrlsChange: (urls) => setIconUrl(urls[props.plugin.id]),
    onUnavailable: () => setUnavailable(true),
  });
  const loadIcon = () => {
    icons.load(props.plugin.id);
    return () => {
      mounted = false;
      icons.reset();
    };
  };
  return (
    <PluginArtTile
      registerIcon={props.plugin.hasIcon ? loadIcon : undefined}
      slug={props.plugin.id}
      name={Array.from(props.plugin.name.trim())[0] ?? ""}
      iconUrl={iconUrl()}
      loading={props.plugin.hasIcon === true && !unavailable()}
      onIconError={() => {
        icons.handleError(props.plugin.id);
        setUnavailable(true);
      }}
      class="sidebar-customize__plugin-icon"
    />
  );
}

function SidebarPlugins(props: {
  host: AppSidebarRenderHost;
  plugins: readonly PluginCatalogEntry[];
  pathname: string;
}) {
  return (
    <Show when={props.plugins.length > 0}>
      <div
        class="sidebar-list-group sidebar-customize__plugins"
        role="group"
        aria-labelledby="sidebar-customize-plugins"
      >
        <div class="sidebar-section-heading">
          <span id="sidebar-customize-plugins" class="sidebar-recent-sessions__label-text">
            {t("nav.installedPlugins")}
          </span>
        </div>
        <For each={props.plugins} keyed={(plugin) => plugin.id}>
          {(plugin) => {
            const target = () => sidebarPluginTarget(plugin(), props.host.basePath);
            return (
              <SidebarNavLink
                href={target().pathname}
                active={props.pathname === target().pathname}
                icon={
                  <Show
                    when={JSON.stringify([
                      plugin().catalogId,
                      plugin().version,
                      plugin().installedAt,
                      Boolean(plugin().hasIcon),
                    ])}
                    keyed
                  >
                    <SidebarPluginArt plugin={plugin()} />
                  </Show>
                }
                label={plugin().name}
                onNavigate={() => {
                  const { route, pathname } = target();
                  props.host.onNavigate?.(route, { pathname });
                }}
              />
            );
          }}
        </For>
      </div>
    </Show>
  );
}

export function SidebarCustomize(props: { host: AppSidebarRenderHost }): JSX.Element {
  const context = useApplication();
  const scroll = useContext(SidebarScrollContext);
  const gateway = projectGateway(context.gateway);
  const location = projectOwner(
    context.router,
    (router) => router.getState().location.pathname,
    Object.is,
  );
  const client = createMemo(() => gateway.read().snapshot.client);
  const epoch = createMemo(() => gateway.read().connectionRevision);
  const generation = createMemo(() => gateway.read().snapshot.pluginCapabilities?.generation);
  const allowed = createMemo(() =>
    canCallGatewayMethod(gateway.read().snapshot, "plugins.list", "operator.read"),
  );
  const inventory = createDeferred(() => {
    epoch();
    generation();
    return allowed()
      ? client()
          ?.request<PluginsListResult>("plugins.list", {})
          .catch(() => null)
      : null;
  });
  const plugins = createMemo(() => sidebarPlugins(inventory()?.plugins ?? []));
  const pluginSelected = () =>
    plugins().some(
      (plugin) => sidebarPluginTarget(plugin, props.host.basePath).pathname === location.read(),
    );
  const PagesOnly = () => <SidebarPages host={props.host} pluginSelected={false} />;
  return (
    <nav
      ref={scroll?.observeContent()}
      class="sidebar-customize"
      aria-label={titleForRoute("plugins", t)}
    >
      <Errored fallback={() => <PagesOnly />}>
        <Loading on={[client(), epoch()]} fallback={<PagesOnly />}>
          <SidebarPages host={props.host} pluginSelected={pluginSelected()} />
          <SidebarPlugins host={props.host} plugins={plugins()} pathname={location.read()} />
        </Loading>
      </Errored>
    </nav>
  );
}
