import { Show, onSettled } from "solid-js";
import type { PanelHostedTab } from "../../../components/panel-hosted-tabs.ts";
import type { IconName } from "../../../components/solid/icon.tsx";
import { PluginSvgIcon } from "../../../components/solid/plugin-svg-icon.tsx";
import { createLinkFaviconReader, type LinkFaviconFetcher } from "../link-favicon-cache.ts";

type PanelIconProps = { icon: IconName; iconSvg?: string; class?: string; size?: number };

/** Both panel launchers and tabs share currentColor artwork and the same fallback. */
export function PanelIcon(props: PanelIconProps) {
  return <PluginSvgIcon {...props} />;
}

export function HostedPanelIcon(props: {
  tab: PanelHostedTab;
  hostedRevision: () => number;
  refreshHostedTabs: () => void;
  fetchFavicon?: LinkFaviconFetcher;
}) {
  const favicons = createLinkFaviconReader(() => props.refreshHostedTabs());
  onSettled(() => () => favicons.dispose());
  const favicon = () => {
    props.hostedRevision();
    if (props.tab.favicon !== undefined) {
      return props.tab.favicon;
    }
    const hostname = props.tab.url ? URL.parse(props.tab.url)?.hostname : "";
    return hostname && props.fetchFavicon ? favicons.read(hostname, props.fetchFavicon) : null;
  };
  return (
    <Show when={favicon()} fallback={props.tab.icon}>
      {(src) => (
        <img
          class="tabstrip-tab__favicon"
          src={src()}
          width="16"
          height="16"
          decoding="async"
          alt=""
        />
      )}
    </Show>
  );
}
