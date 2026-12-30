import { Show } from "solid-js";
import { inferControlUiPublicAssetPath } from "../../app/public-assets.ts";

const sidebarArtwork = import.meta.glob<string>(
  [
    "../../assets/brand/sidebar-{openclaw,telegram}.svg",
    "../../../../extensions/beam/assets/activity.svg",
  ],
  {
    eager: true,
    import: "default",
    query: "?inline",
  },
);

const artwork = import.meta.glob<string>(
  "../../../../extensions/{clickclack,discord,feishu,googlechat,imessage,irc,line,matrix,mattermost,msteams,nextcloud-talk,nostr,signal,slack,sms,synology-chat,tlon,twitch,whatsapp,zalo,zalouser}/assets/activity.svg",
  { eager: true, import: "default", query: "?url&no-inline" },
);

export default function SessionSourceArtwork(props: {
  artwork?: string;
  channel?: string;
  fallback?: string;
}) {
  const source = () => {
    if (props.artwork) {
      return props.artwork === "beam"
        ? sidebarArtwork["../../../../extensions/beam/assets/activity.svg"]
        : inferControlUiPublicAssetPath(`provider-icons/ProviderIcon-${props.artwork}.svg`);
    }
    const channel = props.channel;
    if (!channel || channel === "telegram") {
      return sidebarArtwork[`../../assets/brand/sidebar-${channel || "openclaw"}.svg`];
    }
    return artwork[`../../../../extensions/${channel}/assets/activity.svg`];
  };
  return (
    <Show when={source()} fallback={props.fallback}>
      {(url) => <span class="session-css-icon" style={{ "mask-image": `url("${url()}")` }} />}
    </Show>
  );
}
