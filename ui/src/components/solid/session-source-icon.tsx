import { Show } from "solid-js";
import { sessionIconMask } from "./icon.tsx";

const artwork = import.meta.glob<string>(
  "../../../../extensions/{clickclack,discord,feishu,googlechat,imessage,irc,line,matrix,mattermost,msteams,nextcloud-talk,nostr,signal,slack,sms,synology-chat,telegram,tlon,twitch,whatsapp,zalo,zalouser}/assets/activity.svg",
  { eager: true, import: "default", query: "?url&no-inline" },
);

export default function SessionSourceArtwork(props: {
  artwork?: string;
  channel?: string;
  fallback?: string;
}) {
  const mask = () => {
    const url =
      props.artwork ??
      (props.channel && artwork[`../../../../extensions/${props.channel}/assets/activity.svg`]);
    if (url) {
      return `url("${url}")`;
    }
    return props.channel ? undefined : sessionIconMask("lobster");
  };
  return (
    <Show when={mask()} fallback={props.fallback}>
      {(image) => <span class="session-css-icon" style={{ "mask-image": image() }} />}
    </Show>
  );
}
