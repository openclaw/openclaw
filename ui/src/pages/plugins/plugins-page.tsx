import { Show } from "solid-js";
import { LoadingState } from "../../components/solid/loading-state.tsx";
import { useApplication } from "../../lib/reactive/context.ts";
import { PluginsPageView } from "./plugins-page-view.tsx";
import { createPluginsPage } from "./plugins-page.ts";
import { isPluginPromptLink, type PluginsRouteData } from "./route-data.ts";
import "../../styles/carapace-control-ui.css";
import "../../styles/plugins.css";

type PluginsPageProps = { routeData?: PluginsRouteData; surface?: "discovery" | "settings" };

export function PluginsPage(props: PluginsPageProps) {
  let host!: HTMLElement;
  const context = useApplication();
  const page = createPluginsPage({
    context,
    element: () => host,
    routeData: () => props.routeData,
    surface: () => props.surface ?? "settings",
  });
  // Keep local view state while the next route loader is pending.
  return (
    <Show
      when={
        props.surface !== "discovery" ||
        (page.routeData && !isPluginPromptLink(page.routeData.location, context.basePath))
      }
      fallback={
        <div
          ref={(element) => {
            host = element;
          }}
        >
          <LoadingState route composer />
        </div>
      }
    >
      <openclaw-plugins-page
        ref={(element) => {
          host = element;
        }}
      >
        <PluginsPageView page={page} />
      </openclaw-plugins-page>
    </Show>
  );
}
