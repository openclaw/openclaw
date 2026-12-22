import { definePage } from "@openclaw/uirouter";
import {
  pluginTabRefFromSearch,
  pluginTabKey,
  pluginTabForLocation,
  type PluginTab,
  routePageSpec,
} from "../../app-route-paths.ts";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import type { ApplicationContext } from "../../app/context.ts";

export function pluginPageLabel(
  context: Pick<ApplicationContext, "basePath" | "gateway" | "plugins">,
  location: { search: string; pathname: string } | undefined,
): string | undefined {
  const key = pluginTabKey(
    pluginTabRefFromSearch(location?.search ?? "", location?.pathname, context.basePath),
  );
  return (
    context.plugins.registrations("pages").find((entry) => entry.key === key)?.value.label ||
    pluginTabForLocation(context.gateway.snapshot.hello?.controlUiTabs, location, context.basePath)
      ?.label
  );
}

export function pluginPageParams(search: string): Readonly<Record<string, string>> {
  return Object.fromEntries(
    [...new URLSearchParams(search)]
      .filter(([key]) => key.startsWith("p."))
      .map(([key, value]) => [key.slice(2), value]),
  );
}

export const page = definePage({
  ...routePageSpec("plugin"),
  loaderDeps: (context: ApplicationContext, location) =>
    JSON.stringify([
      pluginTabKey(pluginTabRefFromSearch(location.search, location.pathname, context.basePath)),
      pluginPageParams(location.search),
    ]),
  loader: (context: ApplicationContext, options) => ({
    ...pluginTabRefFromSearch(options.location.search, options.location.pathname, context.basePath),
    params: pluginPageParams(options.location.search),
  }),
  component: () =>
    import("./plugin-page.tsx").then((module) => ({
      renderOwnerKey: () => "plugin-page",
      renderSolid: (
        props: SolidRouteProps<PluginTab & { params: Readonly<Record<string, string>> }>,
      ) => (
        <module.PluginPage
          pluginId={props.data?.pluginId ?? ""}
          tabId={props.data?.id ?? ""}
          params={props.data?.params ?? {}}
        />
      ),
    })),
});
